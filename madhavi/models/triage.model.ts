// Support triage records (schema: madhavi/schema/triage.sql, Madhavi database).
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { madhavi_pool } from "../../db";
import type { TopicConfig, TopicSetting } from "../services/triage.rules";

export interface TriageItemInsert {
  channel: string;
  conversation_ref: string;
  source_msg_id: string;
  from_phone: string | null;
  message_text: string | null;
}

/** New row id, or null when this message was already triaged (duplicate delivery). */
export async function insertTriageItem(d: TriageItemInsert): Promise<number | null> {
  const [r] = await madhavi_pool.query<ResultSetHeader>(
    `INSERT IGNORE INTO life_digital_triage_item
       (channel, conversation_ref, source_msg_id, from_phone, message_text)
     VALUES (?, ?, ?, ?, ?)`,
    [d.channel, d.conversation_ref, d.source_msg_id, d.from_phone, d.message_text],
  );
  return r.affectedRows ? r.insertId : null;
}

const UPDATABLE = new Set([
  "sender_type", "sender_ref", "topic", "severity", "route", "route_reason", "language", "confidence",
  "status", "reply_text", "owner_emp_id", "owner_name", "sla_due_at", "acked_at", "answered_at",
  "resolved_at", "agent_run_id", "error", "shared_group_count",
]);

export async function updateTriageItem(id: number, patch: Record<string, unknown>) {
  const keys = Object.keys(patch).filter((k) => UPDATABLE.has(k));
  if (!keys.length) return;
  await madhavi_pool.query(
    `UPDATE life_digital_triage_item SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`,
    [...keys.map((k) => patch[k] ?? null), id],
  );
}

/**
 * The support ticket a hand-off raised (n_support_requests.id). Its own statement, and errno 1054
 * (column missing: schema/20261216-triage-support-ticket.sql not run yet) is ignored, so the code can
 * ship before the column and a missing column never loses the rest of the row's update.
 */
export async function setTriageTicket(id: number, ticketId: number): Promise<void> {
  try {
    await madhavi_pool.query(`UPDATE life_digital_triage_item SET support_ticket_id = ? WHERE id = ?`, [ticketId, id]);
  } catch (err: any) {
    if (err?.errno !== 1054) throw err;
  }
}

/**
 * When Madhavi last acknowledged this topic in this conversation. Per topic (user decision 2026-12-15):
 * a new question on another topic gets its own "our team will get back to you", so a hand-off never goes
 * silent; the same topic again within ACK_COOLDOWN_MS is not acknowledged twice.
 */
export async function lastAckAt(channel: string, conversation_ref: string, topic: string | null): Promise<Date | null> {
  const [rows] = await madhavi_pool.query<RowDataPacket[]>(
    `SELECT MAX(acked_at) AS at FROM life_digital_triage_item WHERE channel = ? AND conversation_ref = ? AND topic <=> ?`,
    [channel, conversation_ref, topic],
  );
  return rows[0]?.at ? new Date(rows[0].at) : null;
}

/** Every topic's audience and switch, for the apps' "I can help with" chips (cached by the caller). */
export async function listTopicSettings(): Promise<TopicSetting[]> {
  const [rows] = await madhavi_pool.query<RowDataPacket[]>(
    `SELECT topic, audience, mode, locked_human FROM life_digital_triage_topic_config ORDER BY topic`,
  );
  return rows.map((r) => ({ topic: String(r.topic), audience: String(r.audience), mode: String(r.mode), locked_human: !!r.locked_human }));
}

let configCache: { at: number; map: Map<string, TopicConfig> } | null = null;
const CONFIG_TTL_MS = 60_000;

/** Topic switches, cached for a minute so a change in the table applies without a deploy. */
export async function getTopicConfig(): Promise<Map<string, TopicConfig>> {
  if (configCache && Date.now() - configCache.at < CONFIG_TTL_MS) return configCache.map;
  const [rows] = await madhavi_pool.query<RowDataPacket[]>(
    `SELECT topic, mode, sla_minutes, allowed_in_group, locked_human FROM life_digital_triage_topic_config`,
  );
  const map = new Map<string, TopicConfig>();
  for (const r of rows)
    map.set(r.topic, {
      topic: r.topic,
      mode: r.mode,
      sla_minutes: Number(r.sla_minutes),
      allowed_in_group: !!r.allowed_in_group,
      locked_human: !!r.locked_human,
    });
  configCache = { at: Date.now(), map };
  return map;
}

export interface OverdueHandoffRow {
  id: number;
  channel: string;
  conversation_ref: string;
  source_msg_id: string;
  message_text: string | null;
  topic: string | null;
  sender_type: string | null;
  owner_name: string | null;
  route_reason: string | null;
  sla_due_at: Date;
}

/**
 * Hand-offs past their deadline that no staff reply has been seen for yet, newest first. Looked at for 48 h after
 * the deadline, then left alone. sla_due_at is written in UTC (pool timezone Z), hence UTC_TIMESTAMP().
 */
export async function listOverdueHandoffs(): Promise<OverdueHandoffRow[]> {
  const [rows] = await madhavi_pool.query<RowDataPacket[]>(
    `SELECT id, channel, conversation_ref, source_msg_id, message_text, topic, sender_type, owner_name,
            route_reason, sla_due_at
       FROM life_digital_triage_item
      WHERE route = 'HUMAN' AND status IN ('handed_off', 'dry_run') AND resolved_at IS NULL
        AND sla_due_at < UTC_TIMESTAMP() AND sla_due_at >= UTC_TIMESTAMP() - INTERVAL 48 HOUR
      ORDER BY id DESC
      LIMIT 500`,
  );
  return rows as OverdueHandoffRow[];
}
