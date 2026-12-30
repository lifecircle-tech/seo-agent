/**
 * Social queue (L7a) — storage (seo_agent.social_post, migrations/008_social_queue.sql) and the
 * per-post enquiry count from lifecirclefamily n_pca_intake.utm (read-only, pulsePool).
 */
import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../../db.js";
import pulsePool from "../../db-pulse.js";
import type { Body, Channel } from "./social.rules.js";

type Db = Pick<typeof pool, "query">;
let db: Db = pool;
let lc: Db = pulsePool;
/** Tests swap the pools for fakes. */
export function useDb(fake: Db, fakeLc?: Db) {
  db = fake;
  lc = fakeLc ?? fake;
}

export const notInstalled = (err: any) => err?.code === "ER_NO_SUCH_TABLE" || err?.code === "ER_BAD_FIELD_ERROR";
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
const j = (v: unknown) => (v == null ? null : JSON.stringify(v));

export async function installed(): Promise<boolean> {
  try {
    await db.query("SELECT 1 FROM social_post LIMIT 1");
    return true;
  } catch (err) {
    if (notInstalled(err)) return false;
    throw err;
  }
}

export interface PostRow {
  id: number;
  week_of: string;
  city_key: string;
  city_label: string;
  channel: Channel;
  slot: number;
  origin: string;
  topic: string;
  source: any;
  body: Body;
  link: string | null;
  wa_code: string;
  poster_id: number | null;
  post_on: string;
  status: "draft" | "approved" | "posted" | "skipped";
  checks: { blocks: string[]; notes: string[] } | null;
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  posted_by: string | null;
  posted_at: string | null;
  posted_url: string | null;
  skip_reason: string | null;
}
const COLS = `id, DATE_FORMAT(week_of, '%Y-%m-%d') AS week_of, city_key, city_label, channel, slot, origin, topic, source, body, link, wa_code,
  poster_id, DATE_FORMAT(post_on, '%Y-%m-%d') AS post_on, status, checks, created_by, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS created_at,
  updated_by, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i') AS updated_at, approved_by, DATE_FORMAT(approved_at, '%Y-%m-%d %H:%i') AS approved_at,
  posted_by, DATE_FORMAT(posted_at, '%Y-%m-%d %H:%i') AS posted_at, posted_url, skip_reason`;
const toPost = (r: any): PostRow => ({ ...r, id: Number(r.id), poster_id: r.poster_id == null ? null : Number(r.poster_id), source: parse(r.source), body: parse(r.body), checks: parse(r.checks) });

export async function exists(dedupeKey: string): Promise<boolean> {
  const [r] = await db.query<RowDataPacket[]>("SELECT 1 FROM social_post WHERE dedupe_key = ? LIMIT 1", [dedupeKey]);
  return r.length > 0;
}

/** Inserts a draft, then sets its link (needs the id for utm_content). Returns the id, or 0 when the dedupe key exists. */
export async function insertPost(p: {
  week: string; cityKey: string; cityLabel: string; channel: Channel; slot: number; origin: string; topic: string;
  source: unknown; body: Body; waCode: string; postOn: string; checks: unknown; by: string; dedupeKey: string;
}): Promise<number> {
  const [r] = await db.query<ResultSetHeader>(
    `INSERT IGNORE INTO social_post (week_of, city_key, city_label, channel, slot, origin, topic, source, body, wa_code, post_on, status, checks, created_by, dedupe_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
    [p.week, p.cityKey, p.cityLabel, p.channel, p.slot, p.origin, p.topic.slice(0, 200), j(p.source), j(p.body), p.waCode, p.postOn, j(p.checks), p.by, p.dedupeKey],
  );
  return r.affectedRows ? r.insertId : 0;
}
export async function setLink(id: number, link: string | null) {
  await db.query("UPDATE social_post SET link = ? WHERE id = ?", [link, id]);
}

export async function getPost(id: number): Promise<PostRow | null> {
  const [[r]] = (await db.query<RowDataPacket[]>(`SELECT ${COLS} FROM social_post WHERE id = ?`, [id])) as any;
  return r ? toPost(r) : null;
}

export async function listPosts(f: { week?: string | null; cityKey?: string | null; status?: string | null; open?: boolean; today?: string }) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.week) { where.push("week_of = ?"); params.push(f.week); }
  if (f.cityKey) { where.push("city_key = ?"); params.push(f.cityKey); }
  if (f.status) { where.push("status = ?"); params.push(f.status); }
  if (f.open) { where.push("status IN ('draft', 'approved') AND post_on <= ?"); params.push(f.today); }
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT ${COLS} FROM social_post ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY post_on, city_label, channel, slot LIMIT 500`,
    params,
  );
  return rows.map(toPost);
}

/** Edit → back to draft (approval cleared). Posted / skipped posts can't change. */
export async function updatePost(id: number, f: { body: Body; postOn: string; posterId: number | null; checks: unknown }, by: string) {
  const [r] = await db.query<ResultSetHeader>(
    `UPDATE social_post SET body = ?, post_on = ?, poster_id = ?, checks = ?, status = 'draft', approved_by = NULL, approved_at = NULL,
            updated_by = ?, updated_at = NOW(3)
      WHERE id = ? AND status IN ('draft', 'approved')`,
    [j(f.body), f.postOn, f.posterId, j(f.checks), by, id],
  );
  return r.affectedRows;
}
export async function approve(id: number, by: string) {
  const [r] = await db.query<ResultSetHeader>("UPDATE social_post SET status = 'approved', approved_by = ?, approved_at = NOW(3) WHERE id = ? AND status = 'draft'", [by, id]);
  return r.affectedRows;
}
export async function markPosted(id: number, url: string | null, by: string) {
  const [r] = await db.query<ResultSetHeader>(
    "UPDATE social_post SET status = 'posted', posted_url = ?, posted_by = ?, posted_at = NOW(3) WHERE id = ? AND status = 'approved'",
    [url, by, id],
  );
  return r.affectedRows;
}
export async function skip(id: number, reason: string, by: string) {
  const [r] = await db.query<ResultSetHeader>(
    "UPDATE social_post SET status = 'skipped', skip_reason = ?, updated_by = ?, updated_at = NOW(3) WHERE id = ? AND status IN ('draft', 'approved')",
    [reason, by, id],
  );
  return r.affectedRows;
}

export async function counts(today: string) {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT status, SUM(post_on < ?) AS overdue, SUM(post_on = ?) AS due, COUNT(*) AS n FROM social_post
      WHERE week_of >= ? - INTERVAL 35 DAY GROUP BY status`,
    [today, today, today],
  );
  return rows.map((r: any) => ({ status: r.status, n: Number(r.n), due: Number(r.due), overdue: Number(r.overdue) }));
}

/** Website enquiries per post (utm_content = <prefix><id>: sp = social post, cf = community answer) from n_pca_intake. Empty map when unreadable. */
export async function enquiriesFor(ids: number[], prefix = "sp"): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!ids.length) return out;
  try {
    const [rows] = await lc.query<RowDataPacket[]>(
      `SELECT JSON_UNQUOTE(JSON_EXTRACT(utm, '$.utm_content')) AS c, COUNT(*) AS n FROM n_pca_intake
        WHERE utm IS NOT NULL AND JSON_UNQUOTE(JSON_EXTRACT(utm, '$.utm_content')) IN (?) GROUP BY c`,
      [ids.map((id) => `${prefix}${id}`)],
    );
    for (const r of rows as any[]) {
      const id = Number(String(r.c).slice(prefix.length));
      if (id) out.set(id, Number(r.n));
    }
  } catch {
    /* intake not readable: counts stay empty */
  }
  return out;
}
