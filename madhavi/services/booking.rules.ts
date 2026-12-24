// Booking assistant (client app chat): code rules the model cannot override. Pure functions only (no DB,
// no network), unit-tested in booking.rules.test.ts.
//
// Policy (2026-12-22):
//   - only in the client app chat, only for the client the app login says it is (user_id from hp-backend,
//     never from the model), only when BOOKING_AGENT=on;
//   - Madhavi never books: she drafts, the server checks the draft (/booking/check) and returns a card,
//     and the CLIENT taps "Review & book", checks the app's own booking form and sends it with their login;
//   - she never claims a booking is made, confirmed or assigned;
//   - a session lasts while the client keeps talking about the booking (30 min idle, 16 messages), and
//     anything she cannot do (a new senior or address, a price question, a person asked for) goes to the
//     team in Slack (#leads), with the usual "our team will call you" line.
import type { SenderType, TriageChannel } from "./triage.rules";

export const BOOKING_TOPIC = "new_booking";
/** A session ends after this much quiet (checked on the DB clock). */
export const SESSION_IDLE_MINUTES = 30;
/** Client messages in one session; past it, a person takes over. */
export const MAX_SESSION_TURNS = 16;
/** Model calls for one client message (each tool round is one call). */
export const MAX_TOOL_ROUNDS = 6;
/** Plain-text turns kept for the model (user + assistant). */
export const TRANSCRIPT_KEEP = 16;
export const REPLY_MAX = 1200;

export const bookingAgentOn = (v: string | undefined) => String(v || "").trim().toLowerCase() === "on";

/** Only the client app chat, and only for a client the app login identified. */
export function canBook(i: { channel: TriageChannel; senderType: SenderType; clientUserId: number | null; on: boolean }): boolean {
  return i.on && i.channel === "app_chat" && i.senderType === "client" && Number(i.clientUserId) > 0;
}

export interface Turn { role: "user" | "assistant"; text: string }

/**
 * What the client said since Madhavi last spoke: a burst of messages runs once (debounced), on the latest,
 * so the earlier ones come from the conversation. Falls back to the latest text alone.
 */
export function pendingUserText(context: { direction: string; text: string }[], latest: string): string {
  const tail: string[] = [];
  for (let i = context.length - 1; i >= 0; i--) {
    const m = context[i];
    if (m.direction !== "in") break;
    tail.unshift(String(m.text || "").trim());
  }
  const parts = tail.filter(Boolean);
  const last = String(latest || "").trim();
  if (!parts.length || parts[parts.length - 1] !== last) parts.push(last);
  return parts.filter(Boolean).join("\n").slice(0, 3000);
}

/**
 * The model's messages: the session's earlier turns as plain text (no tool calls, no thinking), then the
 * client's new message. Starts with the client and alternates (same-role turns are merged).
 */
export function transcriptMessages(turns: Turn[], latest: string): { role: "user" | "assistant"; content: string }[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const t of [...turns.slice(-TRANSCRIPT_KEEP), { role: "user" as const, text: latest }]) {
    const text = String(t.text || "").trim();
    if (!text) continue;
    if (!out.length && t.role !== "user") continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === t.role) prev.content = `${prev.content}\n${text}`;
    else out.push({ role: t.role, content: text });
  }
  return out;
}

export function appendTurns(turns: Turn[], user: string, assistant: string | null): Turn[] {
  const next: Turn[] = [...turns, { role: "user", text: user }];
  if (assistant) next.push({ role: "assistant", text: assistant });
  return next.slice(-TRANSCRIPT_KEEP * 2);
}

/** Says a booking is made / confirmed / assigned: never true when Madhavi speaks (the client sends it). */
const CLAIMS_BOOKED = /\b(i(?:'| ha)ve booked|i booked|(?:booking|request|service) (?:is |has been )?(?:confirmed|booked|placed|done|created|submitted)|caregiver (?:is |has been )?(?:assigned|confirmed))\b/i;
const LINK = /https?:\/\/|www\./i;

/** The model's reply, if it is safe to send as Madhavi; null → the caller uses a fixed line. */
export function safeBookingReply(text: string | null | undefined): string | null {
  const t = String(text || "").replace(/\n{3,}/g, "\n\n").trim();
  if (!t || t.length > REPLY_MAX) return null;
  if (CLAIMS_BOOKED.test(t) || LINK.test(t)) return null;
  return t;
}

/** The chat message for a card: Madhavi's words, then the card's details for Slack, push and apps without cards. */
export function cardMessageText(intro: string, cardText: string, button = "Review & book"): string {
  return [intro.trim(), cardText.trim(), `Tap “${button}” to check the details and send the request.`]
    .filter(Boolean).join("\n\n");
}

/** The button under each draft card, as the app labels it. */
export function draftButton(card: Record<string, unknown> | null | undefined): string {
  return card && card.type === "service_draft" ? "Review & send" : "Review & book";
}

/** Fixed lines (the model could not word it safely, or there is nothing it may say). */
export function fixedLine(kind: "handoff" | "not_ready" | "card", firstName: string | null): string {
  const hi = firstName ? `Hi ${firstName}, ` : "";
  if (kind === "handoff") return `${hi}our team will call you to help with this booking.`;
  if (kind === "not_ready") return `${hi}no problem. Whenever you are ready, just tell me what care you need and I will help you book it.`;
  return `${hi}here are the booking details.`;
}

export const HANDOFF_REASONS = [
  "client_asked_for_person",
  "new_senior_or_address",
  "price_or_discount",
  "not_available",
  "complex_need",
  "other",
] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export const STOP_REASONS = ["other_topic", "client_not_ready"] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/** A tool's result for the model: JSON, capped so one big list cannot flood the context. */
export function toolResultText(value: unknown, max = 8000): string {
  let s: string;
  try { s = JSON.stringify(value ?? null); } catch { s = "null"; }
  return s.length <= max ? s : `${s.slice(0, max)}…(cut)`;
}

/** A draft from propose_booking's input, as the server's /booking/check takes it. Pure. */
export function draftFromInput(i: any): Record<string, unknown> {
  const int = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
  return {
    service_city_id: int(i?.service_city_id),
    city_id: int(i?.city_id),
    patient_id: int(i?.patient_id),
    address_id: int(i?.address_id),
    start_date: str(i?.start_date),
    end_date: str(i?.end_date) || null,
    health_condition_ids: Array.isArray(i?.health_condition_ids) ? [...new Set(i.health_condition_ids.map(int).filter(Boolean))].slice(0, 60) : [],
    other_conditions: str(i?.other_conditions).slice(0, 2000),
    care_requirements: str(i?.care_requirements).slice(0, 2000),
    coupon: str(i?.coupon).slice(0, 50) || null,
  };
}

/** The model's propose_service_request input as the server's request draft (ids checked there). Pure. */
export function requestDraftFromInput(i: any): Record<string, unknown> {
  const int = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
  return {
    service_city_id: int(i?.service_city_id),
    city_id: int(i?.city_id),
    patient_id: int(i?.patient_id),
    address_id: int(i?.address_id),
    start_date: str(i?.start_date),
    end_date: str(i?.end_date) || null,
    what: str(i?.what).slice(0, 600),
    remarks: str(i?.remarks).slice(0, 2000),
  };
}

/** Which drafts this chat may make: a Nursing / Caregiving booking, a service request, or both. */
export interface AgentAllow { booking: boolean; requests: boolean }
