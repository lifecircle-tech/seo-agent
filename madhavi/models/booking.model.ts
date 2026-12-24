// Booking assistant sessions (schema: madhavi/schema/20261222-triage-booking-agent.sql, Madhavi database).
// Idle time is compared on the DB clock (NOW()), never in JS. A missing table (migration not run) reads as
// "no session" and writes do nothing, so the rest of triage keeps working.
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { madhavi_pool } from "../../db";
import { SESSION_IDLE_MINUTES, MAX_SESSION_TURNS, type Turn } from "../services/booking.rules";

export interface BookingSession {
  id: number;
  user_id: number;
  turns: number;
  transcript: Turn[];
  card: Record<string, unknown> | null;
  cards_shown: number;
}

const NO_TABLE = 1146;
const missingTable = (err: any) => !!err && (err.errno === NO_TABLE || err.code === "ER_NO_SUCH_TABLE");

function parseTurns(raw: unknown): Turn[] {
  try {
    const v = JSON.parse(String(raw || "[]"));
    return Array.isArray(v)
      ? v.filter((t) => t && (t.role === "user" || t.role === "assistant") && typeof t.text === "string")
      : [];
  } catch {
    return [];
  }
}

/** Ends sessions of this chat that went quiet or ran too long; returns the live one, or null. */
export async function getActiveBookingSession(channel: string, ref: string): Promise<BookingSession | null> {
  try {
    await madhavi_pool.query(
      `UPDATE life_digital_booking_session
          SET status = 'expired', end_reason = IF(turns >= ?, 'too many messages', 'idle')
        WHERE channel = ? AND conversation_ref = ? AND status = 'active'
          AND (updated_at < NOW() - INTERVAL ? MINUTE OR turns >= ?)`,
      [MAX_SESSION_TURNS, channel, ref, SESSION_IDLE_MINUTES, MAX_SESSION_TURNS],
    );
    const [rows] = await madhavi_pool.query<RowDataPacket[]>(
      `SELECT id, user_id, turns, transcript, card_json, cards_shown FROM life_digital_booking_session
        WHERE channel = ? AND conversation_ref = ? AND status = 'active'
        ORDER BY id DESC LIMIT 1`,
      [channel, ref],
    );
    const r = rows[0];
    if (!r) return null;
    let card: Record<string, unknown> | null = null;
    try { card = r.card_json ? JSON.parse(r.card_json) : null; } catch { card = null; }
    return { id: Number(r.id), user_id: Number(r.user_id), turns: Number(r.turns), transcript: parseTurns(r.transcript), card, cards_shown: Number(r.cards_shown) };
  } catch (err) {
    if (missingTable(err)) return null;
    throw err;
  }
}

/** New session id, or null when the table is not there yet (the migration has not run). */
export async function startBookingSession(d: { channel: string; conversation_ref: string; user_id: number }): Promise<number | null> {
  try {
    const [r] = await madhavi_pool.query<ResultSetHeader>(
      `INSERT INTO life_digital_booking_session (channel, conversation_ref, user_id) VALUES (?, ?, ?)`,
      [d.channel, d.conversation_ref, d.user_id],
    );
    return r.insertId || null;
  } catch (err) {
    if (missingTable(err)) return null;
    throw err;
  }
}

export async function saveBookingSession(id: number, d: {
  transcript: Turn[]; status: "active" | "handed_off" | "ended"; endReason?: string | null;
  card?: Record<string, unknown> | null; cardShown?: boolean; usage: { input_tokens: number; output_tokens: number }; itemId: number;
}): Promise<void> {
  await madhavi_pool.query(
    `UPDATE life_digital_booking_session
        SET transcript = ?, status = ?, end_reason = ?, turns = turns + 1,
            card_json = COALESCE(?, card_json), cards_shown = cards_shown + ?,
            input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, last_item_id = ?
      WHERE id = ?`,
    [
      JSON.stringify(d.transcript), d.status, d.endReason ? d.endReason.slice(0, 100) : null,
      d.card ? JSON.stringify(d.card) : null, d.cardShown ? 1 : 0,
      d.usage.input_tokens, d.usage.output_tokens, d.itemId, id,
    ],
  );
}

/** Ends a session without a turn (the client moved to another topic). */
export async function endBookingSession(id: number, reason: string): Promise<void> {
  await madhavi_pool.query(
    `UPDATE life_digital_booking_session SET status = 'ended', end_reason = ? WHERE id = ? AND status = 'active'`,
    [reason.slice(0, 100), id],
  );
}
