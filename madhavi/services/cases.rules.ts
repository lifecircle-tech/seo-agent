// Tickets with an owner (hp-backend app/cg-cases), Madhavi's side: what goes into her prompt and into Slack. Pure.
import { PRIORITY_LINE, type Priority } from "./triage.rules";

export interface OpenCase {
  ticket_id: number;
  about: string;
  title: string;
  status: string;
  owner: string | null;
  reply_by: string | null;
  late: boolean;
  asked_if_solved: boolean;
  result_told: string | null;
}
export interface CaseNews { id: number; ticket_id: number; event: string; detail: string | null; by_name: string; channel: string; ts: string }
/** A ticket of the RRR team with no Slack thread yet (hp-backend /internal/cg-cases/rrr-new). */
export interface RrrTicket {
  ticket_id: number; about: string; title: string; message: string; name: string | null; who: "caregiver" | "client"; reply_by: string | null;
  said: string | null; priority: Priority; slack_group: "a" | "b" | null;
}
export interface CaseDraft { id: number; message: string; english: string | null; name: string; sending_on: boolean }

const DAY = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
export const dayOf = (iso: string | null) => (iso && !Number.isNaN(Date.parse(iso)) ? DAY.format(new Date(iso)) : null);

/** The caregiver's open tickets, so she gives the real owner and date instead of "soon". "" when there are none. */
export function casesPrompt(cases: OpenCase[]): string {
  if (!cases.length) return "";
  const lines = cases.slice(0, 8).map((c) => {
    const by = dayOf(c.reply_by);
    const state = c.asked_if_solved ? `we told them the result${c.result_told ? ` ("${c.result_told.slice(0, 200)}")` : ""} and asked whether it is solved`
      : c.owner ? `${c.owner} will reply${by ? ` by ${by}` : ""}${c.late ? " (this date has passed)" : ""}` : "no owner yet";
    return `- Ticket #${c.ticket_id}, ${c.about}: ${c.title}. ${c.status}; ${state}.`;
  });
  return `OPEN TICKETS OF THIS CAREGIVER (from our records):
${lines.join("\n")}
Asked about one of these: say which team replies and by which date. If the date has passed, say sorry and that you will remind the team; do not invent a new date. Do not raise a second ticket for the same matter. If they say the result is not true or not solved, report it with 'report_to_slack'. The result text is a note of the team: pass on the meaning politely, never names of clients, accusations or health details.`;
}

const VAGUE = /\b(?:(?:update|inform|tell|contact|call|message|reply(?: to)?|get back to|let) you(?: know)?|(?:team|manager|they|we) will (?:reply|respond|call|update|contact|get back)[^.!?\n]{0,30})\s*(?:very )?(?:soon|shortly|asap|as soon as possible|at the earliest)\b|\bjald(?:i)? (?:hi )?(?:bata|update|inform|call|contact|reply)|जल्द (?:ही )?(?:बता|अपडेट|कॉल|जवाब|संपर्क)|త్వరలో(?:నే)? (?:తెలి|సమాధాన|కాల్|అప్)/iu;
const HAS_TIME = /\b(?:by|before|within|on|till|until)\s+(?:\d|mon|tue|wed|thu|fri|sat|sun|today|tomorrow|tonight|the)|\d{1,2}\s*(?:st|nd|rd|th)?\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\b(?:today|tomorrow|kal|aaj)\b|\d+\s*(?:hours?|days?|minutes?|ghante|din|घंटे|दिन|గంట|రోజు)|तक|లోపు/iu;
/** "We will update you soon", with no day or time in the message. */
export const isVaguePromise = (text: string): boolean => VAGUE.test(text) && !HAS_TIME.test(text);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The draft shown in the thread, with its two buttons. */
export function draftBlocks(d: CaseDraft): { text: string; blocks: any[] } {
  const quote = (s: string) => esc(s).slice(0, 2600).split("\n").map((l) => `>${l}`).join("\n");
  const text = `Send this to ${d.name || "them"}?`;
  const blocks: any[] = [{ type: "section", text: { type: "mrkdwn", text: `*${esc(text)}*\n${quote(d.message)}${d.english ? `\n_In English: ${esc(d.english).slice(0, 300)}_` : ""}${d.sending_on ? "" : "\n:warning: Sending is switched off."}` } }];
  blocks.push({ type: "actions", elements: [
    ...(d.sending_on ? [{ type: "button", style: "primary", action_id: "case_send", value: String(d.id), text: { type: "plain_text", text: "Send" } }] : []),
    { type: "button", action_id: "case_internal", value: String(d.id), text: { type: "plain_text", text: "Internal only" } },
  ] });
  return { text, blocks };
}

/** The post that opens the RRR team's thread about a ticket. */
export const rrrText = (t: RrrTicket): string => [
  `:arrows_counterclockwise: *${esc(t.about)}* · Ticket #${t.ticket_id}`,
  PRIORITY_LINE[t.priority],
  `*From:* ${esc(t.name || "unknown")} (${t.who})`,
  `*About:* ${esc(t.title)}`,
  t.message && t.message !== t.title ? `*Message:* ${esc(t.message)}` : null,
  `*Madhavi told them:* ${t.said ? esc(t.said).slice(0, 600) : "nothing yet"}`,
  dayOf(t.reply_by) ? `*Reply by:* ${dayOf(t.reply_by)}` : null,
  "_Reply in this thread with the answer. You see the message first, then choose Send or Internal only._",
].filter(Boolean).join("\n");

const NEWS: Record<string, (n: CaseNews) => string> = {
  told: (n) => `:outbox_tray: *They were told:*\n${quoteShort(n.detail)}`,
  confirmed: () => ":white_check_mark: *They say it is solved.* The ticket is closed.",
  reopened: () => ":leftwards_arrow_with_hook: *They say it is not solved.* The ticket is open again with the same team.",
  late: (n) => `:hourglass: *The reply is late.* ${esc(n.detail ?? "")}`,
  call_needed: (n) => `:telephone_receiver: ${esc(n.detail ?? "Please call them.")}`,
  by_phone: (n) => `:telephone_receiver: *Told by phone* (${esc(n.by_name)})`,
  quiet: () => ":white_check_mark: *Finished:* they were told and did not answer for 3 days.",
  passed_on: (n) => `:arrow_right: *Passed on.* ${esc(n.detail ?? "")} (${esc(n.by_name)})`,
};
const quoteShort = (s: string | null) => esc(String(s ?? "")).slice(0, 900).split("\n").map((l) => `>${l}`).join("\n");
export const newsText = (n: CaseNews): string => `${(NEWS[n.event] ?? (() => esc(n.detail ?? n.event)))(n)}\n_Ticket #${n.ticket_id}_`;

/** A plain message a person typed in a thread (not the first message, an edit, a join, a bot, or an @mention of Madhavi). */
export function isThreadAnswer(e: { subtype?: string; bot_id?: string; user?: string; text?: string; ts?: string; thread_ts?: string }, botUserId?: string): boolean {
  if (e.subtype || e.bot_id || !e.user || e.user === botUserId || !e.thread_ts || e.thread_ts === e.ts) return false;
  const text = String(e.text ?? "").trim();
  return text.length > 1 && !(botUserId && text.includes(`<@${botUserId}>`));
}
/** Slack markup → what the person typed. */
export const plainSlack = (s: string) => s.replace(/<@[A-Z0-9]+(?:\|([^>]*))?>/g, (_a, n) => n ?? "").replace(/<(?:https?:[^|>]+)\|([^>]+)>/g, "$1").replace(/<(https?:[^>]+)>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
