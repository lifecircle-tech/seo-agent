// The ticket part of the daily report: one line per person. Pure; the rows come from hp-backend app/cg-cases/report.js.
import { dayOf } from "./cases.rules";

export interface ReportTicket { ticket_id: number; about: string; owner: string; days: number; reply_by: string | null; late: boolean; next: string }
export interface ReportPerson { user_id: number; hp_unique_id: number | null; name: string; tickets: ReportTicket[] }
export interface CaseReport {
  enabled: boolean;
  people?: ReportPerson[];
  totals?: { opened: number; told: number; finished: number; reopened: number; open: number; overdue: number; not_delivered: number };
}
export interface AttentionRun { hp_unique_id: number | null; caregiver_name: string | null; topic: string | null; severity: string | null; summary: string | null; escalated: boolean }

const MAX_LINES = 25;
const wait = (n: number) => (n === 0 ? "today" : n === 1 ? "1 day" : `${n} days`);
const label = (key: string) => key.replace(/_/g, " ");

export function caseLines(r: CaseReport | null): string[] {
  if (!r?.enabled || !r.totals) return [];
  const t = r.totals;
  const people = r.people ?? [];
  const lines = [
    `*Tickets today:* ${t.opened} opened, ${t.told} told, ${t.finished} finished${t.reopened ? `, ${t.reopened} opened again` : ""}`,
    `*Open now:* ${t.open}, *late:* ${t.overdue}, *not told yet, please call:* ${t.not_delivered}`,
  ];
  if (people.length) lines.push("", "*Waiting, one line per person*");
  for (const p of people.slice(0, MAX_LINES)) {
    const what = p.tickets.map((x) => {
      const by = dayOf(x.reply_by);
      return `${x.about} #${x.ticket_id}, ${x.owner}, waiting ${wait(x.days)}${by ? `, promised ${by}` : ""}${x.late ? " :red_circle: late" : ""}, next: ${x.next}`;
    });
    lines.push(`• *${p.name}*: ${what.join("; ")}`);
  }
  if (people.length > MAX_LINES) lines.push(`• and ${people.length - MAX_LINES} more in My TODO`);
  return lines;
}

const RANK: Record<string, number> = { critical: 0, high: 1 };
/** Critical and high conversations, one line per person. Those with an open ticket are already listed above. */
export function attentionLines(runs: AttentionRun[], r: CaseReport | null): string[] {
  const listed = new Set((r?.enabled ? r.people ?? [] : []).slice(0, MAX_LINES).map((p) => p.hp_unique_id).filter(Boolean));
  const by = new Map<string, AttentionRun[]>();
  for (const run of runs) {
    if (run.hp_unique_id && listed.has(Number(run.hp_unique_id)) && run.severity !== "critical") continue;
    const key = String(run.hp_unique_id ?? run.caregiver_name ?? "unknown");
    by.set(key, [...(by.get(key) ?? []), run]);
  }
  return [...by.values()].map((all) => {
    // The worst one says how bad it is, the last one says where it stands
    const worst = [...all].sort((a, b) => (RANK[a.severity ?? ""] ?? 9) - (RANK[b.severity ?? ""] ?? 9))[0]!;
    const topics = [...new Set(all.map((x) => label(x.topic ?? "unclassified")))].join(", ");
    return `• [${worst.severity}] ${worst.caregiver_name ?? worst.hp_unique_id ?? "unknown"} (${topics})${all.some((x) => x.escalated) ? " - escalated" : ""}${all.length > 1 ? `, ${all.length} conversations` : ""}: ${worst.summary ?? ""}`;
  });
}
