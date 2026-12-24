/**
 * WhatsApp agent log: what the AI agents said to people, for staff to monitor
 * them. Pure rules only (no DB), so they can be tested: filter parsing, the
 * IST date range, merging the sources into conversations, filtering, the
 * per-agent scorecards (reply rate, reply time, delivery, failures), the daily
 * activity series and the CSV export.
 *
 * Sources (read by lc-agent-log.model.ts):
 * - WhatsApp chats: whatsapp.wa_messages. Every message the agents sent through
 *   the WhatsApp service and every message the person sent back. The agent of
 *   a chat is the agent of its latest run (life_digital_agent_run), else
 *   Sevanthi when the number is a recruitment candidate.
 * - Delivery: lifecirclefamily.n_wa_status_event, Meta's sent / delivered /
 *   read / failed per wamid (the WhatsApp service never receives statuses).
 * - Support triage: life_digital_triage_item. One row per message Madhavi
 *   triaged (WhatsApp Business, WhatsApp groups, app chat) and the reply.
 */

export const TRIAGE_AGENT_KEY = "support_triage";
/** WhatsApp chats where no agent run or job offer names the agent. */
export const UNKNOWN_AGENT_KEY = "unknown";
export const RECRUITMENT_AGENT_KEY = "Search_placement_manager";

/** How staff know each agent. Any other key shows as the agent table's name. */
export const AGENT_LABELS: Record<string, string> = {
  welfare_manager: "Madhavi · caregiver welfare",
  Search_placement_manager: "Sevanthi · caregiver search",
  Caregiver_Registration_Manager: "Madhavi · caregiver registration",
  support_triage: "Madhavi · support triage",
  unknown: "Madhavi · agent not recorded",
};

export type LogChannel = "whatsapp" | "wa_group" | "app_chat";
export type LastBy = "agent" | "person";
export type LogStatusFilter = "failed" | "handed_off";
export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const DEFAULT_RANGE_DAYS = 7;
/** The overview reads every message of the range; longer ranges are cut to this. */
export const MAX_OVERVIEW_DAYS = 92;
export const MAX_LIMIT = 200;
const IST_OFFSET_MS = 330 * 60 * 1000;

export interface LogFilters {
  agent?: string;
  channel?: LogChannel;
  /** IST day, YYYY-MM-DD: the last message is on or after it */
  from: string;
  /** IST day, YYYY-MM-DD: the last message is on or before it */
  to?: string;
  last_by?: LastBy;
  status?: LogStatusFilter;
  /** this severity or worse, in the range */
  severity?: Severity;
  topic?: string;
  q?: string;
  format?: "csv";
  limit: number;
  offset: number;
}

export function isIstDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Today in IST, YYYY-MM-DD. */
export function istToday(now = new Date()): string {
  return istDate(now);
}

/** The IST day of an instant, YYYY-MM-DD. */
export function istDate(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 'YYYY-MM-DD HH:MM' in IST, for the CSV. */
export function istStamp(d: Date | null | undefined): string {
  if (!d) return "";
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

export function shiftIstDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Every IST day from `from` to `to`, inclusive. */
export function istDays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 400; d = shiftIstDate(d, 1)) out.push(d);
  return out;
}

/** The instant an IST day starts. */
export function istDayStart(date: string): Date {
  return new Date(`${date}T00:00:00+05:30`);
}

/** 'YYYY-MM-DD HH:MM:SS' wall-clock IST, as the Madhavi models pass it to CONVERT_TZ. */
export function istWallClock(date: string): string {
  return `${date} 00:00:00`;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function parseRange(query: Record<string, unknown>, now: Date) {
  const from = str(query.from);
  const to = str(query.to);
  if (from !== undefined && !isIstDate(from)) return { error: "from must be YYYY-MM-DD" } as const;
  if (to !== undefined && !isIstDate(to)) return { error: "to must be YYYY-MM-DD" } as const;
  if (from && to && from > to) return { error: "from must be on or before to" } as const;
  return { from: from ?? shiftIstDate(istToday(now), -(DEFAULT_RANGE_DAYS - 1)), to } as const;
}

/**
 * Reads the query string. Unknown values are dropped, not rejected, except a
 * malformed date, which is an error the caller shows.
 */
export function parseLogFilters(
  query: Record<string, unknown>,
  now = new Date(),
): { ok: true; filters: LogFilters } | { ok: false; error: string } {
  const range = parseRange(query, now);
  if ("error" in range) return { ok: false, error: range.error as string };

  const channel = str(query.channel);
  const last_by = str(query.last_by);
  const status = str(query.status);
  const severity = str(query.severity);
  const topic = str(query.topic);
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), MAX_LIMIT);
  const offset = Math.max(Math.floor(Number(query.offset) || 0), 0);

  return {
    ok: true,
    filters: {
      agent: str(query.agent),
      channel: channel === "whatsapp" || channel === "wa_group" || channel === "app_chat" ? channel : undefined,
      from: range.from,
      to: range.to,
      last_by: last_by === "agent" || last_by === "person" ? last_by : undefined,
      status: status === "failed" || status === "handed_off" ? status : undefined,
      severity: (SEVERITIES as readonly string[]).includes(severity ?? "") ? (severity as Severity) : undefined,
      topic: topic && /^[a-z_]{2,50}$/.test(topic) ? topic : undefined,
      q: str(query.q)?.slice(0, 100),
      format: query.format === "csv" ? "csv" : undefined,
      limit,
      offset,
    },
  };
}

/** The overview's range: whole IST days, `to` defaults to today, at most MAX_OVERVIEW_DAYS long. */
export function parseOverviewRange(
  query: Record<string, unknown>,
  now = new Date(),
): { ok: true; from: string; to: string; clamped: boolean } | { ok: false; error: string } {
  const range = parseRange(query, now);
  if ("error" in range) return { ok: false, error: range.error as string };
  const to = range.to ?? istToday(now);
  const earliest = shiftIstDate(to, -(MAX_OVERVIEW_DAYS - 1));
  const clamped = range.from < earliest;
  return { ok: true, from: clamped ? earliest : range.from, to, clamped };
}

/** Escapes % and _ so a search for "50%" is not a wildcard. */
export function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Last 10 digits: how a WhatsApp id (919876543210) and a stored "+91 98765 43210" meet. */
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = String(phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export function triageChannel(raw: string): LogChannel {
  if (raw === "wa_group") return "wa_group";
  if (raw === "app_chat") return "app_chat";
  return "whatsapp"; // wa_business, madhavi_cg
}

/** FIELD(severity, 'low', 'medium', 'high', 'critical') back to the name; 0 / null = none. */
export function severityFromRank(rank: number | string | null | undefined): Severity | null {
  const n = Number(rank);
  return n >= 1 && n <= 4 ? SEVERITIES[n - 1] : null;
}

const severityRank = (s: string | null | undefined) => (s ? SEVERITIES.indexOf(s as Severity) + 1 : 0);

// ---------------------------------------------------------------------------
// Delivery (Meta statuses from n_wa_status_event)
// ---------------------------------------------------------------------------

export type DeliveryStatus = "pending" | "sent" | "delivered" | "read" | "failed";
export interface Delivery {
  status: DeliveryStatus;
  error: string | null;
}

export interface StatusEventRow {
  wamid: string;
  status: string;
  error_code: string | null;
  error_title: string | null;
}

const DELIVERY_RANK: Record<string, number> = { sent: 1, delivered: 2, read: 3 };

/**
 * The furthest status a message reached. Failed wins: WhatsApp reports it
 * after "sent" when the phone could not be reached. No status at all is
 * "pending" (accepted by WhatsApp, nothing reported yet).
 */
export function finalDelivery(events: StatusEventRow[]): Delivery {
  const failed = events.find((e) => e.status === "failed");
  if (failed) {
    const error = [failed.error_code, failed.error_title].filter(Boolean).join(" ");
    return { status: "failed", error: error || "Failed" };
  }
  let best: DeliveryStatus = "pending";
  for (const e of events) {
    if ((DELIVERY_RANK[e.status] ?? 0) > (DELIVERY_RANK[best] ?? 0)) best = e.status as DeliveryStatus;
  }
  return { status: best, error: null };
}

export function deliveryByWamid(rows: StatusEventRow[]): Map<string, Delivery> {
  const grouped = new Map<string, StatusEventRow[]>();
  for (const r of rows) grouped.set(r.wamid, [...(grouped.get(r.wamid) ?? []), r]);
  return new Map([...grouped].map(([wamid, events]) => [wamid, finalDelivery(events)]));
}

/** A message the service itself could not send has no wamid; its own status says so. */
export function deliveryOf(
  m: { wamid: string | null; status: string; error_message?: string | null },
  byWamid: Map<string, Delivery>,
): Delivery {
  if (m.status === "failed") return { status: "failed", error: m.error_message || "Not sent" };
  return (m.wamid && byWamid.get(m.wamid)) || { status: "pending", error: null };
}

// ---------------------------------------------------------------------------
// Rows from the model
// ---------------------------------------------------------------------------

/** One WhatsApp chat, aggregated over the range. */
export interface WaChatRow {
  chat_id: string;
  phone: string | null;
  profile_name: string | null;
  messages: number;
  from_person: number;
  from_agent: number;
  failed: number;
  last_at: Date;
  last_id: number;
  /** "<direction>:<status>" of the newest message */
  last_state: string;
  /** wamid of the newest message the agent sent */
  last_out_wamid: string | null;
  text_hit: number;
}

/** The agent of a WhatsApp chat, from its latest run. */
export interface RunAttribution {
  chat_id: string;
  agent_key: string;
  name: string | null;
  hp_unique_id: number | null;
  escalated: number;
  failed_runs: number;
  /** latest run topic in the range */
  topic: string | null;
  /** worst severity in the range, FIELD() rank */
  severity_rank: number | null;
}

/** A Sevanthi job-offer candidate, for chats with no run yet. */
export interface CandidateAttribution {
  phone_key: string;
  name: string | null;
  hp_unique_id: number | null;
}

/** One triage conversation, aggregated over the range. */
export interface TriageConvRow {
  channel: string;
  conversation_ref: string;
  phone: string | null;
  sender_type: string | null;
  sender_ref: string | null;
  name: string | null;
  messages: number;
  from_agent: number;
  failed: number;
  handed_off: number;
  last_at: Date;
  last_id: number;
  /** "<agent|person>:<triage status>" of the newest item */
  last_state: string;
  topic: string | null;
  severity_rank: number | null;
  text_hit: number;
}

export interface RecruitmentContext {
  booking_id: number;
  status: string;
  lead_status: string | null;
  contacted_at: Date | null;
}

export interface LogConversation {
  /** wa:<chat_id> or triage:<channel>:<conversation_ref> */
  key: string;
  source: "whatsapp" | "triage";
  agent_key: string;
  channel: LogChannel;
  person: { name: string | null; phone: string | null; ref: string | null; type: string | null };
  messages: number;
  from_person: number;
  from_agent: number;
  failed: number;
  handed_off: number;
  last_at: Date;
  last_by: LastBy;
  /** WhatsApp status of the last message (received, accepted, sent, delivered, read, failed), or the triage status */
  last_status: string;
  last_id: number;
  last_out_wamid: string | null;
  topic: string | null;
  severity: Severity | null;
  text_hit: boolean;
  // Filled for the page / export only:
  last_text: string | null;
  /** delivery of the agent's newest message */
  delivery: Delivery | null;
  /** when the person's unanswered messages started (last_by person) */
  waiting_since: Date | null;
  /** Sevanthi: the newest job offer to this caregiver */
  recruitment: RecruitmentContext | null;
}

function splitState(state: string | null | undefined): [string, string] {
  const [a = "", b = ""] = String(state ?? "").split(":");
  return [a, b];
}

const pageFields = { last_text: null, delivery: null, waiting_since: null, recruitment: null };

/** The agent of a chat; null when no agent took part (a person writing to the business number). */
export function chatAgent(
  chat_id: string,
  hasOutbound: boolean,
  runs: Map<string, RunAttribution>,
  candidates: Map<string, CandidateAttribution>,
): string | null {
  const run = runs.get(chat_id);
  if (run) return run.agent_key;
  const pk = phoneKey(chat_id);
  if (pk && candidates.has(pk)) return RECRUITMENT_AGENT_KEY;
  return hasOutbound ? UNKNOWN_AGENT_KEY : null;
}

/**
 * WhatsApp chats become conversations. A chat with no agent in it (no message
 * sent by the service, no agent run, no job offer) is left out: it is a person
 * writing to the business number, which triage reports on its own.
 */
export function waConversations(
  chats: WaChatRow[],
  runs: Map<string, RunAttribution>,
  candidates: Map<string, CandidateAttribution>,
): LogConversation[] {
  const out: LogConversation[] = [];
  for (const c of chats) {
    const agent = chatAgent(c.chat_id, Number(c.from_agent) > 0, runs, candidates);
    if (!agent) continue;
    const run = runs.get(c.chat_id);
    const pk = phoneKey(c.chat_id);
    const cand = pk ? candidates.get(pk) : undefined;

    const [direction, status] = splitState(c.last_state);
    const hp = run?.hp_unique_id ?? cand?.hp_unique_id ?? null;
    out.push({
      key: `wa:${c.chat_id}`,
      source: "whatsapp",
      agent_key: agent,
      channel: "whatsapp",
      person: {
        name: run?.name || cand?.name || c.profile_name || null,
        phone: c.phone ?? `+${c.chat_id}`,
        ref: hp ? String(hp) : null,
        type: "caregiver",
      },
      messages: Number(c.messages),
      from_person: Number(c.from_person),
      from_agent: Number(c.from_agent),
      failed: Number(c.failed) + Number(run?.failed_runs ?? 0),
      handed_off: Number(run?.escalated ?? 0),
      last_at: new Date(c.last_at),
      last_by: direction === "outbound" ? "agent" : "person",
      last_status: status || (direction === "outbound" ? "accepted" : "received"),
      last_id: Number(c.last_id),
      last_out_wamid: c.last_out_wamid || null,
      topic: run?.topic || null,
      severity: severityFromRank(run?.severity_rank),
      text_hit: Number(c.text_hit) > 0,
      ...pageFields,
    });
  }
  return out;
}

export function triageConversations(rows: TriageConvRow[]): LogConversation[] {
  return rows.map((t) => {
    const [by, status] = splitState(t.last_state);
    const messages = Number(t.messages);
    return {
      key: `triage:${t.channel}:${t.conversation_ref}`,
      source: "triage" as const,
      agent_key: TRIAGE_AGENT_KEY,
      channel: triageChannel(t.channel),
      person: { name: t.name, phone: t.phone, ref: t.sender_ref, type: t.sender_type },
      messages,
      from_person: messages,
      from_agent: Number(t.from_agent),
      failed: Number(t.failed),
      handed_off: Number(t.handed_off),
      last_at: new Date(t.last_at),
      last_by: by === "agent" ? ("agent" as const) : ("person" as const),
      last_status: status,
      last_id: Number(t.last_id),
      last_out_wamid: null,
      topic: t.topic || null,
      severity: severityFromRank(t.severity_rank),
      text_hit: Number(t.text_hit) > 0,
      ...pageFields,
    };
  });
}

function matchesSearch(c: LogConversation, q: string): boolean {
  if (c.text_hit) return true;
  const needle = q.toLowerCase();
  if ((c.person.name ?? "").toLowerCase().includes(needle)) return true;
  if (c.person.ref && c.person.ref === q) return true;
  const digits = q.replace(/\D/g, "");
  return digits.length >= 4 && String(c.person.phone ?? "").replace(/\D/g, "").includes(digits);
}

/**
 * Filters that need the whole conversation. The range start was applied in
 * SQL; `to` is applied here because it bounds the LAST message, which SQL
 * only knows after grouping. The agent filter is applied by the caller, after
 * the agent dropdown is counted.
 */
export function applyFilters(all: LogConversation[], f: LogFilters): LogConversation[] {
  const toExclusive = f.to ? istDayStart(shiftIstDate(f.to, 1)).getTime() : Infinity;
  const minSeverity = severityRank(f.severity);
  return all.filter(
    (c) =>
      c.last_at.getTime() < toExclusive &&
      (!f.channel || c.channel === f.channel) &&
      (!f.last_by || c.last_by === f.last_by) &&
      (!f.status || (f.status === "failed" ? c.failed > 0 : c.handed_off > 0)) &&
      (!minSeverity || severityRank(c.severity) >= minSeverity) &&
      (!f.topic || c.topic === f.topic) &&
      (!f.q || matchesSearch(c, f.q)),
  );
}

/** Newest last message first; ties by key so pages do not shuffle. */
export function sortConversations(list: LogConversation[]): LogConversation[] {
  return [...list].sort(
    (a, b) => b.last_at.getTime() - a.last_at.getTime() || a.key.localeCompare(b.key),
  );
}

export interface LogSummary {
  conversations: number;
  messages: number;
  from_agent: number;
  /** last message is from the person: the agent has not answered */
  waiting: number;
  failed: number;
  handed_off: number;
  /** conversations rated high or critical in the range */
  serious: number;
}

export function summarize(list: LogConversation[]): LogSummary {
  const s: LogSummary = { conversations: list.length, messages: 0, from_agent: 0, waiting: 0, failed: 0, handed_off: 0, serious: 0 };
  for (const c of list) {
    s.messages += c.messages;
    s.from_agent += c.from_agent;
    if (c.last_by === "person") s.waiting++;
    if (c.failed > 0) s.failed++;
    if (c.handed_off > 0) s.handed_off++;
    if (severityRank(c.severity) >= 3) s.serious++;
  }
  return s;
}

/** Topics in the list, most common first, for the topic dropdown. */
export function topicOptions(list: LogConversation[]): { topic: string; conversations: number }[] {
  const counts = new Map<string, number>();
  for (const c of list) if (c.topic) counts.set(c.topic, (counts.get(c.topic) ?? 0) + 1);
  return [...counts].map(([topic, conversations]) => ({ topic, conversations })).sort((a, b) => b.conversations - a.conversations);
}

/** The agent dropdown: every agent in the range, with its conversation count. */
export function agentOptions(
  list: LogConversation[],
  names: Map<string, string>,
): { key: string; label: string; conversations: number }[] {
  const counts = new Map<string, number>();
  for (const c of list) counts.set(c.agent_key, (counts.get(c.agent_key) ?? 0) + 1);
  return [...counts.entries()]
    .map(([key, conversations]) => ({ key, label: agentLabel(key, names), conversations }))
    .sort((a, b) => b.conversations - a.conversations || a.label.localeCompare(b.label));
}

export function agentLabel(key: string, names: Map<string, string> = new Map()): string {
  return AGENT_LABELS[key] ?? names.get(key) ?? key.replace(/_/g, " ");
}

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------

/** A cell for a spreadsheet: quoted, and a leading = + - @ neutralised so it is never run as a formula. */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

const CSV_HEADER = [
  "Last message (IST)", "Agent", "Channel", "Person", "Phone", "ID", "Type", "Last message by", "Status",
  "Delivery", "Topic", "Severity", "Messages", "From person", "From agent", "Failed", "Handed to team",
  "Waiting since (IST)", "Booking", "Offer status", "Last message",
];

export function conversationsCsv(list: LogConversation[], names: Map<string, string>): string {
  const rows = list.map((c) => [
    istStamp(c.last_at), agentLabel(c.agent_key, names), c.channel, c.person.name, c.person.phone, c.person.ref,
    c.person.type, c.last_by, c.last_status, c.delivery?.status ?? "", c.topic, c.severity, c.messages,
    c.from_person, c.from_agent, c.failed, c.handed_off, istStamp(c.waiting_since), c.recruitment?.booking_id ?? "",
    c.recruitment?.status ?? "", c.last_text,
  ]);
  return [CSV_HEADER, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------------------
// Overview: one scorecard per agent and a daily series
// ---------------------------------------------------------------------------

export interface WaMessageLite {
  id: number;
  chat_id: string;
  direction: "inbound" | "outbound";
  status: string;
  wamid: string | null;
  template: string | null;
  error_message: string | null;
  at: Date;
}

export interface RunLite {
  agent_key: string;
  status: string;
  escalated: number;
  topic: string | null;
  severity: string | null;
  at: Date;
}

export interface TriageLite {
  channel: string;
  conversation_ref: string;
  status: string;
  topic: string | null;
  severity: string | null;
  reply_sent: number;
  at: Date;
  answered_at: Date | null;
}

export interface AgentScorecard {
  key: string;
  label: string;
  /** newest run / item / job offer ever, in or before the range */
  last_active_at: Date | null;
  conversations: number;
  person_messages: number;
  agent_messages: number;
  /** conversations the agent wrote in, and those where the person wrote back after it */
  reached: number;
  replied: number;
  /** person's messages (a burst counts once) the agent answered in the range, and those still open */
  answered: number;
  unanswered: number;
  median_reply_secs: number | null;
  /** conversations whose last message in the range is the person's */
  waiting: number;
  oldest_wait_at: Date | null;
  delivery: Record<DeliveryStatus, number>;
  failure_reasons: { reason: string; count: number }[];
  templates: { name: string; sent: number; failed: number }[];
  runs: number;
  failed_runs: number;
  escalated: number;
  handed_off: number;
  dry_run: number;
  severities: Record<Severity, number>;
  topics: { topic: string; count: number }[];
}

export interface DailyPoint {
  date: string;
  agent_key: string;
  sent: number;
  received: number;
}

function emptyCard(key: string, names: Map<string, string>): AgentScorecard {
  return {
    key, label: agentLabel(key, names), last_active_at: null, conversations: 0, person_messages: 0, agent_messages: 0,
    reached: 0, replied: 0, answered: 0, unanswered: 0, median_reply_secs: null, waiting: 0, oldest_wait_at: null,
    delivery: { pending: 0, sent: 0, delivered: 0, read: 0, failed: 0 }, failure_reasons: [], templates: [],
    runs: 0, failed_runs: 0, escalated: 0, handed_off: 0, dry_run: 0,
    severities: { low: 0, medium: 0, high: 0, critical: 0 }, topics: [],
  };
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

function topN(counts: Map<string, number>, n: number) {
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, n);
}

const bump = (m: Map<string, number>, k: string, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

/**
 * Everything the overview shows, from the range's raw rows. Reply time is
 * measured from the first message of a person's burst to the agent's next
 * message in the same chat. Agents with no activity in the range are still
 * listed when they were ever active, so a silent agent shows up.
 */
export function buildOverview(input: {
  days: string[];
  messages: WaMessageLite[];
  agentOfChat: (chat_id: string, hasOutbound: boolean) => string | null;
  delivery: Map<string, Delivery>;
  runs: RunLite[];
  triage: TriageLite[];
  lastActive: Map<string, Date>;
  names: Map<string, string>;
}): { agents: AgentScorecard[]; daily: DailyPoint[] } {
  const cards = new Map<string, AgentScorecard>();
  const card = (key: string) => {
    if (!cards.has(key)) cards.set(key, emptyCard(key, input.names));
    return cards.get(key)!;
  };
  const delays = new Map<string, number[]>();
  const failures = new Map<string, Map<string, number>>();
  const templates = new Map<string, Map<string, { sent: number; failed: number }>>();
  const topics = new Map<string, Map<string, number>>();
  const daily = new Map<string, DailyPoint>();
  const day = (date: string, agent_key: string) => {
    const k = `${date}|${agent_key}`;
    if (!daily.has(k)) daily.set(k, { date, agent_key, sent: 0, received: 0 });
    return daily.get(k)!;
  };

  // WhatsApp chats, message by message
  const byChat = new Map<string, WaMessageLite[]>();
  for (const m of input.messages) byChat.set(m.chat_id, [...(byChat.get(m.chat_id) ?? []), m]);
  for (const [chat_id, msgs] of byChat) {
    msgs.sort((a, b) => a.id - b.id);
    const agent = input.agentOfChat(chat_id, msgs.some((m) => m.direction === "outbound"));
    if (!agent) continue;
    const c = card(agent);
    c.conversations++;
    let agentWrote = false;
    let personAfterAgent = false;
    let pending: Date | null = null;
    for (const m of msgs) {
      const d = day(istDate(m.at), agent);
      if (m.direction === "inbound") {
        c.person_messages++;
        d.received++;
        if (agentWrote) personAfterAgent = true;
        if (!pending) pending = m.at;
        continue;
      }
      c.agent_messages++;
      d.sent++;
      agentWrote = true;
      if (pending) {
        c.answered++;
        delays.set(agent, [...(delays.get(agent) ?? []), Math.round((m.at.getTime() - pending.getTime()) / 1000)]);
        pending = null;
      }
      const dl = deliveryOf(m, input.delivery);
      c.delivery[dl.status]++;
      if (dl.status === "failed") {
        if (!failures.has(agent)) failures.set(agent, new Map());
        bump(failures.get(agent)!, dl.error || "Failed");
      }
      if (m.template) {
        if (!templates.has(agent)) templates.set(agent, new Map());
        const t = templates.get(agent)!;
        const entry = t.get(m.template) ?? { sent: 0, failed: 0 };
        entry.sent++;
        if (dl.status === "failed") entry.failed++;
        t.set(m.template, entry);
      }
    }
    if (agentWrote) c.reached++;
    if (personAfterAgent) c.replied++;
    if (pending) {
      c.unanswered++;
      c.waiting++;
      if (!c.oldest_wait_at || pending < c.oldest_wait_at) c.oldest_wait_at = pending;
    }
  }

  // Agent runs: outcome, topic, severity
  for (const r of input.runs) {
    const c = card(r.agent_key);
    c.runs++;
    if (r.status === "failed") c.failed_runs++;
    if (Number(r.escalated)) c.escalated++;
    if (r.severity && r.severity in c.severities) c.severities[r.severity as Severity]++;
    if (r.topic) {
      if (!topics.has(r.agent_key)) topics.set(r.agent_key, new Map());
      bump(topics.get(r.agent_key)!, r.topic);
    }
  }

  // Support triage: one item per person's message
  if (input.triage.length) {
    const c = card(TRIAGE_AGENT_KEY);
    const convs = new Map<string, TriageLite[]>();
    for (const t of input.triage) {
      const k = `${t.channel}:${t.conversation_ref}`;
      convs.set(k, [...(convs.get(k) ?? []), t]);
      c.person_messages++;
      c.runs++; // one triage run per item
      const d = day(istDate(t.at), TRIAGE_AGENT_KEY);
      d.received++;
      if (Number(t.reply_sent)) {
        c.agent_messages++;
        c.answered++;
        d.sent++;
        if (t.answered_at) {
          const secs = Math.max(0, Math.round((t.answered_at.getTime() - t.at.getTime()) / 1000));
          delays.set(TRIAGE_AGENT_KEY, [...(delays.get(TRIAGE_AGENT_KEY) ?? []), secs]);
        }
      }
      if (t.status === "handed_off") c.handed_off++;
      if (t.status === "dry_run") c.dry_run++;
      if (t.status === "failed") c.failed_runs++;
      if (t.severity && t.severity in c.severities) c.severities[t.severity as Severity]++;
      if (t.topic) {
        if (!topics.has(TRIAGE_AGENT_KEY)) topics.set(TRIAGE_AGENT_KEY, new Map());
        bump(topics.get(TRIAGE_AGENT_KEY)!, t.topic);
      }
    }
    // reached / replied stay 0: triage only answers, it never writes first, so a reply rate means nothing here.
    c.conversations = convs.size;
    for (const items of convs.values()) {
      const last = items.reduce((a, b) => (b.at > a.at ? b : a));
      if (!Number(last.reply_sent) && last.status !== "closed") {
        c.waiting++;
        c.unanswered++;
        if (!c.oldest_wait_at || last.at < c.oldest_wait_at) c.oldest_wait_at = last.at;
      }
    }
  }

  // Agents active before the range, silent in it
  for (const key of input.lastActive.keys()) card(key);

  for (const c of cards.values()) {
    c.last_active_at = input.lastActive.get(c.key) ?? null;
    c.median_reply_secs = median(delays.get(c.key) ?? []);
    c.failure_reasons = topN(failures.get(c.key) ?? new Map(), 3).map(([reason, count]) => ({ reason, count }));
    c.templates = [...(templates.get(c.key) ?? new Map())]
      .map(([name, v]) => ({ name, ...v }))
      .sort((a, b) => b.sent - a.sent)
      .slice(0, 5);
    c.topics = topN(topics.get(c.key) ?? new Map(), 5).map(([topic, count]) => ({ topic, count }));
  }

  const agents = [...cards.values()].sort(
    (a, b) =>
      b.conversations - a.conversations ||
      (b.last_active_at?.getTime() ?? 0) - (a.last_active_at?.getTime() ?? 0) ||
      a.label.localeCompare(b.label),
  );
  // Every day of the range for every agent, zeros included, so the chart has no gaps.
  const series: DailyPoint[] = [];
  for (const a of agents) for (const date of input.days) series.push(daily.get(`${date}|${a.key}`) ?? { date, agent_key: a.key, sent: 0, received: 0 });
  return { agents, daily: series };
}

// ---------------------------------------------------------------------------
// One conversation
// ---------------------------------------------------------------------------

export type ConversationKey =
  | { source: "whatsapp"; chat_id: string }
  | { source: "triage"; channel: string; conversation_ref: string };

export function parseConversationKey(key: unknown): ConversationKey | null {
  if (typeof key !== "string") return null;
  const wa = /^wa:(\d{6,16})$/.exec(key);
  if (wa) return { source: "whatsapp", chat_id: wa[1] };
  const tr = /^triage:([a-z_]{2,20}):(.{1,64})$/.exec(key);
  if (tr) return { source: "triage", channel: tr[1], conversation_ref: tr[2] };
  return null;
}

/** One line of the conversation view: a message, or a note on what the agent did. */
export interface LogMessage {
  id: string;
  at: Date;
  by: "agent" | "person" | "note";
  text: string | null;
  type?: string;
  status?: string | null;
  error?: string | null;
  run_id?: number | null;
  /** the agent's tools in this run, in call order, e.g. ["get_caregiver_details", "send_whatsapp_message"] */
  tools?: string[];
  failed_tools?: number;
}

export interface TriageItemRow {
  id: number;
  channel: string;
  message_text: string | null;
  reply_text: string | null;
  status: string;
  route: string | null;
  route_reason: string | null;
  topic: string | null;
  severity: string | null;
  owner_name: string | null;
  error: string | null;
  created_at: Date;
  answered_at: Date | null;
  agent_run_id: number | null;
}

const humanize = (s: string | null | undefined) => String(s ?? "").replace(/_/g, " ");

/** A triage item reads as the person's message, Madhavi's reply, and what happened. */
export function triageItemMessages(t: TriageItemRow): LogMessage[] {
  const out: LogMessage[] = [
    { id: `t${t.id}`, at: new Date(t.created_at), by: "person", text: t.message_text, run_id: t.agent_run_id },
  ];
  const replyAt = new Date(t.answered_at ?? t.created_at);
  if (t.reply_text) {
    out.push({
      id: `t${t.id}r`,
      at: replyAt,
      by: "agent",
      text: t.reply_text,
      status: t.status === "dry_run" ? "not sent (dry run)" : "sent",
    });
  }
  const note: string[] = [];
  if (t.status === "handed_off") note.push(`Handed to ${t.owner_name || "the team"}`);
  else if (t.status === "declined") note.push("Politely refused");
  else if (t.status === "closed") note.push("Closed without a reply");
  else if (t.status === "failed") note.push("Failed");
  else if (t.status === "open") note.push("Not handled yet");
  if (t.topic) note.push(`topic ${humanize(t.topic)}`);
  if (t.severity && t.severity !== "low") note.push(`${t.severity} severity`);
  if (t.route_reason && t.status !== "answered") note.push(t.route_reason);
  if (note.length || t.error) {
    out.push({ id: `t${t.id}n`, at: replyAt, by: "note", text: note.join(" · ") || null, error: t.error, run_id: t.agent_run_id });
  }
  return out;
}

export interface RunNoteRow {
  id: number;
  agent_key: string;
  trigger_source: string;
  status: string;
  topic: string | null;
  severity: string | null;
  summary: string | null;
  escalated: number;
  error: string | null;
  started_at: Date;
}

/** An agent run on a WhatsApp chat reads as a note: why the agent ran and how it went. */
export function runNote(
  r: RunNoteRow,
  names?: Map<string, string>,
  tools?: { tool_name: string; is_error: number }[],
): LogMessage {
  const parts = [`${agentLabel(r.agent_key, names)} ran: ${humanize(r.trigger_source)}`];
  if (r.status === "failed") parts.push("failed");
  if (r.escalated) parts.push("escalated to the team");
  if (r.topic) parts.push(`topic ${humanize(r.topic)}`);
  if (r.severity && r.severity !== "low") parts.push(`${r.severity} severity`);
  return {
    id: `r${r.id}`,
    at: new Date(r.started_at),
    by: "note",
    text: [parts.join(" · "), r.summary].filter(Boolean).join("\n"),
    error: r.error,
    run_id: r.id,
    tools: tools?.map((t) => t.tool_name),
    failed_tools: tools?.filter((t) => Number(t.is_error)).length ?? 0,
  };
}

const isRunNote = (m: LogMessage) => m.by === "note" && m.id.startsWith("r");

/**
 * Oldest first. On a tie, a run note goes first (the run started, then the
 * agent wrote); anything else keeps its order (sort is stable), so a triage
 * item stays message → reply → note.
 */
export function byTime(a: LogMessage, b: LogMessage): number {
  return a.at.getTime() - b.at.getTime() || Number(isRunNote(b)) - Number(isRunNote(a));
}

/** Free text is allowed 24 hours after the person's last message; after that only templates. */
export function windowClosesAt(last_inbound_at: Date | null | undefined): Date | null {
  return last_inbound_at ? new Date(new Date(last_inbound_at).getTime() + 24 * 3600 * 1000) : null;
}
