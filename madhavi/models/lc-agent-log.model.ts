import { RowDataPacket } from "mysql2";
import { lc_pool, madhavi_pool } from "../../db";
import { wa_pool } from "../../whatsapp/db";
import {
  likePattern,
  phoneKey,
  RECRUITMENT_AGENT_KEY,
  TRIAGE_AGENT_KEY,
  type CandidateAttribution,
  type RunAttribution,
  type RunLite,
  type RunNoteRow,
  type StatusEventRow,
  type TriageConvRow,
  type TriageItemRow,
  type TriageLite,
  type WaChatRow,
  type WaMessageLite,
} from "../services/lc-agent-log.rules";

/**
 * Reads for the WhatsApp agent log (lc-agent-log.rules.ts). Read-only.
 *
 * Three databases: the WhatsApp service's (wa_pool: wa_messages / wa_chats, UTC,
 * written by mysql2 with timezone Z), Madhavi's (madhavi_pool: columns
 * default to CURRENT_TIMESTAMP in the server's zone, so IST wall-clock times
 * go through CONVERT_TZ, as in lc-agent-audit.model.ts) and LifeCircle's
 * (lc_pool: n_wa_status_event, Meta's delivery statuses by wamid).
 *
 * No window functions: QA runs MySQL 5.7. "Newest row of a group" is the
 * first item of an ordered GROUP_CONCAT of short values.
 */
const IST = "CONVERT_TZ(?, '+05:30', @@session.time_zone)";
const UTC = "CONVERT_TZ(?, '+00:00', @@session.time_zone)";
const IN_CHUNK = 500;
const SEVERITY_FIELD = "'low', 'medium', 'high', 'critical'";
/** Sent by Madhavi: a reply the person really received (a dry run sent nothing). */
const TRIAGE_SENT = "(t.reply_text IS NOT NULL AND t.reply_text <> '' AND t.status <> 'dry_run')";
const phoneKeyOf = (col: string) => `RIGHT(REPLACE(REPLACE(REPLACE(${col}, '+', ''), ' ', ''), '-', ''), 10)`;

/**
 * A Madhavi DATETIME as true UTC. The columns hold the DB server's wall clock
 * (IST on prod), which madhavi_pool reads as UTC; WhatsApp times are true UTC.
 * Both sources are merged and sorted, so Madhavi times are converted here.
 */
const toUtc = (col: string) => `CONVERT_TZ(${col}, @@session.time_zone, '+00:00')`;

/** 'YYYY-MM-DD HH:MM:SS' in UTC, for UTC conversions in SQL. */
const utcWallClock = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

function chunks<T>(list: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

/** WhatsApp chats with a message since `since`, aggregated. */
export async function findWaChats(since: Date, q?: string): Promise<WaChatRow[]> {
  const textHit = q ? "MAX(m.text LIKE ?)" : "0";
  const [rows] = await wa_pool.query<(WaChatRow & RowDataPacket)[]>(
    `
      SELECT m.chat_id,
             MAX(c.phone) AS phone,
             MAX(c.profile_name) AS profile_name,
             COUNT(*) AS messages,
             SUM(m.direction = 'inbound') AS from_person,
             SUM(m.direction = 'outbound') AS from_agent,
             SUM(m.status = 'failed') AS failed,
             MAX(m.message_at) AS last_at,
             MAX(m.id) AS last_id,
             SUBSTRING_INDEX(
               GROUP_CONCAT(CONCAT(m.direction, ':', m.status) ORDER BY m.id DESC SEPARATOR ','),
               ',', 1) AS last_state,
             SUBSTRING_INDEX(
               GROUP_CONCAT(IF(m.direction = 'outbound', m.wamid, NULL) ORDER BY m.id DESC SEPARATOR ','),
               ',', 1) AS last_out_wamid,
             ${textHit} AS text_hit
      FROM wa_messages m
      LEFT JOIN wa_chats c ON c.chat_id = m.chat_id
      WHERE m.message_at >= ?
      GROUP BY m.chat_id;
    `,
    q ? [likePattern(q), since] : [since],
  );
  return rows;
}

/** The agent of each chat: the agent of its latest run (any time), plus run outcomes since `since_ist`. */
export async function findRunAttribution(chat_ids: string[], since_ist: string): Promise<Map<string, RunAttribution>> {
  const out = new Map<string, RunAttribution>();
  for (const ids of chunks(chat_ids)) {
    const [rows] = await madhavi_pool.query<(RunAttribution & RowDataPacket)[]>(
      `
        SELECT chat_id,
               SUBSTRING_INDEX(
                 GROUP_CONCAT(agent_key ORDER BY started_at DESC, id DESC SEPARATOR ','),
                 ',', 1) AS agent_key,
               MAX(caregiver_name) AS name,
               MAX(hp_unique_id) AS hp_unique_id,
               SUM(escalated AND started_at >= ${IST}) AS escalated,
               SUM(status = 'failed' AND started_at >= ${IST}) AS failed_runs,
               SUBSTRING_INDEX(
                 GROUP_CONCAT(IF(started_at >= ${IST}, topic, NULL) ORDER BY started_at DESC, id DESC SEPARATOR ','),
                 ',', 1) AS topic,
               MAX(IF(started_at >= ${IST}, FIELD(severity, ${SEVERITY_FIELD}), 0)) AS severity_rank
        FROM life_digital_agent_run
        WHERE chat_id IN (?) AND agent_key <> ?
        GROUP BY chat_id;
      `,
      [since_ist, since_ist, since_ist, since_ist, ids, TRIAGE_AGENT_KEY],
    );
    for (const r of rows) out.set(String(r.chat_id), r);
  }
  return out;
}

/** Sevanthi's job-offer candidates among these numbers (chats she messaged before any run). */
export async function findCandidateAttribution(phone_keys: string[]): Promise<Map<string, CandidateAttribution>> {
  const out = new Map<string, CandidateAttribution>();
  const keyExpr = phoneKeyOf("caregiver_phone");
  for (const keys of chunks(phone_keys)) {
    const [rows] = await madhavi_pool.query<(CandidateAttribution & RowDataPacket)[]>(
      `
        SELECT ${keyExpr} AS phone_key,
               MAX(caregiver_name) AS name,
               MAX(hp_unique_id) AS hp_unique_id
        FROM life_digital_recruitment_candidate
        WHERE caregiver_phone IS NOT NULL AND ${keyExpr} IN (?)
        GROUP BY phone_key;
      `,
      [keys],
    );
    for (const r of rows) out.set(String(r.phone_key), r);
  }
  return out;
}

/** Triage conversations with an item since `since_ist`, aggregated. */
export async function findTriageConversations(since_ist: string, q?: string): Promise<TriageConvRow[]> {
  const sent = TRIAGE_SENT;
  const textHit = q ? "MAX(t.message_text LIKE ? OR t.reply_text LIKE ?)" : "0";
  const [rows] = await madhavi_pool.query<(TriageConvRow & RowDataPacket)[]>(
    `
      SELECT t.channel, t.conversation_ref,
             MAX(t.from_phone) AS phone,
             MAX(t.sender_type) AS sender_type,
             MAX(t.sender_ref) AS sender_ref,
             MAX(r.caregiver_name) AS name,
             COUNT(*) AS messages,
             SUM(${sent}) AS from_agent,
             SUM(t.status = 'failed') AS failed,
             SUM(t.status = 'handed_off') AS handed_off,
             ${toUtc("MAX(t.created_at)")} AS last_at,
             MAX(t.id) AS last_id,
             SUBSTRING_INDEX(
               GROUP_CONCAT(CONCAT(IF(${sent}, 'agent', 'person'), ':', t.status) ORDER BY t.id DESC SEPARATOR ','),
               ',', 1) AS last_state,
             SUBSTRING_INDEX(GROUP_CONCAT(t.topic ORDER BY t.id DESC SEPARATOR ','), ',', 1) AS topic,
             MAX(FIELD(t.severity, ${SEVERITY_FIELD})) AS severity_rank,
             ${textHit} AS text_hit
      FROM life_digital_triage_item t
      LEFT JOIN life_digital_agent_run r ON r.id = t.agent_run_id
      WHERE t.created_at >= ${IST}
      GROUP BY t.channel, t.conversation_ref;
    `,
    q ? [likePattern(q), likePattern(q), since_ist] : [since_ist],
  );
  return rows;
}

/** Text of the newest message of each WhatsApp chat on the page. */
export async function findWaTexts(ids: number[]): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>();
  if (!ids.length) return out;
  const [rows] = await wa_pool.query<RowDataPacket[]>(
    "SELECT id, type, text FROM wa_messages WHERE id IN (?);",
    [ids],
  );
  for (const r of rows) out.set(Number(r.id), r.text ?? `[${r.type}]`);
  return out;
}

/** Newest line of each triage conversation on the page: the reply if one was sent, else the message. */
export async function findTriageTexts(ids: number[]): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>();
  if (!ids.length) return out;
  const [rows] = await madhavi_pool.query<RowDataPacket[]>(
    "SELECT id, message_text, reply_text, status FROM life_digital_triage_item WHERE id IN (?);",
    [ids],
  );
  for (const r of rows) {
    const replied = r.reply_text && r.status !== "dry_run";
    out.set(Number(r.id), replied ? r.reply_text : r.message_text);
  }
  return out;
}

/** Names from the agent table, for keys AGENT_LABELS does not know. */
export async function findAgentNames(): Promise<Map<string, string>> {
  const [rows] = await madhavi_pool.query<RowDataPacket[]>("SELECT `key`, name FROM agent;");
  return new Map(rows.map((r) => [String(r.key), String(r.name)]));
}

// ---------------------------------------------------------------------------
// One conversation
// ---------------------------------------------------------------------------

export interface WaMessageRow extends RowDataPacket {
  id: number;
  wamid: string | null;
  direction: "inbound" | "outbound";
  type: string;
  text: string | null;
  status: string;
  error_code: number | null;
  error_message: string | null;
  message_at: Date;
}

/** True when an agent took part in the chat: it sent a message, ran on it, or offered a job. */
export async function waChatHasAgent(chat_id: string): Promise<boolean> {
  const [[sent], [run]] = await Promise.all([
    wa_pool.query<RowDataPacket[]>(
      "SELECT 1 FROM wa_messages WHERE chat_id = ? AND direction = 'outbound' LIMIT 1;",
      [chat_id],
    ),
    madhavi_pool.query<RowDataPacket[]>(
      "SELECT 1 FROM life_digital_agent_run WHERE chat_id = ? AND agent_key <> ? LIMIT 1;",
      [chat_id, TRIAGE_AGENT_KEY],
    ),
  ]);
  if (sent.length || run.length) return true;
  const key = phoneKey(chat_id);
  if (!key) return false;
  return (await findCandidateAttribution([key])).size > 0;
}

export async function findWaChat(chat_id: string) {
  const [rows] = await wa_pool.query<RowDataPacket[]>(
    "SELECT chat_id, phone, profile_name, last_inbound_at FROM wa_chats WHERE chat_id = ?;",
    [chat_id],
  );
  return rows[0] ?? null;
}

/** Newest first, `limit` messages older than message id `before`. */
export async function findWaMessages(chat_id: string, limit: number, before?: number): Promise<WaMessageRow[]> {
  const [rows] = await wa_pool.query<WaMessageRow[]>(
    `
      SELECT id, wamid, direction, type, text, status, error_code, error_message, message_at
      FROM wa_messages
      WHERE chat_id = ? ${before ? "AND id < ?" : ""}
      ORDER BY id DESC
      LIMIT ?;
    `,
    before ? [chat_id, before, limit] : [chat_id, limit],
  );
  return rows;
}

export async function findWaMessageTime(id: number): Promise<Date | null> {
  const [rows] = await wa_pool.query<RowDataPacket[]>("SELECT message_at FROM wa_messages WHERE id = ?;", [id]);
  return rows[0] ? new Date(rows[0].message_at) : null;
}

/** Runs on a chat between two instants (UTC Dates), newest first. */
export async function findChatRuns(chat_id: string, from: Date, to: Date, limit = 100): Promise<RunNoteRow[]> {
  const [rows] = await madhavi_pool.query<(RunNoteRow & RowDataPacket)[]>(
    `
      SELECT id, agent_key, trigger_source, status, topic, severity, summary, escalated, error,
             ${toUtc("started_at")} AS started_at,
             caregiver_name, hp_unique_id
      FROM life_digital_agent_run
      WHERE chat_id = ? AND agent_key <> ? AND started_at >= ${UTC} AND started_at <= ${UTC}
      ORDER BY id DESC
      LIMIT ?;
    `,
    [chat_id, TRIAGE_AGENT_KEY, utcWallClock(from), utcWallClock(to), limit],
  );
  return rows;
}

/** Newest first, `limit` items older than item id `before`. */
export async function findTriageItems(
  channel: string,
  conversation_ref: string,
  limit: number,
  before?: number,
): Promise<(TriageItemRow & { from_phone: string | null; sender_type: string | null; sender_ref: string | null; name: string | null })[]> {
  const [rows] = await madhavi_pool.query<RowDataPacket[]>(
    `
      SELECT t.id, t.channel, t.message_text, t.reply_text, t.status, t.route, t.route_reason, t.topic,
             t.severity, t.owner_name, t.error, ${toUtc("t.created_at")} AS created_at,
             ${toUtc("t.answered_at")} AS answered_at, t.agent_run_id,
             t.from_phone, t.sender_type, t.sender_ref, r.caregiver_name AS name
      FROM life_digital_triage_item t
      LEFT JOIN life_digital_agent_run r ON r.id = t.agent_run_id
      WHERE t.channel = ? AND t.conversation_ref = ? ${before ? "AND t.id < ?" : ""}
      ORDER BY t.id DESC
      LIMIT ?;
    `,
    before ? [channel, conversation_ref, before, limit] : [channel, conversation_ref, limit],
  );
  return rows as never;
}

// ---------------------------------------------------------------------------
// Delivery, waiting, recruitment and tools (page enrichments)
// ---------------------------------------------------------------------------

/** Meta's statuses for these wamids (LifeCircle DB: the webhook stores them for the whole number). */
export async function findStatusEvents(wamids: string[]): Promise<StatusEventRow[]> {
  const out: StatusEventRow[] = [];
  for (const ids of chunks([...new Set(wamids.filter(Boolean))])) {
    const [rows] = await lc_pool.query<(StatusEventRow & RowDataPacket)[]>(
      "SELECT wamid, status, error_code, error_title FROM n_wa_status_event WHERE wamid IN (?);",
      [ids],
    );
    out.push(...rows);
  }
  return out;
}

/** For chats whose person wrote last: when their unanswered messages began (first message after the agent's last). */
export async function findWaitingSince(chat_ids: string[]): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  if (!chat_ids.length) return out;
  const [rows] = await wa_pool.query<RowDataPacket[]>(
    `
      SELECT m.chat_id, MIN(m.message_at) AS since
      FROM wa_messages m
      WHERE m.chat_id IN (?) AND m.direction = 'inbound'
        AND m.id > COALESCE(
          (SELECT MAX(o.id) FROM wa_messages o WHERE o.chat_id = m.chat_id AND o.direction = 'outbound'), 0)
      GROUP BY m.chat_id;
    `,
    [chat_ids],
  );
  for (const r of rows) out.set(String(r.chat_id), new Date(r.since));
  return out;
}

export interface RecruitmentRow {
  phone_key: string;
  hp_unique_id: number;
  status: string;
  release_reason: string | null;
  note: string | null;
  contacted_at: Date | null;
  responded_at: Date | null;
  booking_id: number;
  lead_status: string | null;
}

/** Sevanthi's job offers to these numbers, newest first. */
export async function findRecruitment(phone_keys: string[]): Promise<Map<string, RecruitmentRow[]>> {
  const out = new Map<string, RecruitmentRow[]>();
  for (const keys of chunks([...new Set(phone_keys)])) {
    const [rows] = await madhavi_pool.query<(RecruitmentRow & RowDataPacket)[]>(
      `
        SELECT ${phoneKeyOf("c.caregiver_phone")} AS phone_key, c.hp_unique_id, c.status, c.release_reason, c.note,
               ${toUtc("c.contacted_at")} AS contacted_at, ${toUtc("c.responded_at")} AS responded_at,
               l.booking_id, l.status AS lead_status
        FROM life_digital_recruitment_candidate c
        JOIN life_digital_recruitment_lead l ON l.id = c.lead_id
        WHERE c.caregiver_phone IS NOT NULL AND ${phoneKeyOf("c.caregiver_phone")} IN (?)
        ORDER BY c.contacted_at DESC, c.id DESC;
      `,
      [keys],
    );
    for (const r of rows) out.set(String(r.phone_key), [...(out.get(String(r.phone_key)) ?? []), r]);
  }
  return out;
}

/** The tools each run called, in call order. */
export async function findRunTools(run_ids: number[]): Promise<Map<number, { tool_name: string; is_error: number }[]>> {
  const out = new Map<number, { tool_name: string; is_error: number }[]>();
  for (const ids of chunks(run_ids)) {
    const [rows] = await madhavi_pool.query<RowDataPacket[]>(
      "SELECT run_id, tool_name, is_error FROM life_digital_agent_action WHERE run_id IN (?) ORDER BY id;",
      [ids],
    );
    for (const r of rows) {
      const id = Number(r.run_id);
      out.set(id, [...(out.get(id) ?? []), { tool_name: String(r.tool_name), is_error: Number(r.is_error) }]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Overview (every row of the range; the range is capped in the rules)
// ---------------------------------------------------------------------------

const MAX_OVERVIEW_ROWS = 200000;

/** Every WhatsApp message in [from, to), oldest first, with the template name of a template. */
export async function findWaMessagesInRange(from: Date, to: Date): Promise<WaMessageLite[]> {
  const [rows] = await wa_pool.query<(WaMessageLite & RowDataPacket)[]>(
    `
      SELECT id, chat_id, direction, status, wamid, error_message, message_at AS at,
             IF(type = 'template' AND text LIKE '[template: %',
                SUBSTRING_INDEX(SUBSTRING(text, 12), ']', 1), NULL) AS template
      FROM wa_messages
      WHERE message_at >= ? AND message_at < ?
      ORDER BY id
      LIMIT ${MAX_OVERVIEW_ROWS};
    `,
    [from, to],
  );
  return rows.map((r) => ({ ...r, chat_id: String(r.chat_id), id: Number(r.id), at: new Date(r.at) }));
}

/** Caregiver-facing agent runs that started in [from, to) (IST days). */
export async function findRunsInRange(from_ist: string, to_ist: string): Promise<RunLite[]> {
  const [rows] = await madhavi_pool.query<(RunLite & RowDataPacket)[]>(
    `
      SELECT agent_key, status, escalated, topic, severity, ${toUtc("started_at")} AS at
      FROM life_digital_agent_run
      WHERE agent_key <> ? AND started_at >= ${IST} AND started_at < ${IST}
      LIMIT ${MAX_OVERVIEW_ROWS};
    `,
    [TRIAGE_AGENT_KEY, from_ist, to_ist],
  );
  return rows.map((r) => ({ ...r, at: new Date(r.at) }));
}

/** Triage items created in [from, to) (IST days). */
export async function findTriageInRange(from_ist: string, to_ist: string): Promise<TriageLite[]> {
  const [rows] = await madhavi_pool.query<(TriageLite & RowDataPacket)[]>(
    `
      SELECT t.channel, t.conversation_ref, t.status, t.topic, t.severity, ${TRIAGE_SENT} AS reply_sent,
             ${toUtc("t.created_at")} AS at, ${toUtc("t.answered_at")} AS answered_at
      FROM life_digital_triage_item t
      WHERE t.created_at >= ${IST} AND t.created_at < ${IST}
      LIMIT ${MAX_OVERVIEW_ROWS};
    `,
    [from_ist, to_ist],
  );
  return rows.map((r) => ({ ...r, at: new Date(r.at), answered_at: r.answered_at ? new Date(r.answered_at) : null }));
}

/** The last time each agent did anything, ever: a run, a triaged message, a job offer. */
export async function findLastActive(): Promise<Map<string, Date>> {
  const [[runs], [triage], [offers]] = await Promise.all([
    madhavi_pool.query<RowDataPacket[]>(
      `SELECT agent_key, ${toUtc("MAX(started_at)")} AS at FROM life_digital_agent_run WHERE agent_key <> ? GROUP BY agent_key;`,
      [TRIAGE_AGENT_KEY],
    ),
    madhavi_pool.query<RowDataPacket[]>(`SELECT ${toUtc("MAX(created_at)")} AS at FROM life_digital_triage_item;`),
    madhavi_pool.query<RowDataPacket[]>(`SELECT ${toUtc("MAX(contacted_at)")} AS at FROM life_digital_recruitment_candidate;`),
  ]);
  const out = new Map<string, Date>();
  const keep = (key: string, at: unknown) => {
    if (!at) return;
    const d = new Date(at as string);
    if (!out.has(key) || out.get(key)! < d) out.set(key, d);
  };
  for (const r of runs) keep(String(r.agent_key), r.at);
  keep(TRIAGE_AGENT_KEY, triage[0]?.at);
  keep(RECRUITMENT_AGENT_KEY, offers[0]?.at);
  return out;
}
