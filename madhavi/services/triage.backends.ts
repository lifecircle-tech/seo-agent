// HTTP client for the triage callbacks in the two LifeCircle backends.
//   server        TRIAGE_SERVER_URL  (e.g. http://127.0.0.1:3000)  /internal/api/wa-triage/*
//   hp-backend    TRIAGE_HP_URL      (e.g. http://127.0.0.1:4000)  /internal/chat-triage/*
// Both use the bearer MADHAVI_TRIAGE_TOKEN. Calls never throw: { ok, status, data }.
import { logger } from "../utils/logger";
import type { TriageChannel, ChatState, TicketResult, LeadOwner, CaseTicket } from "./triage.rules";

const TIMEOUT_MS = 15000;

export interface CallResult<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
}

async function call<T = any>(base: string | undefined, path: string, method: "GET" | "POST", body?: unknown, timeoutMs = TIMEOUT_MS): Promise<CallResult<T>> {
  const token = process.env.MADHAVI_TRIAGE_TOKEN;
  if (!base || !token) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data: any = null;
    try { data = await res.json(); } catch { data = null; }
    return { ok: res.ok, status: res.status, data };
  } catch (err: any) {
    logger.error(`[triage backends] ${method} ${path} failed: ${err?.name || "error"}`);
    return { ok: false, status: 0, data: null };
  }
}

const server = (path: string, method: "GET" | "POST", body?: unknown) => call(process.env.TRIAGE_SERVER_URL, path, method, body);
export const hp = (path: string, method: "GET" | "POST", body?: unknown, timeoutMs?: number) => call(process.env.TRIAGE_HP_URL, path, method, body, timeoutMs);

// ── App chat for the registration agent (step 9) ─────────────────────────────────
/** The thread's last messages, oldest first, with { attachment: {id, kind, mime} } on photos / PDFs. */
export async function appChatMessages(ref: string): Promise<{ open: boolean; messages: any[] } | null> {
  const r = await hp(`/internal/chat-triage/threads/${ref}/context`, "GET");
  if (!r.ok) return null;
  return { open: String(r.data?.thread?.status ?? "open") === "open", messages: r.data?.messages || [] };
}

/** A photo / PDF sent in app chat, for check_document. Throws when it cannot be read (the tool reports it). */
export async function appChatAttachment(id: number): Promise<{ data: Buffer; mime_type: string | null }> {
  const r = await hp(`/internal/chat-triage/attachments/${Number(id)}`, "GET");
  if (!r.ok || !r.data?.data_base64) throw Object.assign(new Error("attachment not readable"), { status: r.status });
  return { data: Buffer.from(String(r.data.data_base64), "base64"), mime_type: r.data.mime ?? null };
}

export interface IdentityMatch {
  kind: "client" | "patient" | "caregiver" | "staff";
  name: string | null;
  ref: { user_id?: number | null; hp_unique_id?: number | null; patient_id?: number };
  also: string[];
}

export async function identifyPhone(phone: string): Promise<IdentityMatch | null | undefined> {
  const r = await hp("/internal/chat-triage/identify", "POST", { phone });
  if (!r.ok) return undefined; // lookup failed: unknown, not "no match"
  return r.data?.match ?? null;
}

export async function getGroup(chatId: string) {
  const r = await hp(`/internal/chat-triage/groups/${encodeURIComponent(chatId)}`, "GET");
  return r.ok ? (r.data?.group ?? null) : undefined;
}

/** The client's WhatsApp groups linked to a booking (at most 3, newest first). */
export async function getClientGroups(userId: number): Promise<{ chat_id: string; chat_name: string | null }[]> {
  const r = await hp(`/internal/chat-triage/groups/by-client/${userId}`, "GET");
  return r.ok ? (r.data?.groups ?? []) : [];
}

/** Post a note into a client WhatsApp group (TimelinesAI, through hp-backend). */
export async function postToGroup(chatId: string, text: string): Promise<boolean> {
  const r = await hp(`/internal/chat-triage/groups/${encodeURIComponent(chatId)}/reply`, "POST", { text });
  return r.ok;
}

/**
 * For the deadline chaser: is the chat still open, and its recent messages with who sent them.
 * undefined when the backend could not be reached (try again next hour).
 */
export async function getChatState(channel: TriageChannel, ref: string): Promise<ChatState | undefined> {
  if (channel === "wa_business") {
    const r = await server(`/internal/api/wa-triage/conversations/${ref}/context`, "GET");
    if (r.status === 404) return { open: false, messages: [] };
    if (!r.ok) return undefined;
    const conv = r.data?.data?.conversation || {};
    return {
      open: !conv.resolved_at && String(conv.status ?? "open") === "open",
      messages: (r.data?.data?.messages || []).map((m: any) => ({
        id: Number(m.id), direction: m.direction === "in" ? "in" : "out", sender: m.sent_by_name ?? null, text: m.body ?? "",
      })),
    };
  }
  if (channel === "app_chat") {
    const r = await hp(`/internal/chat-triage/threads/${ref}/context`, "GET");
    if (r.status === 404) return { open: false, messages: [] };
    if (!r.ok) return undefined;
    return {
      open: String(r.data?.thread?.status ?? "open") === "open",
      messages: (r.data?.messages || []).map((m: any) => ({
        id: Number(m.id), direction: m.direction === "inbound" ? "in" : "out", sender: m.sender_name ?? null, text: m.body ?? "",
      })),
    };
  }
  return undefined;
}

export interface ConversationContext {
  /** Recent messages, oldest first. */
  messages: { direction: string; text: string }[];
  /** WhatsApp only: the PCA advisor whose follow-up this chat answers, or null. */
  leadOwner: LeadOwner | null;
}

/** Recent messages of the conversation, and for WhatsApp the PCA advisor behind it. */
export async function getConversation(channel: TriageChannel, ref: string): Promise<ConversationContext> {
  if (channel === "wa_business") {
    const r = await server(`/internal/api/wa-triage/conversations/${ref}/context`, "GET");
    const msgs = r.data?.data?.messages || [];
    const o = r.data?.data?.lead_owner;
    return {
      messages: msgs.map((m: any) => ({ direction: m.direction, text: m.body ?? (m.template_name ? `[template ${m.template_name}]` : `[${m.type}]`) })),
      leadOwner: o && Number(o.det_id) > 0
        ? { det_id: Number(o.det_id), name: o.name ?? null, booking_id: o.booking_id ? Number(o.booking_id) : null, has_thread: !!o.has_thread }
        : null,
    };
  }
  if (channel === "app_chat") {
    const r = await hp(`/internal/chat-triage/threads/${ref}/context`, "GET");
    const msgs = r.data?.messages || [];
    return { messages: msgs.map((m: any) => ({ direction: m.direction === "inbound" ? "in" : "out", text: m.body ?? "" })), leadOwner: null };
  }
  return { messages: [], leadOwner: null };
}

/** Recent messages of the conversation, oldest first: [{direction:'in'|'out', text}] */
export async function getContext(channel: TriageChannel, ref: string): Promise<{ direction: string; text: string }[]> {
  return (await getConversation(channel, ref)).messages;
}

/** What staff typed to this WhatsApp number in the last 14 days. Empty when the server cannot be asked. */
export async function getStaffReplies(wa_id: string): Promise<{ timestamp: string | null; by: string | null; text: string }[]> {
  if (!/^\d{11,15}$/.test(wa_id)) return [];
  const r = await server("/internal/api/wa-triage/staff-messages", "POST", { wa_id });
  return r.ok && Array.isArray(r.data?.data?.messages) ? r.data.data.messages : [];
}

/**
 * A PCA lead's hand-off → a reply in the lead's Slack booking thread (server lead-note, posted by the
 * leads bot). false when it could not go (no thread, Slack refused, server down): post it elsewhere.
 */
export async function postLeadNote(ref: string, text: string): Promise<boolean> {
  const r = await server(`/internal/api/wa-triage/conversations/${ref}/lead-note`, "POST", { text: text.slice(0, 3000) });
  if (!r.ok) logger.error(`[triage backends] lead note for #${ref} not posted: ${r.status} ${r.data?.code || ""}`);
  return r.ok;
}

export interface LeadReply { handled: boolean; text?: string; person?: string; summary?: string }
/**
 * Is this the answer to one of our messages to a care-advisor lead (hp-backend app/lead-outreach)? handled = send `text`
 * and stop; person = a person answers (price, complaint, medical, "call me"). Off or not reachable: the usual way.
 */
export async function leadReply(x: { user_id?: number | null; phone?: string | null; channel: TriageChannel; text: string | null }): Promise<LeadReply> {
  if (x.channel !== "wa_business" || !x.text?.trim() || (!x.user_id && !x.phone)) return { handled: false };
  const r = await hp("/internal/lead-outreach/reply", "POST", x, 45000); // the answer is read by AI
  return r.ok && r.data ? r.data : { handled: false };
}

export interface CmAlertResult { sent: boolean; cm_name: string | null; reason: string | null }

/**
 * Emergency: DM the person's Care Manager on Slack (hp-backend works out who the CM is from its records).
 * Exactly one of clientUserId / hpUniqueId. A failed call counts as not sent, so Madhavi never promises it.
 */
export async function alertCareManager(a: {
  clientUserId?: number | null; hpUniqueId?: number | null; where: string; from: string; message: string; summary?: string | null;
}): Promise<CmAlertResult> {
  const r = await hp("/internal/chat-triage/cm-alert", "POST", {
    client_user_id: a.hpUniqueId ? undefined : a.clientUserId ?? undefined,
    hp_unique_id: a.hpUniqueId ?? undefined,
    where: a.where, from: a.from, message: a.message.slice(0, 600), summary: a.summary ? a.summary.slice(0, 300) : undefined,
  });
  if (!r.ok) return { sent: false, cm_name: null, reason: `hp-backend ${r.status}` };
  return { sent: !!r.data?.sent, cm_name: r.data?.cm_name ?? null, reason: r.data?.reason ?? null };
}

export async function lookupFacts(audience: "client" | "caregiver", topic: string, id: number) {
  const r = await lookupRecords(audience, topic, id);
  return r === undefined ? undefined : r.facts;
}

/**
 * The same, with `needs_person`: a short reason when the records can be told but a person must also look
 * (a late or refused payment, a day not marked, …). undefined = records not reachable.
 */
export async function lookupRecords(
  audience: "client" | "caregiver", topic: string, id: number,
): Promise<{ facts: any; needs_person: string | null } | undefined> {
  const r = audience === "client"
    ? await server("/internal/api/wa-triage/lookup", "POST", { topic, user_id: id })
    : await hp("/internal/chat-triage/lookup", "POST", { topic, hp_unique_id: id });
  if (!r.ok) return undefined;
  const d = audience === "client" ? r.data?.data : r.data;
  return { facts: d?.facts ?? null, needs_person: d?.needs_person ? String(d.needs_person).slice(0, 300) : null };
}

/**
 * A ticket for a caregiver's message that needs work, or the one already open for it (hp-backend app/cg-cases).
 * → { ticket, existing } | { skipped: why } | null when it failed.
 */
export async function openCaregiverTicket(body: {
  channel: string; conversation_ref: string; hp_unique_id: number; topic: string; service_request?: string | null;
  summary: string; message: string; reason?: string | null; details?: unknown; severity?: string;
}): Promise<{ ticket?: CaseTicket; existing?: boolean; skipped?: string } | null> {
  const r = await hp("/internal/chat-triage/tickets/caregiver", "POST", body);
  return r.ok ? r.data : null;
}

/** Join a ticket to its chat: owner and due date. Without conversation_ref, the person's WhatsApp chat is found by hp-backend. */
export async function linkTicketToChat(body: {
  ticket_id: number; channel: string; conversation_ref?: string; topic?: string; message?: string; severity?: string;
}): Promise<CaseTicket | null> {
  const r = await hp("/internal/chat-triage/tickets/link", "POST", body);
  return r.ok ? (r.data?.ticket ?? null) : null;
}

/**
 * Raise the client's support ticket for a hand-off (server /internal/api/wa-triage/support-ticket, which
 * goes through the client app's createTicket: booking gate, duplicate gate, CM push, ops Slack).
 * Both channels use the server: tickets live in lifecirclefamily whatever chat the message came from.
 */
export async function raiseTicket(body: {
  user_id: number; kind: string; summary: string; message: string; channel: "wa_business" | "app_chat";
  conversation_ref: string; severity: string;
}): Promise<{ ticket: TicketResult | null; error: string | null }> {
  const r = await server("/internal/api/wa-triage/support-ticket", "POST", body);
  const t = r.data?.data?.ticket;
  if (r.ok && t?.id) {
    return { ticket: { id: Number(t.id), status: t.status, type_name: t.type_name, booking_id: t.booking_id ?? null, note: t.note ?? null }, error: null };
  }
  return { ticket: null, error: r.status ? `${r.status} ${String(r.data?.message || "refused").slice(0, 120)}` : "server not reachable" };
}

/** Send Madhavi's message. `stale` = the person wrote again or staff answered first. */
// ack=true: an acknowledgement only; the chat stays in the staff "awaiting reply" queues.
// topic: what an ANSWER was about; app chat stores it so the app can offer follow-up questions.
export async function sendReply(
  channel: TriageChannel, ref: string, sourceMsgId: string, text: string,
  opts: { markRead: boolean; ack: boolean; topic?: string | null; card?: Record<string, unknown> | null },
) {
  let r: CallResult;
  if (channel === "wa_business")
    r = await server(`/internal/api/wa-triage/conversations/${ref}/reply`, "POST", { text, wamid: sourceMsgId, mark_read: opts.markRead, ack: opts.ack });
  else if (channel === "app_chat")
    r = await hp(`/internal/chat-triage/threads/${ref}/reply`, "POST", {
      text, message_id: Number(sourceMsgId), ack: opts.ack, ...(opts.topic && !opts.ack ? { topic: opts.topic } : {}),
      // A card under the answer (booking assistant): the app draws it; hp-backend stores it (n_chat_message.card_json).
      ...(opts.card && !opts.ack ? { card: opts.card } : {}),
    });
  else if (channel === "wa_group")
    r = await hp(`/internal/chat-triage/groups/${ref}/reply`, "POST", { text });
  else return { ok: false, stale: false };
  return { ok: r.ok, stale: r.status === 409 };
}

/**
 * In-app chat only: "Madhavi is typing…" while she works on a message (hp-backend caps it at 60 s).
 * WhatsApp has no typing status for business numbers, so other channels do nothing. Never throws.
 */
export async function setTyping(channel: TriageChannel, ref: string, on: boolean): Promise<void> {
  if (channel !== "app_chat") return;
  await hp(`/internal/chat-triage/threads/${ref}/typing`, "POST", { on });
}

/** Quiet close of "thanks / ok". Groups have nothing to close. */
export async function closeConversation(channel: TriageChannel, ref: string, sourceMsgId: string) {
  let r: CallResult;
  if (channel === "wa_business")
    r = await server(`/internal/api/wa-triage/conversations/${ref}/close`, "POST", { wamid: sourceMsgId });
  else if (channel === "app_chat")
    r = await hp(`/internal/chat-triage/threads/${ref}/close`, "POST", { message_id: Number(sourceMsgId) });
  else return { ok: true, stale: false };
  return { ok: r.ok, stale: r.status === 409 };
}

// ── Booking assistant (client app chat): the server's read-only booking facts (triage.booking.js) ──────
// user_id is always the app login's (TriageInbound.sender.user_id), never model output.

export interface BookingCall<T = any> { ok: boolean; status: number; data: T | null; message: string | null }

const bookingData = (r: CallResult): BookingCall => ({
  ok: r.ok, status: r.status, data: r.ok ? (r.data?.data ?? null) : null,
  message: r.ok ? null : [
    String(r.data?.message || (r.status ? `HTTP ${r.status}` : "server not reachable")),
    r.data?.errors && Object.keys(r.data.errors).length ? JSON.stringify(r.data.errors) : null,
  ].filter(Boolean).join(": ").slice(0, 500),
});

export async function bookingCities(): Promise<BookingCall> {
  return bookingData(await server("/internal/api/wa-triage/booking/cities", "GET"));
}

/** categoryId: 1 Nursing, 2 Caregiving (null: both), 3–6 a kind of service request. */
export async function bookingServices(cityId: number, categoryId: number | null): Promise<BookingCall> {
  const q = `city_id=${encodeURIComponent(String(cityId))}${categoryId ? `&category_id=${categoryId}` : ""}`;
  return bookingData(await server(`/internal/api/wa-triage/booking/services?${q}`, "GET"));
}

export async function bookingConditions(): Promise<BookingCall> {
  return bookingData(await server("/internal/api/wa-triage/booking/conditions", "GET"));
}

export async function bookingClient(userId: number): Promise<BookingCall> {
  return bookingData(await server("/internal/api/wa-triage/booking/client", "POST", { user_id: userId }));
}

/** { ok, problems, card, text }: the server checks the draft against the client's own records. */
export async function bookingCheck(userId: number, draft: Record<string, unknown>): Promise<BookingCall> {
  return bookingData(await server("/internal/api/wa-triage/booking/check", "POST", { user_id: userId, draft }));
}

/** An equipment / doctor / therapy / tests request draft (categories 3–6) → the service_draft card, or problems. */
export async function bookingCheckRequest(userId: number, draft: Record<string, unknown>): Promise<BookingCall> {
  return bookingData(await server("/internal/api/wa-triage/booking/check-request", "POST", { user_id: userId, draft }));
}

/** A card under a chat answer (server triage.actions.js): { card } or null when there is nothing to show. */
export async function actionCard(action: string, userId: number, extra: { booking_id?: number | null; kind?: string | null; details?: string | null } = {}): Promise<Record<string, unknown> | null> {
  const r = await server(`/internal/api/wa-triage/actions/${encodeURIComponent(action)}`, "POST", { user_id: userId, ...extra });
  const card = r.ok ? r.data?.data?.card : null;
  return card && typeof card === "object" && typeof card.type === "string" ? card : null;
}
