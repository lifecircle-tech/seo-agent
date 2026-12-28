// AI registration agent on WhatsApp (plan "AI Registration Agent", D1–D21): orchestration.
//   /digital-manager (server.ts) → shouldRouteToRegAgent(phone) → runRegAgentForChat(chat_id, phone), debounced per chat.
//   hp-backend /internal/reg-agent holds the conversation state and does every write; the WhatsApp service holds
//   the messages (the transcript is read back from it each run). Madhavi keeps only the numbers read from
//   photos, in memory, for a short time (never in a log, never shown to the model).
//
// Env (Madhavi): REG_AGENT_ENABLED=1, REG_AGENT_TOKEN, REG_AGENT_HP_URL (else TRIAGE_HP_URL), REG_AGENT_PRIVACY_URL,
// optional REG_AGENT_MODEL / REG_AGENT_EFFORT / REG_AGENT_FALLBACKS. hp-backend needs its own REG_AGENT_ENABLED=1.
import { whatsapp } from "../../whatsapp/client";
import { logger } from "../utils/logger";
import { regApi, regBackendConfigured } from "./regAgent.backend";
import { runRegTurn, type RegTurnContext, type RegTurnResult } from "./regAgent.agent";
import {
  regAgentOn, splitPending, inboundKind, describeForModel, earlierTurns, allowedMediaIds, safeRegReply, noticeText, NOTICE_VERSION,
  voiceLine, handoffLine, todayIst, isStopWord, stoppedLine, type WaMessage,
  regAppChatOn, appChatToWa, chatAttachmentId,
} from "./regAgent.rules";
import { appChatMessages, appChatAttachment, sendReply, setTyping } from "./triage.backends";

export const regAgentEnabled = () => regAgentOn(process.env.REG_AGENT_ENABLED) && regBackendConfigured();

// Numbers read from photos (full Aadhaar / PAN / account / IFSC), per conversation, for 2 hours.
// Published Registration Guide text (hp-backend caches it too). Kept 5 min; on a failed read the last copy is used.
const GUIDE_TTL_MS = 5 * 60 * 1000;
let guideMemory: { at: number; text: string } = { at: 0, text: "" };
async function publishedGuide(): Promise<string> {
  if (Date.now() - guideMemory.at < GUIDE_TTL_MS) return guideMemory.text;
  const r = await regApi.guide();
  if (r.ok && r.data) guideMemory = { at: Date.now(), text: String(r.data.text || "") };
  else guideMemory = { at: Date.now() - GUIDE_TTL_MS + 60_000, text: guideMemory.text }; // retry in a minute
  return guideMemory.text;
}

const PREFILL_TTL_MS = 2 * 60 * 60 * 1000;
const prefillMemory = new Map<number, { at: number; values: Record<string, any> }>();
function prefillFor(conv: number): Record<string, any> {
  const now = Date.now();
  for (const [k, v] of prefillMemory) if (now - v.at > PREFILL_TTL_MS) prefillMemory.delete(k);
  let e = prefillMemory.get(conv);
  if (!e) { e = { at: now, values: {} }; prefillMemory.set(conv, e); }
  e.at = now;
  return e.values;
}

const tail10 = (phone: string) => String(phone || "").replace(/\D/g, "").slice(-10);

/**
 * Should this WhatsApp number's message go to the registration agent? Read-only (hp-backend /route).
 * false when the agent is off, hp-backend says no (Bench / Working caregivers, clients, staff), or hp-backend
 * cannot be reached: the message then goes the old way.
 */
export async function shouldRouteToRegAgent(phone: string): Promise<boolean> {
  return (await regRouteFor(phone, null)) === "REG";
}

/**
 * Where this message goes: REG (the registration agent), CONTACT (a reference / family member answering, D22)
 * or null (the old way). Read-only (hp-backend /route); any failure → null.
 */
export async function regRouteFor(phone: string, text: string | null): Promise<"REG" | "CONTACT" | null> {
  if (!regAgentEnabled()) return null;
  const p = tail10(phone);
  if (p.length !== 10) return null;
  const r = await regApi.route(p, text);
  if (!r.ok || !r.data?.route) return null;
  return r.data.reason === "CONTACT" ? "CONTACT" : "REG";
}

/** A reference / family member wrote (code or an answer): hp-backend runs the questions, we send its reply. */
const contactQueue = new Map<string, Promise<void>>();
export function runContactReply(chat_id: string, phone: string, text: string): Promise<void> {
  // One at a time per chat, in arrival order (each message is an answer to the previous question).
  const next = (contactQueue.get(chat_id) || Promise.resolve()).then(() => contactReply(chat_id, phone, text)).catch(() => {});
  contactQueue.set(chat_id, next);
  void next.finally(() => { if (contactQueue.get(chat_id) === next) contactQueue.delete(chat_id); });
  return next;
}

async function contactReply(chat_id: string, phone: string, text: string): Promise<void> {
  const r = await regApi.contactInbound(tail10(phone), text);
  if (!r.ok || !r.data?.handled || !r.data.reply) {
    if (!r.ok) logger.error(`[reg-contact] inbound failed (${r.status})`);
    return;
  }
  try { await whatsapp.sendText(chat_id, String(r.data.reply)); } catch (err: any) {
    logger.error(`[reg-contact] WhatsApp send failed: ${err?.code || err?.status || err?.name || "error"}`);
  }
}

/** The note at the top of the model's latest message: what the profile says now. */
export function systemNote(start: any, lang: string | null): string {
  const snap = start?.snapshot || {};
  const items: any[] = Array.isArray(snap.items) ? snap.items : [];
  const done = items.filter((i) => i.done).map((i) => i.key);
  const skipped = items.filter((i) => i.skipped).map((i) => i.key);
  const todo = items.filter((i) => i.required && !i.done && !i.skipped).map((i) => i.key);
  const lines = [
    `today ${todayIst()}`,
    `mode ${start?.mode || "REGISTER"}`,
    `language ${lang || "not known yet"}`,
    (start?.needs_notice ?? start?.is_new) ? "first reply to them: the privacy notice was just sent above your reply; greet them (they may be replying to a reminder) and ask their language if not known" : null,
    snap.first_name ? `first name ${snap.first_name}` : null,
    snap.stage_plain ? `stage "${snap.stage_plain}"` : null,
    Array.isArray(snap.contacts) && snap.contacts.length
      ? `contacts: ${snap.contacts.map((c: any) => `${c.kind.toLowerCase()} ${c.name_first} ${c.status.toLowerCase()}${c.sms_code_sent && c.status === "PENDING" ? " (SMS code sent: ask her to type it)" : ""}`).join("; ")}` : null,
    `CHECKLIST done=[${done.join(",")}] skipped=[${skipped.join(",")}] still needed=[${todo.join(",")}] next=${snap.next || "AADHAAR_FRONT"} (${snap.pct_complete ?? 0}% complete)`,
    Array.isArray(snap.rejected_docs) && snap.rejected_docs.length
      ? `rejected documents to ask again: ${snap.rejected_docs.map((d: any) => `${d.doc_type} (${String(d.reason || "").slice(0, 80)})`).join("; ")}` : null,
    start?.lead_facts ? `from their earlier screening call (read back for a quick "still right?" and save once confirmed): ${JSON.stringify(start.lead_facts).slice(0, 400)}` : null,
    start?.cg_message && !start?.handoff ? `cg_message: "${start.cg_message}"` : null,
  ].filter(Boolean);
  return `[${lines.join("; ")}]`;
}

async function send(chat_id: string, conv: number, text: string, extra: { lang?: string | null; model?: string | null; tokens_in?: number; tokens_out?: number } = {}) {
  let wamid: string | null = null;
  try {
    const sent = await whatsapp.sendText(chat_id, text);
    wamid = sent.wamid;
  } catch (err: any) {
    logger.error(`[reg-agent] conv ${conv}: WhatsApp send failed: ${err?.code || err?.status || err?.name || "error"}`);
    return false;
  }
  await regApi.outbound(conv, { preview: text, lang: extra.lang ?? null, external_msg_id: wamid, model: extra.model ?? null, tokens_in: extra.tokens_in, tokens_out: extra.tokens_out });
  return true;
}

/** One debounced run for a chat: log the new messages, then reply once. Never throws. */
export async function runRegAgentForChat(chat_id: string, phone: string): Promise<void> {
  const p = tail10(phone);
  const st = await regApi.start(p, "WHATSAPP");
  if (!st.ok || !st.data?.conversation_id) {
    logger.error(`[reg-agent] start failed (${st.status}${st.data?.error ? ` ${st.data.error}` : ""})`);
    return;
  }
  const start: any = st.data;
  const conv = Number(start.conversation_id);
  let lang: string | null = start.lang || null;

  let page;
  try { page = await whatsapp.getChatMessages(chat_id, { limit: 60 }); } catch (err: any) {
    logger.error(`[reg-agent] conv ${conv}: could not read the chat: ${err?.code || err?.status || "error"}`);
    return;
  }
  const all = (page?.messages || []) as unknown as WaMessage[];
  const { earlier, pending } = splitPending(all);
  if (!pending.length) return;

  // Masked log of every new message (dedupe on the WhatsApp message id), even when the bot is paused.
  for (const m of pending) {
    await regApi.inbound(conv, { kind: inboundKind(m), text: describeForModel(m).replace(/ media_id=\S+/, ""), external_msg_id: m.wamid });
  }
  if (start.bot_paused) return; // a person from the team is handling this chat

  const last = pending[pending.length - 1];
  if (last.wamid) whatsapp.markAsRead(last.wamid, { typing: true }).catch(() => {});

  // Blocked (blacklisted, terminated, permanent): the safe message once, then a person (D15).
  if (start.handoff === "BLOCKED" || start.mode === "BLOCKED") {
    await regApi.handoff(conv, "BLOCKED", "Blocked case wrote on the registration chat.");
    if (start.cg_message) await send(chat_id, conv, String(start.cg_message), { lang });
    return;
  }

  // STOP (offered in the reminder template): no more reminders; with no profile the chat is closed.
  if (pending.length === 1 && isStopWord(last.text)) {
    await regApi.close(conv, "NOT_INTERESTED");
    await send(chat_id, conv, stoppedLine(lang), { lang });
    return;
  }

  // Voice notes are not supported yet (D19).
  if (pending.every((m) => inboundKind(m) === "VOICE")) {
    await send(chat_id, conv, voiceLine(lang), { lang });
    return;
  }

  // First reply: the privacy notice (D12), logged as notice consent. Also for app registrants who were
  // seeded for reminders and are replying for the first time (needs_notice).
  if (start.needs_notice ?? start.is_new) {
    const notice = noticeText(process.env.REG_AGENT_PRIVACY_URL || null);
    if (await send(chat_id, conv, notice, { lang })) {
      await regApi.consent(conv, { kind: "NOTICE", text: notice, text_version: NOTICE_VERSION, lang, external_msg_id: last.wamid });
    }
  }

  const ctx: RegTurnContext = {
    conversationId: conv,
    allowedMedia: allowedMediaIds(all),
    download: (mediaId) => whatsapp.downloadMedia(mediaId),
    prefill: prefillFor(conv),
    lang,
    latestWamid: last.wamid,
  };
  const userMessage = `${systemNote(start, lang)}\n${pending.map(describeForModel).filter(Boolean).join("\n")}`;

  let result: RegTurnResult;
  try {
    result = await runRegTurn({ ctx, transcript: earlierTurns(earlier), userMessage, guideText: await publishedGuide(), fast: !!start?.snapshot?.fast_verify,
      contacts: !!start?.snapshot?.contact_confirm, pool: !!start?.pool_enabled });
  } catch (err: any) {
    logger.error(`[reg-agent] conv ${conv}: model call failed: ${err?.status || err?.name || "error"}`);
    await regApi.handoff(conv, "OTHER", "The AI could not be reached.");
    await send(chat_id, conv, handoffLine(lang), { lang });
    return;
  }
  lang = ctx.lang;

  // A colleague may have taken the chat over while the model was thinking: then stay quiet (their reply wins).
  // Skipped when the backend itself paused the chat during this turn (a block / hand-off whose message we send).
  if (!ctx.handedOff) {
    const again = await regApi.route(p);
    if (again.ok && again.data?.bot_paused) {
      logger.log(`[reg-agent] conv ${conv}: taken over during the reply, not sent`);
      return;
    }
  }
  const meta = { lang, model: result.model, tokens_in: result.usage.input_tokens, tokens_out: result.usage.output_tokens };

  if (result.kind === "handoff") {
    await regApi.handoff(conv, result.reason, result.note);
    await send(chat_id, conv, safeRegReply(result.text) || handoffLine(lang), meta);
    return;
  }
  if (result.kind === "close") {
    await regApi.close(conv, result.reason);
    const t = safeRegReply(result.text);
    if (t) await send(chat_id, conv, t, meta);
    return;
  }

  if (result.kind === "support") return; // app chat only (never offered on WhatsApp)
  let text = safeRegReply(result.text) || ctx.cgMessage || null;
  if (ctx.handedOff && !text) text = handoffLine(lang);
  if (ctx.agreementLink) text = `${text ? `${text}\n\n` : ""}${ctx.agreementLink}`;
  if (ctx.digilockerLink) text = `${text ? `${text}\n\n` : ""}${ctx.digilockerLink}`;
  if (text) await send(chat_id, conv, text, meta);
  else if (lang !== start.lang) await regApi.outbound(conv, { preview: "", lang });
  // D22: each confirmation message as its own WhatsApp message, so she can forward it as it is.
  for (const f of ctx.forwardMessages || []) await send(chat_id, conv, f, { lang });
}

// ── App chat (step 9, user decisions 28-Dec) ────────────────────────────────────────
// A caregiver still registering (HP01–HP04 or Pool) who writes in the partner-app chat gets the registration
// agent, on the same conversation as WhatsApp (D1: one per phone). Her photos / PDFs are checked as documents
// at once. A support question (payment, client, app trouble) goes back to support triage (send_to_support).
// Switch: REG_AGENT_APP_CHAT=1 (Madhavi) plus REG_AGENT_ENABLED. Replies go through hp-backend
// /internal/chat-triage/threads/:id/reply (one reply per message: the stale guard allows one).

export const regAppChatEnabled = () => regAgentEnabled() && regAppChatOn(process.env.REG_AGENT_APP_CHAT);

export interface AppChatInbound {
  conversation_ref: string;
  source_msg_id: string;
  from_phone: string | null;
  sender?: { type: "client" | "caregiver"; user_id?: number | null; hp_unique_id?: string | number | null } | null;
}

/**
 * Should this app chat message go to the registration agent? Read-only (hp-backend /route).
 * Caregivers only; off, unreachable or not registering → false (support triage as before).
 */
export async function shouldRouteAppChatToRegAgent(p: AppChatInbound): Promise<boolean> {
  if (!regAppChatEnabled() || p.sender?.type !== "caregiver" || !p.from_phone) return false;
  return (await regRouteFor(p.from_phone, null)) === "REG";
}

/**
 * One debounced run for an app chat thread. "SUPPORT" = the caller runs support triage on the message
 * instead. Never throws.
 */
export async function runRegAgentForAppChat(p: AppChatInbound): Promise<"DONE" | "SUPPORT"> {
  const ref = p.conversation_ref;
  const phone = tail10(p.from_phone || "");
  const st = await regApi.start(phone, "APPCHAT", Number(ref) || null);
  if (!st.ok || !st.data?.conversation_id) {
    logger.error(`[reg-agent app] start failed (${st.status}${st.data?.error ? ` ${st.data.error}` : ""})`);
    return "SUPPORT";
  }
  const start: any = st.data;
  const conv = Number(start.conversation_id);
  let lang: string | null = start.lang || null;

  const page = await appChatMessages(ref);
  if (!page) { logger.error(`[reg-agent app] conv ${conv}: could not read the chat`); return "SUPPORT"; }
  if (!page.open) return "DONE";
  const all = appChatToWa(page.messages);
  const { earlier, pending } = splitPending(all);
  if (!pending.length) return "DONE";
  const last = pending[pending.length - 1];
  const latestId = String(last.wamid || "").replace(/^app:/, "");
  if (latestId !== String(p.source_msg_id)) return "DONE"; // a newer message has its own run

  for (const m of pending) {
    await regApi.inbound(conv, { kind: inboundKind(m), text: describeForModel(m).replace(/ media_id=\S+/, ""), external_msg_id: m.wamid });
  }
  // Pause / Resume switch on AI Registrations (D21): the assistant is paused for everyone, so normal support answers.
  if (start.paused_all) return "SUPPORT";
  if (start.bot_paused) return "DONE"; // a person from the team is handling this chat

  const reply = async (text: string, extra: { model?: string | null; tokens_in?: number; tokens_out?: number } = {}) => {
    const r = await sendReply("app_chat", ref, latestId, text, { markRead: false, ack: false });
    if (!r.ok) {
      logger.warn(`[reg-agent app] conv ${conv}: reply not sent${r.stale ? " (newer message or staff answered)" : ""}`);
      return false;
    }
    await regApi.outbound(conv, { preview: text, lang, external_msg_id: null, model: extra.model ?? null, tokens_in: extra.tokens_in, tokens_out: extra.tokens_out });
    return true;
  };

  await setTyping("app_chat", ref, true).catch(() => {});
  try {
    if (start.handoff === "BLOCKED" || start.mode === "BLOCKED") {
      await regApi.handoff(conv, "BLOCKED", "Blocked case wrote on the registration chat (app).");
      if (start.cg_message) await reply(String(start.cg_message));
      return "DONE";
    }
    if (pending.length === 1 && isStopWord(last.text)) {
      await regApi.close(conv, "NOT_INTERESTED");
      await reply(stoppedLine(lang));
      return "DONE";
    }

    // One reply per message in app chat: the privacy notice goes at the top of it (D12).
    let notice: string | null = null;
    if (start.needs_notice ?? start.is_new) notice = noticeText(process.env.REG_AGENT_PRIVACY_URL || null);

    const ctx: RegTurnContext = {
      conversationId: conv,
      allowedMedia: allowedMediaIds(all),
      download: async (mediaId) => {
        const id = chatAttachmentId(mediaId);
        if (!id) throw new Error("not an app chat attachment");
        return appChatAttachment(id);
      },
      prefill: prefillFor(conv),
      lang,
      latestWamid: last.wamid,
    };
    const userMessage = `${systemNote(start, lang)}\n${pending.map(describeForModel).filter(Boolean).join("\n")}`;

    let result: RegTurnResult;
    try {
      result = await runRegTurn({ ctx, transcript: earlierTurns(earlier), userMessage, guideText: await publishedGuide(), fast: !!start?.snapshot?.fast_verify,
        contacts: !!start?.snapshot?.contact_confirm, pool: !!start?.pool_enabled, appChat: true });
    } catch (err: any) {
      logger.error(`[reg-agent app] conv ${conv}: model call failed: ${err?.status || err?.name || "error"}`);
      await regApi.handoff(conv, "OTHER", "The AI could not be reached (app chat).");
      await reply(handoffLine(lang));
      return "DONE";
    }
    lang = ctx.lang;
    if (result.kind === "support") return "SUPPORT";

    if (!ctx.handedOff) {
      const again = await regApi.route(phone);
      if (again.ok && again.data?.bot_paused) return "DONE";
    }
    const meta = { model: result.model, tokens_in: result.usage.input_tokens, tokens_out: result.usage.output_tokens };
    const withNotice = (t: string | null) => [notice, t].filter(Boolean).join("\n\n") || null;
    const sendFinal = async (t: string | null) => {
      const text = withNotice(t);
      if (!text) { if (lang !== start.lang) await regApi.outbound(conv, { preview: "", lang }); return; }
      if ((await reply(text, meta)) && notice) {
        await regApi.consent(conv, { kind: "NOTICE", text: notice, text_version: NOTICE_VERSION, lang, external_msg_id: last.wamid });
      }
    };

    if (result.kind === "handoff") {
      await regApi.handoff(conv, result.reason, result.note);
      await sendFinal(safeRegReply(result.text) || handoffLine(lang));
      return "DONE";
    }
    if (result.kind === "close") {
      await regApi.close(conv, result.reason);
      await sendFinal(safeRegReply(result.text));
      return "DONE";
    }
    let text = safeRegReply(result.text) || ctx.cgMessage || null;
    if (ctx.handedOff && !text) text = handoffLine(lang);
    if (ctx.agreementLink) text = `${text ? `${text}\n\n` : ""}${ctx.agreementLink}`;
    if (ctx.digilockerLink) text = `${text ? `${text}\n\n` : ""}${ctx.digilockerLink}`;
    // D22: the confirmation messages for her contacts, in the same reply (she copies them from here).
    for (const fwd of ctx.forwardMessages || []) text = `${text ? `${text}\n\n` : ""}${fwd}`;
    await sendFinal(text);
    return "DONE";
  } finally {
    await setTyping("app_chat", ref, false).catch(() => {});
  }
}
