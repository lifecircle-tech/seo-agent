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
export function fixedLine(kind: "handoff" | "not_ready" | "card" | `pick_${PickWhat}`, firstName: string | null): string {
  const hi = firstName ? `Hi ${firstName}, ` : "";
  if (kind === "handoff") return `${hi}our team will call you to help with this booking.`;
  if (kind === "not_ready") return `${hi}no problem. Whenever you are ready, just tell me what care you need and I will help you book it.`;
  if (kind === "pick_senior") return `${hi}who is the care for?`;
  if (kind === "pick_address") return `${hi}where is the care needed?`;
  if (kind === "pick_care_type") return `${hi}which type of care is needed: nursing or caregiving?`;
  if (kind === "pick_service") return `${hi}which care would you like?`;
  if (kind === "pick_start_date") return `${hi}from which day do you need the care?`;
  if (kind === "pick_end_date") return `${hi}till when do you need it?`;
  return `${hi}here are the booking details.`;
}

// ── Picker cards ────────────────────────────────────────────────────────────
// Instead of asking the client to type, Madhavi shows cards to tap, one kind per message:
//   senior / address: the app login's own records (my_seniors_and_addresses), with Add, which opens the
//     app's own senior / address form in the chat (the app then sends "I added a new senior: <name>");
//   care_type: Nursing or Caregiving first, with what each is and its lowest rate in the city, so the
//     service list after it holds one kind only (6 nursing or 12 caregiving services, not all 18);
//   service: the rate card of one city (list_services), grouped by service name, with the rate;
//   start_date / end_date: the days the server's /booking/check accepts; the app draws the days and a
//     calendar, and for the end "Not sure yet", 1 month, 3 months.
// A tap is sent as the client's message ("For Leela", "At Home · Banjara Hills", "Nursing", "Nursing ·
// Night shift · Female", "Start on Tue, 29 Dec 2026", "Till Mon, 28 Jan 2027", "Not sure of the end date yet").

export const PICK_WHATS = ["senior", "address", "care_type", "service", "start_date", "end_date"] as const;
export type PickWhat = (typeof PICK_WHATS)[number];
/** At most this many options on one card (the add button is always there). */
export const PICK_MAX = 12;
/** A city's whole Nursing + Caregiving rate card fits (6 + 12 today). */
export const SERVICE_PICK_MAX = 24;
export interface PickOption { id: number; title: string; subtitle: string; group?: string; detail?: string }

const clean = (v: unknown) => (v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim());

/** The picker card for my_seniors_and_addresses' data, and its plain-text list for apps without cards. Pure. */
export function pickCard(what: PickWhat, facts: any): { card: Record<string, unknown>; text: string } {
  const rows: any[] = Array.isArray(what === "senior" ? facts?.seniors : facts?.addresses)
    ? (what === "senior" ? facts.seniors : facts.addresses) : [];
  const waiting = what === "senior" ? waitingRequests(facts) : new Map<number, WaitingRequest>();
  const options: PickOption[] = [];
  for (const r of rows) {
    const id = Number(r?.id);
    const title = clean(what === "senior" ? r?.name : r?.label).slice(0, 80);
    if (!Number.isInteger(id) || id <= 0 || !title || options.some((o) => o.id === id)) continue;
    const age = Number(r?.age);
    const subtitle = what === "senior"
      ? [age > 0 && age < 130 ? `${age} yrs` : "", clean(r?.gender), clean(r?.relation)].filter(Boolean).join(" · ")
      : [clean(r?.pincode)].filter(Boolean).join("");
    const w = waiting.get(id);
    options.push({ id, title, subtitle: subtitle.slice(0, 80), ...(w ? { detail: waitingDetail(w) } : {}) });
    if (options.length >= PICK_MAX) break;
  }
  const text = options.length
    ? options.map((o, i) => `${i + 1}. ${o.title}${o.subtitle ? ` (${o.subtitle})` : ""}${o.detail ? ` · ${o.detail}` : ""}`).join("\n")
    : what === "senior" ? "No seniors are saved yet." : "No addresses are saved yet.";
  return { card: { type: "pick", v: 1, what, options, add: true }, text };
}

// ── A senior whose booking request is still waiting ──────────────────────────
// The server takes one waiting booking request per senior (/booking/check: "a second one is not accepted").
// So the senior card says which seniors have one, and a tap on such a senior is answered at once, in code:
// which request is waiting and that our team has it, with the seniors shown again, instead of asking every
// other question first and handing off at the end with a line that does not say why.

export interface WaitingRequest { bookingId: number; startDate: string | null }

/** Senior (patient) id → their booking request still waiting for confirmation (main services only). Pure. */
export function waitingRequests(facts: any): Map<number, WaitingRequest> {
  const out = new Map<number, WaitingRequest>();
  for (const o of Array.isArray(facts?.open_requests) ? facts.open_requests : []) {
    const patientId = Number(o?.patient_id);
    const bookingId = Number(o?.booking_id);
    if (o?.main_service !== true || !Number.isInteger(patientId) || patientId <= 0 || !Number.isInteger(bookingId) || bookingId <= 0) continue;
    if (out.has(patientId)) continue;
    const day = clean(o?.start_date).slice(0, 10);
    out.set(patientId, { bookingId, startDate: isDay(day) ? day : null });
  }
  return out;
}

/** The line under the senior's name on the card. Pure. */
export function waitingDetail(w: WaitingRequest): string {
  return `Booking request #${w.bookingId} is waiting for confirmation`;
}

/** "2026-01-02" → "2 Jan 2026". Pure. */
function shortDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** What Madhavi says when the chosen senior already has a booking request waiting. Pure. */
export function waitingLine(name: string, w: WaitingRequest, firstName: string | null): string {
  const hi = firstName ? `Hi ${firstName}, ` : "";
  const from = w.startDate ? `, from ${shortDay(w.startDate)}` : "";
  return `${hi}${name} already has a booking request (#${w.bookingId}${from}) waiting for our team to confirm, `
    + "so I cannot make a second one. Our team has it and will call you about it. "
    + "To book care for someone else, tap them below or add a new senior.";
}

/**
 * The senior the client picked on the senior card Madhavi showed last ("For Leela", tapped or typed), from
 * the card note in her latest turn; null when the message is anything else. Pure.
 */
export function pickedSenior(turns: Turn[], userText: string): { id: number; name: string } | null {
  let last: Turn | undefined;
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === "assistant") { last = turns[i]; break; }
  const m = last ? /\[cards shown to pick a senior: (\[[\s\S]*\])\]\s*$/.exec(last.text) : null;
  if (!m) return null;
  let shown: unknown;
  try { shown = JSON.parse(m[1]); } catch { return null; }
  if (!Array.isArray(shown)) return null;
  const said = clean(userText).toLowerCase().replace(/^for\s+/, "").replace(/[.!]+$/, "").trim();
  if (!said) return null;
  const hits = shown.filter((o: any) => clean(o?.name).toLowerCase() === said && Number(o?.id) > 0);
  return hits.length === 1 ? { id: Number(hits[0].id), name: clean(hits[0].name) } : null;
}

const SHIFTS: Record<string, string> = { "live-in": "Live-in (24 hours)", "live-out-day": "Day shift", "live-out-night": "Night shift" };
/** "Live-Out-Night" → "Night shift". Pure. */
export function careTypeLabel(v: unknown): string {
  return SHIFTS[clean(v).toLowerCase()] ?? clean(v);
}

const UNITS: Record<string, string> = { perday: "per day", perhour: "per hour", pervisit: "per visit", permonth: "per month", persession: "per session" };
/** 1200, "PERDAY" → "₹1,200 per day"; "" when there is no rate. Pure. */
export function rateLabel(rate: unknown, unit: unknown): string {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return "";
  const key = clean(unit).toLowerCase().replace(/[^a-z]/g, "");
  const u = UNITS[key] ?? clean(unit).toLowerCase();
  return `₹${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(n)}${u ? ` ${u}` : ""}`;
}

export const SERVICE_SHIFTS = ["live_in", "day", "night"] as const;
export const SERVICE_GENDERS = ["female", "male"] as const;
export interface ServiceFilter {
  shift: (typeof SERVICE_SHIFTS)[number] | null;
  gender: (typeof SERVICE_GENDERS)[number] | null;
  /** A service request (equipment, consultation, therapy, diagnostics): no rate, our team shares the price. */
  request: boolean;
}
const SHIFT_KEYS = { live_in: "live-in", day: "live-out-day", night: "live-out-night" } as const;

/**
 * The service picker from list_services' services. The shift / gender the client already gave narrow it;
 * a filter that leaves nothing shows the whole list (the client then chooses). Pure.
 */
export function servicePickCard(services: unknown, f: ServiceFilter): { card: Record<string, unknown>; text: string } {
  const rows: any[] = Array.isArray(services) ? services : [];
  const want = (s: any) =>
    (!f.shift || clean(s?.care_type).toLowerCase() === SHIFT_KEYS[f.shift]) &&
    (!f.gender || clean(s?.caregiver_gender).toLowerCase() === f.gender);
  const narrowed = rows.filter(want);
  const options: PickOption[] = [];
  for (const s of narrowed.length ? narrowed : rows) {
    const id = Number(s?.service_city_id);
    const name = clean(s?.name).slice(0, 60);
    if (!Number.isInteger(id) || id <= 0 || !name || options.some((o) => o.id === id)) continue;
    const kind = [careTypeLabel(s?.care_type), clean(s?.caregiver_gender)].filter(Boolean).join(" · ");
    options.push({
      id,
      group: kind ? name : "",
      title: kind || name,
      subtitle: f.request ? clean(s?.description).slice(0, 80) : rateLabel(s?.rate, s?.unit),
    });
    if (options.length >= SERVICE_PICK_MAX) break;
  }
  const text = options.length
    ? options.map((o, i) => `${i + 1}. ${[o.group, o.title].filter(Boolean).join(" · ")}${o.subtitle && !f.request ? ` — ${o.subtitle}` : ""}`).join("\n")
    : "No services are on the rate card here.";
  return { card: { type: "pick", v: 1, what: "service", options, add: false }, text };
}

/**
 * The two kinds of care a booking can be: id = the rate card's category id. `detail` is the app's own
 * home-screen line for each (the app shows its translation).
 */
export const CARE_KINDS = [
  { id: 1, key: "nursing", title: "Nursing", detail: "Injections, dressings and catheter care by trained nurses." },
  { id: 2, key: "caregiving", title: "Caregiving", detail: "Live-in or 10-hour help with bathing, meals and walking." },
] as const;
export type CareKind = (typeof CARE_KINDS)[number]["key"];

/** The lowest rate of these services, "₹2,700 per day"; "" when they are not all priced in one unit. Pure. */
function lowestRate(rows: any[]): string {
  const priced = rows.filter((s) => rateLabel(s?.rate, s?.unit));
  const units = new Set(priced.map((s) => clean(s?.unit).toLowerCase()));
  if (!priced.length || units.size !== 1) return "";
  const low = priced.reduce((a, b) => (Number(b.rate) < Number(a.rate) ? b : a));
  return rateLabel(low.rate, low.unit);
}

/**
 * What to show before a booking's service list, from list_services' services of one city (both kinds):
 *   pick — Nursing and Caregiving are both sold here: the care type card, so the client chooses one first;
 *   one  — only one kind is sold here: go straight to its services;
 *   none — nothing on the rate card. Pure.
 */
export function careTypeStep(services: unknown):
  | { step: "pick"; card: Record<string, unknown>; text: string; kinds: CareKind[] }
  | { step: "one"; kind: CareKind }
  | { step: "none" } {
  const rows: any[] = Array.isArray(services) ? services : [];
  const options: PickOption[] = [];
  const kinds: CareKind[] = [];
  for (const k of CARE_KINDS) {
    const mine = rows.filter((s) => Number(s?.category_id) === k.id && Number.isInteger(Number(s?.service_city_id)) && Number(s?.service_city_id) > 0 && clean(s?.name));
    if (!mine.length) continue;
    const low = lowestRate(mine);
    options.push({ id: k.id, title: k.title, subtitle: low ? `From ${low}` : "", detail: k.detail });
    kinds.push(k.key);
  }
  if (!kinds.length) return { step: "none" };
  if (kinds.length === 1) return { step: "one", kind: kinds[0] };
  const text = options.map((o, i) => `${i + 1}. ${o.title}${o.subtitle ? ` — ${o.subtitle.replace(/^From/, "from")}` : ""}`).join("\n");
  return { step: "pick", card: { type: "pick", v: 1, what: "care_type", options, add: false }, text, kinds };
}

/** The days a booking may start in (from tomorrow) and end by; a service request's window (from today). */
export const BOOKING_START_DAYS = 30;
export const BOOKING_END_DAYS = 91;
export const REQUEST_DAYS = 120;

/** IST calendar day, `plusDays` from now: "2026-12-29". Pure. */
export function istDay(now: Date, plusDays = 0): string {
  return new Date(now.getTime() + 5.5 * 3600_000 + plusDays * 86_400_000).toISOString().slice(0, 10);
}
const isDay = (s: unknown): s is string =>
  typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pretty = (s: string) => { const d = new Date(`${s}T00:00:00Z`); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };

/**
 * The start / end date picker: the days the server's check accepts (booking: start tomorrow … +30 days,
 * end by +91 days; request: today … +120 days). The end needs the chosen start. Pure.
 */
export function datePickCard(
  what: "start_date" | "end_date",
  i: { forRequest: boolean; startDate?: string | null; now: Date },
): { card: Record<string, unknown>; text: string } | { error: string } {
  if (what === "start_date") {
    const min = istDay(i.now, i.forRequest ? 0 : 1);
    const max = istDay(i.now, i.forRequest ? REQUEST_DAYS : BOOKING_START_DAYS);
    return { card: { type: "pick", v: 1, what, min, max, options: [], add: false }, text: `Any day from ${pretty(min)} to ${pretty(max)}.` };
  }
  if (!isDay(i.startDate)) return { error: "start_date (YYYY-MM-DD, the start the client chose) is needed for the end date picker" };
  const max = istDay(i.now, i.forRequest ? REQUEST_DAYS : BOOKING_END_DAYS);
  if (i.startDate > max) return { error: `the start date is after the last possible end date (${max})` };
  return {
    card: { type: "pick", v: 1, what, min: i.startDate, max, open: true, options: [], add: false },
    text: `Any day from ${pretty(i.startDate)} to ${pretty(max)}, or not sure yet.`,
  };
}

/** The chat message for a picker: Madhavi's words, the list (Slack, push, apps without cards), how to choose. */
export function pickMessageText(intro: string, listText: string, what: PickWhat): string {
  const how = ({
    senior: "Tap the senior below, or “Add a senior” for someone new.",
    address: "Tap the address below, or “Add an address” for a new one.",
    care_type: "Tap Nursing or Caregiving below.",
    service: "Tap the service below.",
    start_date: "Tap a day below, or the calendar for a later day.",
    end_date: "Tap “Not sure yet”, a length of time, or the calendar.",
  } as Record<PickWhat, string>)[what];
  return [intro.trim(), listText.trim(), how].filter(Boolean).join("\n\n");
}

/** A picker card (not a draft): it is not the session's card and does not count as one shown. */
export const isPickCard = (card: Record<string, unknown> | null | undefined): boolean => !!card && card.type === "pick";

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
