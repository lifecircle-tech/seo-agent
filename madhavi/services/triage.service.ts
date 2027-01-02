// Support triage pipeline: one inbound message → close quietly, answer from the database, or hand
// to a person with an acknowledgement. Policy and the hard rules: triage.rules.ts.
//
// Switches (env):
//   TRIAGE_ENABLED=true   process messages at all (default off)
//   TRIAGE_SEND=on        really send / close; anything else (unset, off, a typo) is a dry run:
//                         decide and record everything, send / close nothing
//   TRIAGE_GROUPS=true    also triage client WhatsApp groups (default off)
//   CHAT_ACTIONS=…        what Madhavi does in the client app chat (actions.rules.ts): booking (book a
//                         service, booking.service.ts), pay (a Pay card under dues answers), …
//                         BOOKING_AGENT=on also switches on booking. Off: those go to the team as before.
import { logger } from "../utils/logger";
import { postToSlackChannel } from "../../MCPs/services/slack.service";
import { caseReply, caseSaid, linkCaseThread } from "./cases.service";
import { rrrChannelId } from "../config/slack-channels";
import { insertAgentRun, updateAgentRunCompleted } from "../models/lc-agent-audit.model";
import { insertTriageItem, updateTriageItem, setTriageTicket, lastAckAt, lastMadhaviAt, getTopicConfig } from "../models/triage.model";
import {
  isClosingMessage, isTemplateButtonTap, decideRoute, shouldAck, ackCooldownApplies, safeHandoffReply, shouldDecline, ackText, slaDueAt, sendIsOn, handoffPurpose, PRIORITY_LINE, priorityOf, CHANNEL_LABEL, CHAT_SUPPORT_OWNER,
  answerFacts, caseSlackLine, dueLine, shouldOpenCaregiverTicket, type CaseTicket, ticketKind, shouldRaiseTicket, ticketSlackLine, lookupAudience, activeNotice, activeNotices, withNotice,
  waitingSince, shouldNudge, nudgeText, waitedFor, NUDGE_SLA_MINUTES, leadOwnerApplies, advisorOwnerName, leadNoteText,
  type TriageChannel, type SenderType, type Classification, type RouteDecision, type LeadOwner,
} from "./triage.rules";
import {
  identifyPhone, getConversation, getChatState, postLeadNote, lookupFacts, lookupRecords, sendReply, closeConversation, setTyping, getClientGroups, postToGroup, raiseTicket, openCaregiverTicket, linkTicketToChat, actionCard, alertCareManager, leadReply,
  type IdentityMatch, type ConversationContext,
} from "./triage.backends";
import { classifyMessage, draftAnswer, type Usage } from "./triage.ai";
import { HUMAN_ONLY_TOPICS } from "./triage.rules";
import { agentHasTurn, triageTurn } from "./agentTurn.rules";
import { runBookingStep, getActiveBookingSession } from "./booking.service";
import { BOOKING_TOPIC, canBook, fixedLine } from "./booking.rules";
import { enabledActions, answerCardAction, cardExtra, cardLine, needsPersonWithoutCard, CARD_BUTTONS, AGENT_TOPICS } from "./actions.rules";

export interface TriageInbound {
  channel: TriageChannel;
  conversation_ref: string;
  source_msg_id: string;
  from_phone: string | null;
  profile_name?: string | null;
  text: string | null;
  media_type?: string | null;
  // in-app chat: identity from the verified app login
  sender?: { type: "client" | "caregiver"; user_id?: number | null; hp_unique_id?: string | number | null } | null;
  // app chat photo / PDF (step 9): the registration agent checks it as a document
  attachments?: { id: number; kind: string; mime: string | null }[];
  // client group: the client account the group belongs to
  group_client_user_id?: number | null;
}

export const triageEnabled = () => String(process.env.TRIAGE_ENABLED || "").toLowerCase() === "true";
const enabled = triageEnabled;
// Safe default: a missing or mistyped TRIAGE_SEND must never make Madhavi live.
export const dryRun = () => !sendIsOn(process.env.TRIAGE_SEND);
// Support tickets from hand-offs: only "on" raises them (off by default, like TRIAGE_SEND), so new code
// can ship before the live test. Off: the Slack hand-off says which ticket it would have raised.
export const ticketsOn = () => sendIsOn(process.env.TRIAGE_TICKETS);
export const groupsEnabled = () => String(process.env.TRIAGE_GROUPS || "").toLowerCase() === "true";
// Copy 1:1 answers to the client's WhatsApp group (on unless set to false).
const shareToGroup = () => String(process.env.TRIAGE_SHARE_TO_GROUP || "true").toLowerCase() !== "false";

interface Who {
  type: SenderType;
  name: string | null;
  clientUserId: number | null;
  hpUniqueId: number | null;
}

function fromMatch(m: IdentityMatch | null | undefined): Who {
  if (!m) return { type: "unknown", name: null, clientUserId: null, hpUniqueId: null };
  // A number that is both a client and a caregiver/staff member: not safe to answer from records.
  const mixed = (m.kind === "client" || m.kind === "patient") && (m.also || []).some((a) => a === "Caregiver" || a === "Staff");
  if (mixed) return { type: "ambiguous", name: m.name, clientUserId: null, hpUniqueId: null };
  if (m.kind === "caregiver") return { type: "caregiver", name: m.name, clientUserId: null, hpUniqueId: m.ref.hp_unique_id ?? null };
  if (m.kind === "staff") return { type: "staff", name: m.name, clientUserId: null, hpUniqueId: null };
  const uid = m.ref.user_id ?? null;
  return { type: uid ? (m.kind === "patient" ? "patient" : "client") : "unknown", name: m.name, clientUserId: uid, hpUniqueId: null };
}

async function identify(p: TriageInbound): Promise<Who> {
  if (p.channel === "app_chat" && p.sender) {
    if (p.sender.type === "caregiver")
      return { type: p.sender.hp_unique_id ? "caregiver" : "unknown", name: p.profile_name ?? null, clientUserId: null, hpUniqueId: p.sender.hp_unique_id ? Number(p.sender.hp_unique_id) : null };
    return { type: "client", name: p.profile_name ?? null, clientUserId: p.sender.user_id ?? null, hpUniqueId: null };
  }
  const who = p.from_phone ? fromMatch(await identifyPhone(p.from_phone)) : fromMatch(null);
  if (p.channel === "wa_group" && who.type !== "staff" && who.type !== "caregiver") {
    // Anyone else in the client's group (client or family) asks on behalf of that client.
    return { type: "client", name: who.name ?? p.profile_name ?? null, clientUserId: p.group_client_user_id ?? null, hpUniqueId: null };
  }
  return who;
}

const firstName = (n: string | null) => (n ? n.trim().split(/\s+/)[0] : null);

// Why a model call failed: "401 authentication_error", "529 overloaded_error", "APIConnectionTimeoutError",
// or the start of a plain error ("Could not resolve authentication method…" = no key). The SDK leaves
// err.name as "Error", so the class name and API error type carry the meaning. Never the person's text.
const aiFailure = (err: any): string => {
  if (err?.status) return `${err.status} ${err?.error?.error?.type || err?.constructor?.name || "error"}`;
  const kind = err?.constructor?.name;
  return kind && kind !== "Error" ? kind : String(err?.message || err || "error").slice(0, 80);
};

async function notifyTeam(
  p: TriageInbound, who: Who, c: Classification & { summary?: string }, d: RouteDecision, ownerName: string | null,
  ticketLine: string | null = null, extra: { advisor?: boolean; nudgeLine?: string | null; notice?: string | null; cmLine?: string | null; ticket?: CaseTicket | null; said?: string | null } = {},
) {
  const icon = d.urgent ? ":rotating_light:" : extra.nudgeLine ? ":warning:" : ":speech_balloon:";
  const where = CHANNEL_LABEL[p.channel];
  const text = [
    `${icon} *${d.urgent ? "URGENT — " : extra.nudgeLine ? "STILL WAITING — " : ""}${c.topic.replace(/_/g, " ")}* (${c.severity}) · ${where} #${p.conversation_ref}`,
    PRIORITY_LINE[priorityOf({ urgent: d.urgent, severity: c.severity, waiting: !!extra.nudgeLine })],
    `*From:* ${who.name || p.profile_name || "unknown"} (${who.type})${ownerLine(ownerName, extra.advisor)}`,
    `*Message:* ${String(p.text || `[${p.media_type || "media"}]`).slice(0, 600)}`,
    extra.said ? `*Madhavi told them:* ${extra.said.slice(0, 600)}` : "*Madhavi told them:* nothing new for this message",
    c.summary ? `*Summary:* ${c.summary}` : null,
    extra.cmLine ?? null,
    extra.nudgeLine ?? null,
    extra.notice ? `*Team notice shown:* ${extra.notice}` : null,
    ticketLine,
    `_Madhavi did not answer: ${d.reason}._${dryRun() ? " (dry run)" : ""}`,
  ].filter(Boolean).join("\n");
  // A replacement goes to the RRR team's own channel, where they answer in the thread. Emergencies stay in the urgent one.
  const rrr = !d.urgent && extra.ticket?.owner_queue === "rrr" ? rrrChannelId(extra.ticket.slack_group) : null;
  const r = await postToSlackChannel(handoffPurpose(c.topic, d.urgent), text, "posted", rrr);
  // An answer typed in this thread is an answer to the ticket (slack-bridge.ts).
  if (r.status === "ok" && extra.ticket && !dryRun()) await linkCaseThread(extra.ticket.ticket_id, r.channel_id, r.thread_ts);
  if (r.status !== "ok") logger.error(`[triage] slack post failed item for ${p.channel}#${p.conversation_ref}`);
}

/** A polite refusal Madhavi sent: FYI for the support team, no deadline and nobody chased. Never throws. */
async function notifyDeclined(p: TriageInbound, who: Who, c: Classification & { summary?: string }, reply: string) {
  try {
    const text = [
      `:no_entry: *Declined, FYI (no reply needed)* · ${c.topic.replace(/_/g, " ")} · ${CHANNEL_LABEL[p.channel]} #${p.conversation_ref}`,
      `*From:* ${who.name || p.profile_name || "unknown"} (${who.type})`,
      `*Message:* ${String(p.text || "").slice(0, 600)}`,
      `*Madhavi replied:* ${reply.slice(0, 600)}`,
      c.summary ? `*Summary:* ${c.summary}` : null,
      `_Asked for information they may not see; Madhavi declined politely.${dryRun() ? " (dry run)" : ""}_`,
    ].filter(Boolean).join("\n");
    const r = await postToSlackChannel(handoffPurpose(c.topic, false), text, "posted");
    if (r.status !== "ok") logger.error(`[triage] slack decline post failed for ${p.channel}#${p.conversation_ref}`);
  } catch (err) {
    logger.error("[triage] slack decline post failed:", err);
  }
}

const ownerLine = (ownerName: string | null, advisor = false) =>
  !ownerName ? "" : ownerName === CHAT_SUPPORT_OWNER ? " · *Owner:* Chat Support (Support → Chat Support)"
    : advisor ? ` · *Advisor:* ${ownerName.replace(/ \(advisor\)$/, "")} (PCA follow-up)` : ` · *CM:* ${ownerName}`;

/**
 * The PCA advisor owns this chat (leadOwnerApplies): the note goes in the lead's Slack booking thread,
 * where the advisor's calls post. Dry run never posts there (advisors would act on it). true = posted.
 */
async function notifyAdvisor(p: TriageInbound, owner: LeadOwner, text: string): Promise<boolean> {
  if (dryRun() || !owner.has_thread) return false;
  try {
    return await postLeadNote(p.conversation_ref, text);
  } catch (err) {
    logger.error("[triage] lead note failed:", err);
    return false;
  }
}

/**
 * The cooldown held the acknowledgement back: is the person still waiting? Madhavi wrote before, the
 * team has not replied since, and an hour has passed or 3 messages came in. null = no nudge (also when
 * the chat could not be read). Never throws.
 */
async function nudgeCheck(p: TriageInbound, now: Date): Promise<{ incoming: number; waited: string } | null> {
  try {
    const last = await lastMadhaviAt(p.channel, p.conversation_ref);
    if (!last) return null;
    const chat = await getChatState(p.channel, p.conversation_ref);
    if (!chat) return null;
    const w = waitingSince(chat);
    if (!shouldNudge({ lastMadhaviAt: last, now, incoming: w.incoming, staffReplied: w.staffReplied, open: chat.open })) return null;
    return { incoming: w.incoming, waited: waitedFor(last, now) };
  } catch (err) {
    logger.error("[triage] nudge check failed:", err);
    return null;
  }
}

/**
 * A new enquiry Madhavi answered from the FAQ is still a sales lead: post it with the reply to #leads-others
 * (Slack purpose "leads"), so sales follows up as the reply promised. Hand-offs post on their own. Never throws.
 */
async function notifyLead(p: TriageInbound, who: Who, c: Classification & { summary?: string }, reply: string, owner: LeadOwner | null = null) {
  try {
    // A lead an advisor is already following up: tell that advisor in the lead's thread instead.
    if (owner && await notifyAdvisor(p, owner, leadNoteText({
      conversationRef: p.conversation_ref, topic: c.topic, severity: c.severity, message: String(p.text || ""),
      summary: c.summary, madhaviSaid: reply, owner, answered: true,
    }))) return;
    const text = [
      `:wave: *New enquiry answered from FAQ* · ${CHANNEL_LABEL[p.channel]} #${p.conversation_ref}`,
      `*From:* ${who.name || p.profile_name || "unknown"} (${who.type})`,
      `*Message:* ${String(p.text || "").slice(0, 600)}`,
      `*Madhavi replied:* ${reply.slice(0, 600)}`,
      c.summary ? `*Summary:* ${c.summary}` : null,
      `_New lead: please follow up._${dryRun() ? " (dry run)" : ""}`,
    ].filter(Boolean).join("\n");
    const r = await postToSlackChannel("leads", text, "posted");
    if (r.status !== "ok") logger.error(`[triage] slack lead post failed for ${p.channel}#${p.conversation_ref}`);
  } catch (err) {
    logger.error("[triage] slack lead post failed:", err);
  }
}

/**
 * Run triage for one message. Never throws. In the app chat, "Madhavi is typing…" shows while she works
 * and is cleared at the end whatever happened (hp-backend also clears it when her reply lands).
 */
export async function runTriage(p: TriageInbound): Promise<void> {
  if (!enabled()) return;
  if (p.channel === "wa_group" && !groupsEnabled()) return;
  const typing = p.channel === "app_chat" && !dryRun();
  try {
    await runTriageMessage(p, typing);
  } finally {
    if (typing) await setTyping(p.channel, p.conversation_ref, false).catch(() => {});
  }
}

async function runTriageMessage(p: TriageInbound, typing: boolean): Promise<void> {

  let itemId: number | null = null;
  try {
    itemId = await insertTriageItem({
      channel: p.channel, conversation_ref: p.conversation_ref, source_msg_id: p.source_msg_id,
      from_phone: p.from_phone, message_text: p.text,
    });
  } catch (err) {
    logger.error("[triage] could not record item:", err);
    return;
  }
  if (!itemId) return; // already triaged
  if (typing) await setTyping(p.channel, p.conversation_ref, true).catch(() => {});

  const now = new Date();
  const usage: Usage = { input_tokens: 0, output_tokens: 0 };
  const add = (u?: Usage) => { if (u) { usage.input_tokens += u.input_tokens; usage.output_tokens += u.output_tokens; } };
  const send = async (text: string, ack: boolean, topic: string | null = null, card: Record<string, unknown> | null = null) =>
    dryRun() ? { ok: true, stale: false } : sendReply(p.channel, p.conversation_ref, p.source_msg_id, text, { markRead: !ack, ack, topic, card });

  try {
    // 0a. the answer to one of our updates ("Is this solved?", or YES to "we have an update"): hp-backend handles it
    if (p.channel !== "wa_group" && !dryRun()) {
      const from = await identify(p);
      if ((from.hpUniqueId || from.clientUserId) && await caseReply({
        hp_unique_id: from.hpUniqueId, user_id: from.hpUniqueId ? null : from.clientUserId, channel: p.channel as "wa_business" | "app_chat", text: p.text,
      })) {
        await updateTriageItem(itemId, { route: "SKIP", route_reason: "answer to an update on their ticket", status: "skipped", resolved_at: now });
        return;
      }
    }

    // 0. a tap on one of our template buttons → its own flow replies; record it and stop (no Slack, no close)
    if (isTemplateButtonTap(p.media_type)) {
      await updateTriageItem(itemId, { route: "SKIP", route_reason: `${p.media_type} tap: its template's flow replies`, status: "skipped" });
      return;
    }

    // 1. thanks / ok / 👍 → close quietly
    if (isClosingMessage(p.text, p.media_type)) {
      const r = dryRun() ? { ok: true, stale: false } : await closeConversation(p.channel, p.conversation_ref, p.source_msg_id);
      await updateTriageItem(itemId, {
        route: "CLOSE", route_reason: "closing message", status: dryRun() ? "dry_run" : r.stale ? "closed" : r.ok ? "closed" : "failed",
        resolved_at: r.ok ? now : null, error: r.ok || r.stale ? null : "close failed",
      });
      return;
    }

    // 2. who is it
    const who = await identify(p);
    await updateTriageItem(itemId, {
      sender_type: who.type, sender_ref: who.hpUniqueId ? String(who.hpUniqueId) : who.clientUserId ? String(who.clientUserId) : null,
    });
    if (p.channel === "wa_group" && (who.type === "staff" || who.type === "caregiver")) {
      await updateTriageItem(itemId, { route: "CLOSE", route_reason: `${who.type} message in group`, status: "closed" });
      return;
    }

    const textual = !p.media_type || p.media_type === "text";

    // 2a. the answer to one of our messages to a care-advisor lead: hp-backend saves the details and says what
    //     to write back; price, complaint, medical and "call me" go to a person, below
    let leadPerson: string | null = null;
    if (textual && !dryRun() && who.type !== "caregiver" && who.type !== "staff") {
      const lead = await leadReply({ user_id: who.clientUserId, phone: p.from_phone, channel: p.channel, text: p.text });
      if (lead.handled && lead.text) {
        const r = await send(lead.text, false);
        if (r.ok || r.stale) {
          await updateTriageItem(itemId, {
            topic: "new_enquiry", route: "AUTO_ANSWER", reply_text: lead.text, status: r.stale ? "closed" : "answered", answered_at: r.stale ? null : now,
            route_reason: r.stale ? "lead answered us; skipped, newer message or staff replied" : "lead answered our message: details saved",
          });
          return;
        }
        leadPerson = "the answer to a lead could not be sent";
      } else if (lead.person) leadPerson = `lead: ${lead.person}`;
    }

    // 3. classify (a voice note / photo / document goes straight to a person)
    let c: (Classification & { summary?: string }) | null = null;
    let aiError: string | null = null;
    // Read once, when first needed: the messages for the classifier, the PCA advisor for a hand-off.
    let conv: ConversationContext | null = null;
    const conversation = async () => (conv ??= await getConversation(p.channel, p.conversation_ref));
    const config = await getTopicConfig();
    if (textual && p.text) {
      const context = (await conversation()).messages;
      try {
        const r = await classifyMessage({
          channel: p.channel, senderType: who.type, senderName: who.name, context, text: p.text, notices: activeNotices(config, now),
        });
        if (r) { c = r.classification; add(r.usage); }
      } catch (err) {
        // Model unreachable (bad key, outage, timeout): a person takes the message, with the usual
        // acknowledgement and Slack hand-off, so nothing goes quiet while the AI is down.
        aiError = aiFailure(err);
        logger.error(`[triage] classify failed (${aiError}) for ${p.channel}#${p.conversation_ref}`);
      }
    }
    if (!c) c = {
      topic: "other", severity: "medium", route: "HUMAN", confidence: 0, language: "en",
      summary: aiError ? "not classified: AI unavailable" : textual ? "could not classify" : `${p.media_type} message`,
    };

    // An AI failure always reaches a person: it skips the topic config, so a topic switched off cannot silence it.
    let d: RouteDecision = aiError
      ? { route: "HUMAN", reason: `AI unavailable (${aiError})`, ack: true, urgent: false, silent: false }
      : decideRoute({ channel: p.channel, senderType: who.type, classification: c, topicConfig: config.get(c.topic) ?? null });
    if (leadPerson && d.route !== "HUMAN") d = { route: "HUMAN", reason: leadPerson, ack: true, urgent: false, silent: false };
    await updateTriageItem(itemId, {
      topic: c.topic, severity: c.severity, language: c.language, confidence: c.confidence, route: d.route, route_reason: d.reason,
      ...(aiError ? { error: `classify failed: ${aiError}` } : {}),
    });

    // 3a. the caregiver agent has this message too: only one of us replies (agentTurn.rules.ts)
    const turn = triageTurn({
      channel: p.channel, agentHasIt: agentHasTurn(p.from_phone), aiFailed: !!aiError, textual, route: d.route,
    });
    if (turn === "leave") {
      await updateTriageItem(itemId, { route: "SKIP", route_reason: `${d.reason}; the caregiver agent answers`, status: "skipped" });
      return;
    }
    if (turn === "quiet") d = { ...d, ack: false, reason: `${d.reason}; the caregiver agent replies` };

    // 3b. asks for something they may not see (other people's details, company figures, our systems):
    //     a polite no in Madhavi's words, and an FYI in the support Slack with no deadline (2026-12-15).
    const declineText = turn !== "quiet" && shouldDecline({ channel: p.channel, senderType: who.type, restricted: c.restricted, confidence: c.confidence, decision: d })
      ? safeHandoffReply(c.handoff_reply) : null;
    if (declineText) {
      const r = await send(declineText, false);
      await updateTriageItem(itemId, {
        route: "DECLINE", reply_text: declineText,
        route_reason: r.stale ? "restricted; skipped, newer message or staff replied" : "restricted: politely declined",
        status: dryRun() ? "dry_run" : r.stale ? "closed" : r.ok ? "declined" : "failed",
        answered_at: r.ok && !r.stale ? now : null, error: r.ok || r.stale ? null : "send failed",
      });
      if (r.ok && !r.stale) await notifyDeclined(p, who, c, declineText);
      if (r.ok || r.stale) return;
      // the refusal could not be sent → a person takes it, with the fixed acknowledgement
      d = { route: "HUMAN", reason: "refusal could not be sent", ack: true, urgent: false, silent: false };
      await updateTriageItem(itemId, { route: "HUMAN", route_reason: d.reason });
    }

    if (d.route === "CLOSE") {
      const r = dryRun() ? { ok: true, stale: false } : await closeConversation(p.channel, p.conversation_ref, p.source_msg_id);
      await updateTriageItem(itemId, { status: dryRun() ? "dry_run" : "closed", resolved_at: r.ok ? now : null });
      return;
    }

    // 3c. booking assistant (client app chat, BOOKING_AGENT=on): a booking chat in progress, or a client who
    //     wants to book. Emergencies, complaints, cancellations and money disputes keep their usual route.
    //     Also an equipment / doctor / therapy / tests request (extra_service), drafted by the same agent.
    const actionsOn = enabledActions(process.env);
    const agentTopic = AGENT_TOPICS[c.topic];
    const bookingOn = canBook({
      channel: p.channel, senderType: who.type, clientUserId: who.clientUserId, on: actionsOn.has("booking") || actionsOn.has("service_request"),
    });
    if (bookingOn && !d.urgent && !aiError && !HUMAN_ONLY_TOPICS.has(c.topic as any)) {
      const session = dryRun() ? null : await getActiveBookingSession(p.channel, p.conversation_ref).catch((err) => {
        logger.error("[triage] booking session read failed:", err);
        return null;
      });
      const start = !session && !!agentTopic && actionsOn.has(agentTopic) && d.route === "AUTO_ANSWER";
      if (session || start) {
        const bk = await runBookingStep({
          channel: "app_chat", conversationRef: p.conversation_ref, userId: who.clientUserId as number, firstName: firstName(who.name),
          text: p.text || "", itemId, now, dryRun: dryRun(), context: (await conversation()).messages,
          send: (text, card) => send(text, false, BOOKING_TOPIC, card),
          onRound: typing ? () => setTyping(p.channel, p.conversation_ref, true) : undefined,
          addUsage: add,
          allow: { booking: actionsOn.has("booking"), requests: actionsOn.has("service_request") },
        }, session);
        if (bk.outcome === "done") return;
        if (bk.outcome === "handoff") {
          c = { ...c, topic: BOOKING_TOPIC, summary: bk.summary, handoff_reply: bk.replyText ?? fixedLine("handoff", firstName(who.name)), restricted: false };
          d = { route: "HUMAN", reason: bk.reason, ack: true, urgent: false, silent: false };
          await updateTriageItem(itemId, { topic: BOOKING_TOPIC, route: "HUMAN", route_reason: d.reason });
        } else if (start) {
          // classified as a booking, but the assistant found it is not one: a person reads it
          d = { route: "HUMAN", reason: "booking assistant: not a booking after all", ack: true, urgent: false, silent: false };
          await updateTriageItem(itemId, { route: "HUMAN", route_reason: d.reason });
        }
      }
    }
    // A new booking / service request Madhavi cannot help with here (WhatsApp, switched off, not a known
    // client): the team, in #leads.
    if (agentTopic && d.route === "AUTO_ANSWER") {
      d = { route: "HUMAN", reason: bookingOn ? "booking assistant did not take it" : "booking assistant: app chat only (BOOKING_AGENT)", ack: true, urgent: false, silent: false };
      await updateTriageItem(itemId, { route: "HUMAN", route_reason: d.reason });
    }

    // 4. routine → answer from the person's own records (and ops' notice for the topic, when there is one)
    const notice = d.urgent ? null : activeNotice(config.get(c.topic), now);
    // A card under the answer that opens the app's own screen (Pay my dues, a receipt, attendance…), looked
    // up first so the answer can point to its button. A failed lookup only means no card.
    const cardAction = d.route === "AUTO_ANSWER"
      ? answerCardAction({ topic: c.topic, channel: p.channel, senderType: who.type, clientUserId: who.clientUserId, on: actionsOn })
      : null;
    const card = cardAction
      ? await actionCard(cardAction, who.clientUserId as number, cardExtra(cardAction, { topic: c.topic, text: p.text || "" })).catch(() => null)
      : null;
    // Extend / rate / raise a request are done in the app: with no card to show (WhatsApp, the action off,
    // nothing to extend or rate), a person helps instead of an answer that cannot do it.
    if (d.route === "AUTO_ANSWER" && needsPersonWithoutCard(c.topic, card ? cardAction : null)) {
      d = { route: "HUMAN", reason: `${c.topic}: done in the app, no card to show here`, ack: true, urgent: false, silent: false };
      await updateTriageItem(itemId, { route: "HUMAN", route_reason: d.reason });
    }
    // Set when she told them what the records say and a person must still look: the hand-off below then
    // sends no second message, and the chat stays in Support's "Needs reply" list.
    let toldAlready: string | null = null;
    // The ticket this message belongs to, once raised: its owner and due date go into what she says.
    let caseTicket: CaseTicket | null = null;
    const caregiverTicket = async (reason: string): Promise<string | null> => {
      if (dryRun()) return caseSlackLine({ dryRun: true });
      if (!ticketsOn()) return caseSlackLine({ switchedOff: true });
      const result = await openCaregiverTicket({
        channel: p.channel, conversation_ref: p.conversation_ref, hp_unique_id: who.hpUniqueId as number, topic: c.topic,
        service_request: c.service_request ?? null, summary: String(c.summary || "").slice(0, 240),
        message: String(p.text || "").slice(0, 4000), reason: reason.slice(0, 500), details: c.details ?? {}, severity: c.severity,
      });
      if (result?.ticket) {
        caseTicket = result.ticket;
        await setTriageTicket(itemId, result.ticket.ticket_id);
      } else if (!result) logger.error(`[triage] caregiver ticket not raised for ${p.channel}#${p.conversation_ref}`);
      return caseSlackLine({ result });
    };
    let answeredTicketLine: string | null = null;
    if (d.route === "AUTO_ANSWER") {
      const audience = lookupAudience(c.topic, who.type);
      const id = audience === "caregiver" ? who.hpUniqueId : c.topic === "new_enquiry" ? 0 : who.clientUserId;
      const records = id === null ? undefined : await lookupRecords(audience, c.topic, id);
      const facts = records?.facts;
      const needsPerson = records?.needs_person ?? null;
      let reply: string | null = null;
      let draftError: string | null = null;
      if (facts || notice || card) {
        try {
          const a = await draftAnswer({
            channel: p.channel, topic: c.topic, language: c.language || "en", firstName: firstName(who.name), question: p.text || "",
            facts: answerFacts(facts ?? null, notice, needsPerson),
            appCard: card && cardAction ? CARD_BUTTONS[cardAction] : null,
          });
          add(a.usage);
          reply = a.reply;
        } catch (err) {
          draftError = aiFailure(err);
          logger.error(`[triage] answer failed (${draftError}) for ${p.channel}#${p.conversation_ref}`);
        }
      }
      // The records did not answer it, but the card does what was asked: a short line and the card.
      // (Not a call back: an enquiry the FAQ cannot answer still goes to our team.)
      if (!reply && card && cardAction && cardAction !== "callback" && !draftError) reply = cardLine(cardAction, c.language || "en", firstName(who.name));
      if (reply && needsPerson && shouldOpenCaregiverTicket({
        channel: p.channel, senderType: who.type, hpUniqueId: who.hpUniqueId, quiet: false, decision: { ...d, route: "HUMAN" },
      })) {
        answeredTicketLine = await caregiverTicket(needsPerson);
        reply = [reply, dueLine(c.language, caseTicket)].filter(Boolean).join(" ");
      }
      if (reply) {
        const r = await send(reply, !!needsPerson, c.topic, card);
        await updateTriageItem(itemId, {
          reply_text: reply,
          status: dryRun() ? "dry_run" : r.stale ? "closed" : r.ok ? "answered" : "failed",
          answered_at: r.ok && !r.stale ? now : null,
          route_reason: r.stale ? "routine; skipped, newer message or staff replied" : card ? `routine, with the ${cardAction} card` : "routine",
          error: r.ok || r.stale ? null : "send failed",
        });
        if (r.ok && !r.stale) await shareAnswerWithTeam(p, who, reply, itemId);
        if (r.ok && !r.stale && c.topic === "new_enquiry") {
          const lo = p.channel === "wa_business" ? (await conversation()).leadOwner : null;
          await notifyLead(p, who, c, reply, leadOwnerApplies({ channel: p.channel, senderType: who.type, hasCm: false, leadOwner: lo }) ? lo : null);
        }
        if (r.stale || (r.ok && !needsPerson)) return;
        if (r.ok) toldAlready = reply;
      }
      // nothing to answer from, or the send failed → a person takes it
      const reason = toldAlready ? `answered; a person must look: ${needsPerson}`
        : reply ? "reply could not be sent"
        : draftError ? `AI unavailable while answering (${draftError})`
        : facts === undefined ? "records not reachable"
        : needsPerson ? `a person must look: ${needsPerson}` : "records do not answer it";
      d = { route: "HUMAN", reason, ack: !toldAlready, urgent: false, silent: false };
      await updateTriageItem(itemId, { route: "HUMAN", route_reason: d.reason, ...(draftError ? { error: `answer failed: ${draftError}` } : {}) });
    }

    // 5. hand-off: acknowledgement + Slack + owner + SLA
    let ownerName: string | null = null;
    let advisor: LeadOwner | null = null;
    if (who.type === "caregiver") ownerName = CHAT_SUPPORT_OWNER;
    else if (who.clientUserId && lookupAudience(c.topic, who.type) === "client") {
      const cm = await lookupFacts("client", "cm_contact", who.clientUserId);
      ownerName = (cm && (cm.name || cm.emp_name || cm.fullName)) || null;
    }
    // 5a. no CM and not a caregiver: a PCA lead whose advisor followed up in this chat → the advisor owns it
    if (!ownerName && p.channel === "wa_business" && who.type !== "staff") {
      const lo = (await conversation()).leadOwner;
      if (leadOwnerApplies({ channel: p.channel, senderType: who.type, hasCm: false, leadOwner: lo })) {
        advisor = lo;
        ownerName = advisorOwnerName(lo as LeadOwner);
      }
    }
    let sla = config.get(c.topic)?.sla_minutes ?? 240;
    // 5b. a client's cancel / complaint / money hand-off also raises their support ticket, so the CM gets it
    //     in the CM app like an app-raised ticket (user decision 2026-12-15). Dry run or TRIAGE_TICKETS not on:
    //     say which, raise none.
    //     A caregiver's matter that needs work gets one too (hp-backend app/cg-cases decides which). Raised
    //     before the acknowledgement, so she can say who replies and by when.
    let ticketLine: string | null = answeredTicketLine;
    const kind = ticketKind(c);
    if (kind && shouldRaiseTicket({ channel: p.channel, senderType: who.type, clientUserId: who.clientUserId, decision: d })) {
      if (dryRun()) ticketLine = ticketSlackLine({ kind, dryRun: true });
      else if (!ticketsOn()) ticketLine = ticketSlackLine({ kind, dryRun: false, switchedOff: true });
      else {
        const t = await raiseTicket({
          user_id: who.clientUserId as number, kind, summary: String(c.summary || "").slice(0, 240),
          message: String(p.text || "").slice(0, 4000), channel: p.channel as "wa_business" | "app_chat",
          conversation_ref: p.conversation_ref, severity: c.severity,
        });
        ticketLine = ticketSlackLine({ kind, dryRun: false, result: t.ticket, error: t.error });
        if (t.ticket) {
          await setTriageTicket(itemId, t.ticket.id);
          caseTicket = await linkTicketToChat({
            ticket_id: t.ticket.id, channel: p.channel, conversation_ref: p.conversation_ref, topic: c.topic, message: p.text || "", severity: c.severity,
          });
        }
        else logger.error(`[triage] support ticket not raised for ${p.channel}#${p.conversation_ref}: ${t.error}`);
      }
    }
    if (shouldOpenCaregiverTicket({ channel: p.channel, senderType: who.type, hpUniqueId: who.hpUniqueId, decision: d, quiet: turn === "quiet" })) {
      if (!caseTicket) ticketLine = await caregiverTicket(d.reason);
    }
    let ackedAt: Date | null = toldAlready ? now : null;
    let sentText: string | null = toldAlready;
    let nudgeLine: string | null = null;
    // 5a. emergency: DM their Care Manager FIRST, so the reply only says "informed your Care Manager" when
    //     that really happened (user decision 2026-12-26). The urgent channel post below happens either way.
    let cmReached = false;
    let cmLine: string | null = null;
    if (d.urgent && !d.silent) {
      const target = who.type === "caregiver" && who.hpUniqueId ? { hpUniqueId: who.hpUniqueId }
        : (who.type === "client" || who.type === "patient") && who.clientUserId ? { clientUserId: who.clientUserId } : null;
      if (!target) cmLine = ":x: *Care Manager NOT messaged:* the sender is not linked to a client or caregiver record. Someone here must call them now.";
      else if (dryRun()) cmLine = "_Dry run: would message their Care Manager directly._";
      else {
        const a = await alertCareManager({
          ...target, where: `${CHANNEL_LABEL[p.channel]} #${p.conversation_ref}`,
          from: `${who.name || p.profile_name || "unknown"} (${who.type})`,
          message: String(p.text || `[${p.media_type || "media"}]`), summary: c.summary ?? null,
        });
        cmReached = a.sent;
        cmLine = a.sent
          ? `:white_check_mark: *Care Manager messaged directly:* ${a.cm_name || "yes"}`
          : `:x: *Care Manager NOT messaged${a.cm_name ? ` (${a.cm_name})` : ""}:* ${a.reason || "unknown reason"}. Someone here must call them now.`;
        if (!a.sent) logger.error(`[triage] CM alert not sent for ${p.channel}#${p.conversation_ref}: ${a.reason}`);
      }
      await updateTriageItem(itemId, { route_reason: `${d.reason}; CM ${cmReached ? "messaged" : "not messaged"}` });
    }
    if (!d.silent && d.ack) {
      if (d.urgent || shouldAck(ackCooldownApplies(c.topic) ? await lastAckAt(p.channel, p.conversation_ref, c.topic) : null, now)) {
        // Madhavi's own words for this message when they are safe to send; emergencies and anything the
        // model could not word safely keep the fixed line (ackText), which promises only what code does.
        // Ops' notice for the topic goes under it, as they wrote it.
        const ownWords = !d.urgent && !c.restricted ? safeHandoffReply(c.handoff_reply) : null;
        const due = dueLine(c.language, caseTicket, d.urgent);
        const ack = withNotice([ownWords ?? ackText(c.language, now, d.urgent, cmReached), due].filter(Boolean).join(" "), notice);
        const r = await send(ack, true);
        if (r.ok && !r.stale) { ackedAt = now; sentText = ack; }
        await updateTriageItem(itemId, { reply_text: ack });
      } else if (p.channel !== "wa_group") {
        // 5b. acknowledged on this topic within 4 h, so no new acknowledgement; but the person is still
        //     waiting (an hour, or 3 messages, and no reply from the team) → "still with our team, marked
        //     urgent", and the hand-off is chased sooner (NUDGE_SLA_MINUTES), so the words are true.
        const n = await nudgeCheck(p, now);
        if (n) {
          const text = withNotice(nudgeText(c.language, now), notice);
          const r = await send(text, true);
          if (r.ok && !r.stale) { ackedAt = now; sentText = text; sla = Math.min(sla, NUDGE_SLA_MINUTES); }
          nudgeLine = `:warning: *Still waiting:* ${n.incoming} message${n.incoming === 1 ? "" : "s"} in, ${n.waited} since Madhavi's last reply, no reply from the team.`
            + (r.ok && !r.stale ? " Madhavi told them it is marked urgent." : "");
          await updateTriageItem(itemId, { reply_text: text, route_reason: `${d.reason}; nudged: still waiting` });
        }
      }
    }
    if (!d.silent) {
      // A PCA lead: the advisor hears it in the lead's booking thread. Emergencies, and any note that
      // could not go there, also post to Madhavi's channel as usual.
      const toAdvisor = advisor ? await notifyAdvisor(p, advisor, leadNoteText({
        conversationRef: p.conversation_ref, topic: c.topic, severity: c.severity,
        message: String(p.text || `[${p.media_type || "media"}]`), summary: c.summary, madhaviSaid: sentText, owner: advisor, answered: false,
      })) : false;
      if (!toAdvisor || d.urgent) await notifyTeam(p, who, c, d, ownerName, ticketLine, { advisor: !!advisor, nudgeLine, notice: sentText ? notice : null, cmLine, ticket: caseTicket as CaseTicket | null, said: sentText });
    }
    // The ticket's owner sees what she told them, and that they are still waiting.
    const followed = caseTicket as CaseTicket | null;
    if (followed && !dryRun() && (sentText || nudgeLine)) await caseSaid(followed.ticket_id, sentText, !!nudgeLine);
    await updateTriageItem(itemId, {
      status: dryRun() ? "dry_run" : "handed_off", owner_name: ownerName, owner_emp_id: advisor ? advisor.det_id : null,
      sla_due_at: slaDueAt(now, sla, d.urgent), acked_at: ackedAt,
    });
  } catch (err: any) {
    logger.error("[triage] run failed:", err);
    await updateTriageItem(itemId, { status: "failed", error: String(err?.message || err).slice(0, 500) }).catch(() => {});
  } finally {
    if (usage.input_tokens || usage.output_tokens) await recordUsage(p, itemId, usage).catch(() => {});
  }
}

/**
 * A client asked 1:1 (WhatsApp Business / app) and Madhavi answered: copy the question and the full
 * reply into the client's WhatsApp group(s) so the CM and team see what was said.
 * User decision 2026-12-10: the FULL reply, amounts included, although family members read the group.
 * Answers only (hand-offs go to Slack); not for questions asked in the group itself.
 * Switch: TRIAGE_SHARE_TO_GROUP=false turns it off. Never throws.
 */
async function shareAnswerWithTeam(p: TriageInbound, who: Who, reply: string, itemId: number) {
  try {
    if (dryRun() || !shareToGroup() || p.channel === "wa_group" || !who.clientUserId) return;
    if (who.type !== "client" && who.type !== "patient") return;
    const groups = await getClientGroups(who.clientUserId);
    if (!groups.length) return;
    const where = p.channel === "app_chat" ? "in the app" : "on WhatsApp";
    const note = [
      `📋 Madhavi replied to ${who.name || p.profile_name || "the client"} ${where}:`,
      `Q: ${String(p.text || "").replace(/\s+/g, " ").slice(0, 300)}`,
      `A: ${reply}`,
    ].join("\n").slice(0, 1500);
    let shared = 0;
    for (const g of groups) if (await postToGroup(g.chat_id, note)) shared++;
    await updateTriageItem(itemId, { shared_group_count: shared });
  } catch (err) {
    logger.error("[triage] sharing answer with the group failed:", err);
  }
}

/** Token spend goes into the shared agent-run log, so it shows with Madhavi's other runs. */
async function recordUsage(p: TriageInbound, itemId: number, usage: Usage) {
  const runId = await insertAgentRun({
    hp_unique_id: p.sender?.hp_unique_id ? Number(p.sender.hp_unique_id) : null,
    caregiver_name: p.profile_name ?? null,
    caregiver_phone: p.from_phone,
    chat_id: String(p.conversation_ref).slice(0, 16),
    agent_key: "support_triage",
    trigger_source: "support_triage",
    last_caregiver_message: p.text,
  });
  await updateAgentRunCompleted(runId, {
    status: "completed", chat_id: null, reply_message: null, topic: null, summary: `triage item ${itemId} (${p.channel})`,
    severity: null, severity_reason: null, escalated: false, error: null, ...usage,
  });
  await updateTriageItem(itemId, { agent_run_id: runId });
}
