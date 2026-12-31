// Tickets with an owner: Madhavi ↔ hp-backend /internal/cg-cases (TRIAGE_HP_URL, bearer MADHAVI_TRIAGE_TOKEN).
// hp-backend decides, writes and sends; she only asks it first, shows drafts in Slack and posts what happened.
// Everything fails soft: with hp-backend off or not configured she works as before.
import { logger } from "../utils/logger";
import { hp } from "./triage.backends";
import { postSlackThreadReply } from "../../MCPs/services/slack.service";
import type { CaseReport } from "./daily-report.rules";
import { newsText, type CaseDraft, type CaseNews, type OpenCase } from "./cases.rules";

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

export async function slackAnswer(x: { channel: string; ts: string; text: string; by: string }): Promise<{ ticket_id: number | null; draft?: CaseDraft | null; problem?: string } | null> {
  const r = await hp("/internal/cg-cases/slack-answer", "POST", x, 45000); // the message is written by AI
  return r.ok ? r.data : null;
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
