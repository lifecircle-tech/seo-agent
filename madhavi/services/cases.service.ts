// Tickets with an owner: Madhavi ↔ hp-backend /internal/cg-cases (TRIAGE_HP_URL, bearer MADHAVI_TRIAGE_TOKEN).
// hp-backend decides, writes and sends; she only asks it first, shows drafts in Slack and posts what happened.
// Everything fails soft: with hp-backend off or not configured she works as before.
import { logger } from "../utils/logger";
import { hp } from "./triage.backends";
import { postSlackThreadReply, postToSlackChannel } from "../../MCPs/services/slack.service";
import { rrrChannelId, rrrChannelsSet } from "../config/slack-channels";
import type { CaseReport } from "./daily-report.rules";
import { newsText, rrrText, type CaseDraft, type CaseNews, type OpenCase, type RrrTicket } from "./cases.rules";

/** Is this message the answer to our update (YES / NO)? true = handled, nobody else answers it. */
export async function caseReply(x: { hp_unique_id?: number | null; user_id?: number | null; channel: "wa_business" | "app_chat"; text: string | null }): Promise<boolean> {
  if (!x.text?.trim() || (!x.hp_unique_id && !x.user_id)) return false;
  const r = await hp("/internal/cg-cases/reply", "POST", x);
  return r.ok && r.data?.handled === true;
}

export async function openCases(hp_unique_id: number): Promise<OpenCase[]> {
  const r = await hp(`/internal/cg-cases/open?hp_unique_id=${hp_unique_id}`, "GET");
  return r.ok && Array.isArray(r.data?.tickets) ? r.data.tickets : [];
}

export async function linkCaseThread(ticket_id: number, channel: string | undefined, ts: string | undefined): Promise<void> {
  if (channel && ts) await hp("/internal/cg-cases/slack-thread", "POST", { ticket_id, channel, ts });
}

export async function slackAnswer(x: { channel: string; ts: string; text: string; by: string }): Promise<{ ticket_id: number | null; draft?: CaseDraft | null; problem?: string; blocked?: boolean } | null> {
  const r = await hp("/internal/cg-cases/slack-answer", "POST", x, 45000); // the message is written by AI
  return r.ok ? r.data : null;
}

/** What she told the person about this ticket, for its owner. high: they are still waiting. */
export async function caseSaid(ticket_id: number, text: string | null, high = false): Promise<void> {
  await hp("/internal/cg-cases/said", "POST", { ticket_id, text: text ?? "", high });
}

/**
 * An @mention in a thread she opened, when the thread belongs to a ticket: sent at once (an @mention is the order to
 * send), so the ticket knows it and they are asked whether it is solved.
 * → the line for the thread, or null: no ticket, or sending is off. Then she passes it on herself, as before.
 */
export async function answerTicketNow(x: { channel: string; ts: string; text: string; by: string }): Promise<string | null> {
  const a = await slackAnswer(x);
  if (!a?.ticket_id) return null;
  if (!a.draft) return a.blocked ? `${a.problem ?? "This cannot be sent."} Nothing was sent.` : null;
  if (!a.draft.sending_on) return null;
  const r = await hp(`/internal/cg-cases/drafts/${a.draft.id}/send`, "POST", { by: x.by }, 45000);
  // Any answer but "switched off" means it may have gone out: never a second message.
  if (!r.ok) return r.status === 409 ? null : "It is not sure that this was sent. Please check the ticket.";
  return r.data?.text ?? "Sent.";
}

/** Replacement tickets nobody posted yet (raised in the app, by her caregiver agent, or passed on): one thread each in the RRR channel. */
export async function postRrrTickets(): Promise<number> {
  if (!rrrChannelsSet()) return 0;
  const r = await hp("/internal/cg-cases/rrr-new", "GET");
  const tickets: RrrTicket[] = r.ok && Array.isArray(r.data?.tickets) ? r.data.tickets : [];
  let posted = 0;
  for (const t of tickets) {
    const out = await postToSlackChannel("triage", rrrText(t), "posted", rrrChannelId(t.slack_group));
    if (out.status !== "ok" || !out.thread_ts) { logger.error(`[cases] RRR post for ticket ${t.ticket_id} failed`); continue; }
    await linkCaseThread(t.ticket_id, out.channel_id, out.thread_ts);
    posted += 1;
  }
  return posted;
}

/** → the line for the thread */
export async function finishDraft(id: number, how: "send" | "internal", by: string): Promise<string> {
  const r = await hp(`/internal/cg-cases/drafts/${id}/${how}`, "POST", { by }, 45000);
  if (!r.ok) return r.data?.error && r.data.error !== "internal_error" ? r.data.error : "This did not work. Please check the ticket.";
  return how === "internal" ? "Kept on the ticket. Nothing was sent." : r.data?.text ?? "Done.";
}

/** What happened on tickets, into their Slack threads. Marked one by one, after the post. */
export async function postCaseNews(): Promise<number> {
  const r = await hp("/internal/cg-cases/slack-news", "GET");
  const news: CaseNews[] = r.ok && Array.isArray(r.data?.news) ? r.data.news : [];
  let posted = 0;
  for (const n of news) {
    const out = await postSlackThreadReply(n.channel, n.ts, newsText(n));
    if (out.status !== "ok") { logger.error(`[cases] slack note for ticket ${n.ticket_id} not posted`); continue; }
    await hp("/internal/cg-cases/slack-news/done", "POST", { ids: [n.id] });
    posted += 1;
  }
  return posted;
}

/** Caregivers she offered a job to, whose booking was cancelled or lost. */
export async function reportJobCancelled(booking_id: number, hp_unique_ids: number[]): Promise<void> {
  if (hp_unique_ids.length) await hp("/internal/cg-cases/job-cancelled", "POST", { booking_id, hp_unique_ids });
}

/** Tickets for the daily report; null when hp-backend is off or not reachable (the report goes out without them). */
export async function caseReport(date: string): Promise<CaseReport | null> {
  const r = await hp(`/internal/cg-cases/report?date=${date}`, "GET");
  return r.ok ? r.data : null;
}
