// Booking assistant (client app chat): one client message in a booking chat → Madhavi's reply (and card),
// the session saved, or a hand-off the caller (triage.service.ts) sends on to the team. Never throws.
// Switch: BOOKING_AGENT=on (and the usual TRIAGE_ENABLED / TRIAGE_SEND). Policy: booking.rules.ts.
import { logger } from "../utils/logger";
import { updateTriageItem } from "../models/triage.model";
import { getActiveBookingSession, startBookingSession, saveBookingSession, endBookingSession, type BookingSession } from "../models/booking.model";
import { runBookingTurn } from "./booking.agent";
import { bookingClient } from "./triage.backends";
import {
  BOOKING_TOPIC, pendingUserText, appendTurns, safeBookingReply, cardMessageText, fixedLine, draftButton, pickMessageText, isPickCard,
  PICK_WHATS, pickCard, pickedSenior, waitingRequests, waitingLine, type AgentAllow, type PickWhat,
} from "./booking.rules";
import type { Usage } from "./triage.ai";

export interface BookingStepContext {
  channel: "app_chat";
  conversationRef: string;
  userId: number;
  firstName: string | null;
  text: string;
  itemId: number;
  now: Date;
  dryRun: boolean;
  /** Earlier messages of the chat, oldest first (for the burst of messages this run covers). */
  context: { direction: string; text: string }[];
  send: (text: string, card: Record<string, unknown> | null) => Promise<{ ok: boolean; stale: boolean }>;
  onRound?: () => Promise<void>;
  addUsage: (u: Usage) => void;
  /** Which drafts are switched on. Default: both. */
  allow?: AgentAllow;
}

export type BookingStep =
  | { outcome: "done" }
  /** Not about the booking: the caller triages the message as usual. */
  | { outcome: "not_booking" }
  /** A person takes it: the caller acknowledges (replyText if safe), posts to #leads, records the hand-off. */
  | { outcome: "handoff"; reason: string; summary: string; replyText: string | null };

const IST_MS = 5.5 * 3600_000;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "[Today: Tue 22 Dec 2026 (2026-12-22), 11:30 IST · client: Sindhu]" — the note on top of a client message. */
export function systemNote(now: Date, firstName: string | null): string {
  const d = new Date(now.getTime() + IST_MS);
  const iso = d.toISOString();
  const day = `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} (${iso.slice(0, 10)}), ${iso.slice(11, 16)} IST`;
  return `[Today: ${day} · client: ${firstName || "name not known"}]`;
}

/** What the card showed, as a note in Madhavi's own turn, so a later change can reuse its ids. */
function cardNote(card: Record<string, unknown>): string {
  if (isPickCard(card)) {
    if (card.what === "start_date" || card.what === "end_date") return `[cards shown to pick the ${String(card.what)}: any day from ${String(card.min)} to ${String(card.max)}]`;
    const options = Array.isArray(card.options) ? (card.options as { id: number; title: string; group?: string }[]) : [];
    if (card.what === "care_type") return `[cards shown to pick the care_type: ${JSON.stringify(options.map((o) => ({ category: o.title.toLowerCase() })))}]`;
    const key = card.what === "service" ? "service_city_id" : "id";
    return `[cards shown to pick a ${String(card.what)}: ${JSON.stringify(options.map((o) => ({ [key]: o.id, name: [o.group, o.title].filter(Boolean).join(" · ") })))}]`;
  }
  const keep = card.type === "service_draft"
    ? ["type", "serviceCityId", "serviceName", "kind", "cityId", "patientId", "addressId", "startDate", "endDate", "what"]
    : ["serviceCityId", "serviceName", "cityId", "patientId", "addressId", "startDate", "endDate", "healthConditionIds", "coupon"];
  return `[card shown: ${JSON.stringify(Object.fromEntries(keep.map((k) => [k, card[k] ?? null])))}]`;
}

/**
 * The client picked a senior whose booking request is still waiting for confirmation (the server takes no
 * second one): say so now, in code, and show the seniors again, instead of letting the model ask every other
 * question and hand off at the end. Null when the message is not such a pick (or anything fails): the model
 * runs as usual. Never throws.
 */
async function waitingSeniorStep(
  ctx: BookingStepContext, s: BookingSession | null, userText: string, userMessage: string,
): Promise<BookingStep | null> {
  try {
    const picked = s ? pickedSenior(s.transcript, userText) : null;
    if (!s || !picked) return null;
    const facts = await bookingClient(ctx.userId);
    const w = facts.ok ? waitingRequests(facts.data).get(picked.id) : undefined;
    if (!w) return null;
    const intro = waitingLine(picked.name, w, ctx.firstName);
    const pick = pickCard("senior", facts.data);
    const text = pickMessageText(intro, pick.text, "senior");
    const card = { ...pick.card, intro };
    const sent = await ctx.send(text, card);
    if (sent.ok && !sent.stale && !ctx.dryRun) {
      await saveBookingSession(s.id, {
        transcript: appendTurns(s.transcript, userMessage, `${text}\n${cardNote(card)}`), status: "active", endReason: null,
        card: null, cardShown: false, usage: { input_tokens: 0, output_tokens: 0 }, itemId: ctx.itemId,
      }).catch((err) => logger.error("[booking] could not save the session:", err));
    }
    await updateTriageItem(ctx.itemId, {
      topic: BOOKING_TOPIC, route: "BOOKING", reply_text: text,
      route_reason: `booking assistant session ${s.id}: request #${w.bookingId} still waiting for this senior${sent.stale ? "; skipped, newer message or staff replied" : ""}`,
      status: ctx.dryRun ? "dry_run" : sent.stale ? "closed" : sent.ok ? "answered" : "failed",
      answered_at: sent.ok && !sent.stale ? ctx.now : null, error: sent.ok || sent.stale ? null : "send failed",
    });
    if (sent.ok || sent.stale) return { outcome: "done" };
    return { outcome: "handoff", reason: "booking reply could not be sent", summary: `Client is booking for ${picked.name}, whose request #${w.bookingId} is still waiting.`, replyText: null };
  } catch (err) {
    logger.error("[booking] waiting-request check failed:", err);
    return null;
  }
}

/**
 * Run one message of a booking chat. `session` null = start one (the message was classified new_booking).
 * Dry run: the agent runs and the item records what would have been sent, but no session is kept.
 */
export async function runBookingStep(ctx: BookingStepContext, session: BookingSession | null): Promise<BookingStep> {
  let s = session;
  if (!s && !ctx.dryRun) {
    const id = await startBookingSession({ channel: ctx.channel, conversation_ref: ctx.conversationRef, user_id: ctx.userId }).catch((err) => {
      logger.error("[booking] could not start a session:", err);
      return null;
    });
    if (!id) return { outcome: "handoff", reason: "booking assistant not set up (no session table)", summary: "Client wants to book a service.", replyText: null };
    s = { id, user_id: ctx.userId, turns: 0, transcript: [], card: null, cards_shown: 0 };
  }
  // A session belongs to one client: a chat thread never changes hands, but never mix two people's data.
  if (s && s.user_id !== ctx.userId) {
    await endBookingSession(s.id, "different user").catch(() => {});
    return { outcome: "handoff", reason: "booking session belongs to another user", summary: "Client wants to book a service.", replyText: null };
  }

  const userText = pendingUserText(ctx.context, ctx.text);
  const userMessage = `${systemNote(ctx.now, ctx.firstName)}\n${userText}`;

  const waiting = await waitingSeniorStep(ctx, s, userText, userMessage);
  if (waiting) return waiting;

  let r;
  try {
    r = await runBookingTurn({
      userId: ctx.userId, conversationRef: ctx.conversationRef, transcript: s ? s.transcript : [], userMessage, onRound: ctx.onRound,
      allow: ctx.allow,
    });
  } catch (err: any) {
    const why = err?.status ? `${err.status} ${err?.error?.error?.type || "error"}` : String(err?.constructor?.name || err?.message || "error").slice(0, 80);
    logger.error(`[booking] agent failed (${why}) for app_chat#${ctx.conversationRef}`);
    if (s && !ctx.dryRun) await endBookingSession(s.id, `AI unavailable (${why})`.slice(0, 100)).catch(() => {});
    return { outcome: "handoff", reason: `AI unavailable while booking (${why})`, summary: `Client is booking a service: ${userText.slice(0, 300)}`, replyText: null };
  }
  ctx.addUsage(r.usage);

  if (r.kind === "stop" && r.reason === "other_topic") {
    if (s && !ctx.dryRun) await endBookingSession(s.id, "client moved to another topic").catch(() => {});
    return { outcome: "not_booking" };
  }

  const save = async (status: "active" | "handed_off" | "ended", assistant: string | null, endReason: string | null, card: Record<string, unknown> | null = null) => {
    if (!s || ctx.dryRun) return;
    await saveBookingSession(s.id, {
      transcript: appendTurns(s.transcript, userMessage, assistant), status, endReason, card, cardShown: !!card, usage: r.usage, itemId: ctx.itemId,
    }).catch((err) => logger.error("[booking] could not save the session:", err));
  };

  if (r.kind === "handoff") {
    const reply = safeBookingReply(r.text);
    await save("handed_off", reply, `handed off: ${r.reason}`);
    return { outcome: "handoff", reason: `booking assistant: ${r.reason}`, summary: r.summary || `Client is booking a service: ${userText.slice(0, 300)}`, replyText: reply };
  }

  // A reply (maybe with a card), or "not now".
  const card = r.kind === "reply" ? r.card : null;
  const said = safeBookingReply(r.text);
  let text: string;
  let sentCard: Record<string, unknown> | null = null;
  const cardText = r.kind === "reply" && r.cardText ? r.cardText : "";
  if (card && isPickCard(card)) {
    const what: PickWhat = (PICK_WHATS as readonly unknown[]).includes(card.what) ? (card.what as PickWhat) : "senior";
    const intro = said ?? fixedLine(`pick_${what}`, ctx.firstName);
    text = pickMessageText(intro, cardText, what);
    sentCard = { ...card, intro };
  } else if (card) {
    const intro = said ?? fixedLine("card", ctx.firstName);
    text = cardMessageText(intro, cardText, draftButton(card));
    sentCard = { ...card, intro };
  } else if (said) {
    text = said;
  } else if (r.kind === "stop") {
    text = fixedLine("not_ready", ctx.firstName);
  } else {
    // Nothing safe to say (empty, a claim that it is booked, a link): a person takes it.
    await save("handed_off", null, "no safe reply");
    return { outcome: "handoff", reason: "booking assistant: no safe reply", summary: `Client is booking a service: ${userText.slice(0, 300)}`, replyText: null };
  }

  const sent = await ctx.send(text, sentCard);
  const ended = r.kind === "stop";
  if (sent.ok && !sent.stale) {
    // The session's card is the latest draft; a picker is not one.
    await save(ended ? "ended" : "active", sentCard ? `${text}\n${cardNote(sentCard)}` : text, ended ? "client not ready" : null,
      sentCard && !isPickCard(sentCard) ? sentCard : null);
  }
  await updateTriageItem(ctx.itemId, {
    topic: BOOKING_TOPIC, route: "BOOKING", reply_text: text,
    route_reason: `booking assistant${s ? ` session ${s.id}` : ""}${sentCard ? (isPickCard(sentCard) ? `: ${String(sentCard.what)} picker shown` : ": card shown") : ended ? ": client not ready" : ""}${sent.stale ? "; skipped, newer message or staff replied" : ""}`,
    status: ctx.dryRun ? "dry_run" : sent.stale ? "closed" : sent.ok ? "answered" : "failed",
    answered_at: sent.ok && !sent.stale ? ctx.now : null, error: sent.ok || sent.stale ? null : "send failed",
  });
  if (!sent.ok && !sent.stale) {
    await save("handed_off", null, "reply could not be sent");
    return { outcome: "handoff", reason: "booking reply could not be sent", summary: `Client is booking a service: ${userText.slice(0, 300)}`, replyText: null };
  }
  return { outcome: "done" };
}

export { getActiveBookingSession };
