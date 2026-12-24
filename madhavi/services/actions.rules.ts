// What Madhavi can DO in the client app chat ("actions"), and which card goes under which answer.
// Pure functions only, unit-tested in actions.rules.test.ts.
//
// Switch (env): CHAT_ACTIONS=booking,pay,request,…  (or "all"). Anything not listed is off. BOOKING_AGENT=on
// still switches on "booking" (the first switch, 2026-12-22). Only the client app chat shows cards; the
// apps show a "✨" chip per action Madhavi reports in her capabilities, and only while she is live.
//
// Every action ends in the app's own screen, with the client's own login: Madhavi drafts or points,
// the client confirms. Cancelling, pausing, complaints and money disputes stay with people.
import type { SenderType, TriageChannel } from "./triage.rules";

export const CHAT_ACTIONS = [
  "booking",          // book a caregiver or nurse (booking agent)
  "pay",              // Pay my dues: the open invoices, paid in the app
  "request",          // raise a support request (drafted, sent by the client)
  "extend",           // extend a booking to a month end
  "documents",        // an invoice / receipt PDF
  "attendance",       // the caregiver's attendance this month
  "care_plan",        // the senior's care plan
  "service_request",  // equipment, doctor, therapy, diagnostics (booking agent)
  "callback",         // ask for a call back
  "rate",             // rate a caregiver
] as const;
export type ChatAction = (typeof CHAT_ACTIONS)[number];

/** The actions switched on. Pure. */
export function enabledActions(env: { CHAT_ACTIONS?: string; BOOKING_AGENT?: string }): Set<ChatAction> {
  const raw = String(env.CHAT_ACTIONS || "").toLowerCase().split(/[\s,]+/).filter(Boolean);
  const all = raw.includes("all");
  const on = new Set<ChatAction>(CHAT_ACTIONS.filter((a) => all || raw.includes(a)));
  if (String(env.BOOKING_AGENT || "").trim().toLowerCase() === "on") on.add("booking");
  return on;
}

/** For the capabilities endpoint (hp-backend passes them to the apps as the "✨" chips). */
export function capabilityActions(on: Set<ChatAction>): { action: ChatAction; audience: "client" }[] {
  return CHAT_ACTIONS.filter((a) => on.has(a)).map((action) => ({ action, audience: "client" as const }));
}

/**
 * The topics the booking agent drafts (a session in this chat, booking.service.ts), and the action that
 * must be on for it: a Nursing / Caregiving booking, or an equipment / doctor / therapy / tests request.
 */
export const AGENT_TOPICS: Readonly<Record<string, ChatAction>> = {
  new_booking: "booking",
  extra_service: "service_request",
};

/**
 * Topics that ask Madhavi to DO something only the app can do: answered with a card in the app chat; anywhere
 * else (WhatsApp shows no cards), or with the card's action switched off, a person takes them.
 */
export const CARD_ONLY_TOPICS: ReadonlySet<string> = new Set(["extend_booking", "rate_caregiver", "raise_request"]);

/** Does this AUTO_ANSWER need a person instead (a do-it-in-the-app topic with no card to show)? Pure. */
export function needsPersonWithoutCard(topic: string, cardAction: ChatAction | null): boolean {
  return CARD_ONLY_TOPICS.has(topic) && !cardAction;
}

/** The card under an AUTO_ANSWER of this topic (server triage.actions.js builds it). */
export const ANSWER_CARDS: Readonly<Record<string, ChatAction>> = {
  invoice_balance: "pay",
  payment_status: "pay",
  receipt_request: "documents",
  caregiver_today: "attendance",
  attendance: "attendance",
  care_plan: "care_plan",
  extend_booking: "extend",
  rate_caregiver: "rate",
  raise_request: "request",
  new_enquiry: "callback",
};

/**
 * The action whose card goes under Madhavi's answer, or null. Only the client app chat (WhatsApp cannot
 * show cards), only a client from the app login, only a switched-on action.
 */
export function answerCardAction(i: {
  topic: string; channel: TriageChannel; senderType: SenderType; clientUserId: number | null; on: Set<ChatAction>;
}): ChatAction | null {
  if (i.channel !== "app_chat" || i.senderType !== "client" || !(Number(i.clientUserId) > 0)) return null;
  const action = ANSWER_CARDS[i.topic];
  return action && i.on.has(action) ? action : null;
}

/** What the server needs beyond the user id: receipts first for a receipt question; the client's words for a request. Pure. */
export function cardExtra(action: ChatAction, i: { topic: string; text: string }): { kind?: string; details?: string } {
  if (action === "documents") return { kind: i.topic === "receipt_request" ? "receipt" : "invoice" };
  if (action === "request") return { details: i.text.replace(/\s+/g, " ").trim().slice(0, 500) };
  return {};
}

/** The card's button, as the app labels it: told to the answer writer so it can point to it. */
export const CARD_BUTTONS: Readonly<Record<ChatAction, string>> = {
  booking: "Review & book",
  pay: "Pay now",
  request: "Raise a request",
  extend: "Extend",
  documents: "the invoice or receipt in the card (opens its PDF)",
  attendance: "See attendance",
  care_plan: "Open care plan",
  service_request: "Review & send",
  callback: "Request a call back",
  rate: "Rate",
};

/** A short line in the reply language for a card when no answer could be written (the card still helps). Pure. */
export function cardLine(action: ChatAction, language: string, firstName: string | null): string {
  const lang = String(language || "en").toLowerCase();
  const button = action === "documents" ? "PDF" : CARD_BUTTONS[action];
  if (lang === "hi") return `${firstName ? `${firstName} जी, ` : ""}यह रहा। ऐप में करने के लिए नीचे "${button}" पर टैप करें।`;
  if (lang === "hinglish") return `${firstName ? `Hi ${firstName}, ` : ""}yeh raha. App mein karne ke liye neeche "${button}" par tap kijiye.`;
  if (lang === "te") return `${firstName ? `${firstName} గారు, ` : ""}ఇదిగోండి. యాప్‌లో చేయడానికి కింద "${button}" నొక్కండి.`;
  return `${firstName ? `Hi ${firstName}, ` : ""}here you go. Tap "${button}" below to do it in the app.`;
}
