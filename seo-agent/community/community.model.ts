/**
 * Community finder (L7b) — storage (seo_agent community_*, migrations/009_community_finder.sql).
 */
import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../../db.js";
import type { Site } from "./community.rules.js";

type Db = Pick<typeof pool, "query">;
let db: Db = pool;
/** Tests swap the pool for a fake. */
export function useDb(fake: Db) {
  db = fake;
}

export const notInstalled = (err: any) => err?.code === "ER_NO_SUCH_TABLE" || err?.code === "ER_BAD_FIELD_ERROR";
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
const j = (v: unknown) => (v == null ? null : JSON.stringify(v));
async function rows<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  const [r] = await db.query<RowDataPacket[]>(sql, params);
  return r as T[];
}
async function exec(sql: string, params: unknown[] = []): Promise<ResultSetHeader> {
  const [r] = await db.query<ResultSetHeader>(sql, params);
  return r;
}

export async function installed(): Promise<boolean> {
  try {
    await rows("SELECT 1 FROM community_thread LIMIT 1");
    return true;
  } catch (err) {
    if (notInstalled(err)) return false;
    throw err;
  }
}

// ── Profiles + groups ────────────────────────────────────────────────

export interface ProfileRow { id: number; site: Site; name: string; role_line: string; profile_url: string | null; active: number; updated_by: string | null }
export const listProfiles = () => rows<ProfileRow>("SELECT id, site, name, role_line, profile_url, active, COALESCE(updated_by, created_by) AS updated_by FROM community_profile ORDER BY active DESC, site, name");
export async function getProfile(id: number): Promise<ProfileRow | null> {
  const [r] = await rows<ProfileRow>("SELECT id, site, name, role_line, profile_url, active FROM community_profile WHERE id = ?", [id]);
  return r ?? null;
}
export interface GroupRow { id: number; city_key: string; name: string; url: string | null; rules_note: string | null; active: number; updated_by: string | null }
export const listGroups = () => rows<GroupRow>("SELECT id, city_key, name, url, rules_note, active, COALESCE(updated_by, created_by) AS updated_by FROM community_group ORDER BY active DESC, city_key, name");
export async function getGroup(id: number): Promise<GroupRow | null> {
  const [r] = await rows<GroupRow>("SELECT id, city_key, name, url, rules_note, active FROM community_group WHERE id = ?", [id]);
  return r ?? null;
}

/** Insert (id null) or update a profile / group with the given whitelisted fields. Returns the id. */
async function save(table: "community_profile" | "community_group", fields: string[], id: number | null, data: Record<string, unknown>, by: string): Promise<number> {
  const keys = fields.filter((k) => data[k] !== undefined);
  if (id == null) {
    const r = await exec(`INSERT INTO ${table} (${[...keys, "created_by"].join(", ")}) VALUES (${[...keys, "created_by"].map(() => "?").join(", ")})`, [...keys.map((k) => data[k]), by]);
    return r.insertId;
  }
  if (!keys.length) return id;
  const r = await exec(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_by = ?, updated_at = NOW(3) WHERE id = ?`, [...keys.map((k) => data[k]), by, id]);
  return r.affectedRows ? id : 0;
}
export const saveProfile = (id: number | null, data: Record<string, unknown>, by: string) => save("community_profile", ["site", "name", "role_line", "profile_url", "active"], id, data, by);
export const saveGroup = (id: number | null, data: Record<string, unknown>, by: string) => save("community_group", ["city_key", "name", "url", "rules_note", "active"], id, data, by);

/** The active profile for a site with the fewest open (drafted / approved) threads; null if none. */
export async function leastBusyProfile(site: Site): Promise<ProfileRow | null> {
  const [r] = await rows<ProfileRow>(
    `SELECT p.id, p.site, p.name, p.role_line, p.profile_url, p.active
       FROM community_profile p
       LEFT JOIN community_thread t ON t.profile_id = p.id AND t.status IN ('drafted', 'approved')
      WHERE p.site = ? AND p.active = 1
      GROUP BY p.id ORDER BY COUNT(t.id), p.id LIMIT 1`,
    [site],
  );
  return r ?? null;
}

// ── Runs ─────────────────────────────────────────────────────────────

/** Starts the day's run unless one is running or done. True = this caller owns the run. */
export async function startRun(day: string, by: string): Promise<boolean> {
  const [cur] = await rows<{ status: string }>("SELECT status FROM community_run WHERE day = ?", [day]);
  if (cur && (cur.status === "running" || cur.status === "done")) return false;
  if (cur) await exec("UPDATE community_run SET status = 'running', summary = NULL, started_by = ?, started_at = NOW(3), finished_at = NULL WHERE day = ?", [by, day]);
  else {
    const r = await exec("INSERT IGNORE INTO community_run (day, status, started_by) VALUES (?, 'running', ?)", [day, by]);
    if (!r.affectedRows) return false;
  }
  return true;
}
export async function finishRun(day: string, status: string, summary: unknown) {
  await exec("UPDATE community_run SET status = ?, summary = ?, finished_at = NOW(3) WHERE day = ?", [status, j(summary), day]);
}
export const listRuns = (limit = 10) =>
  rows("SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, status, summary, started_by, DATE_FORMAT(finished_at, '%Y-%m-%d %H:%i') AS finished_at FROM community_run ORDER BY day DESC LIMIT ?", [limit]).then((r) =>
    r.map((x: any) => ({ ...x, summary: parse(x.summary) })),
  );

// ── Threads ──────────────────────────────────────────────────────────

export interface ThreadRow {
  id: number; site: Site; origin: string; city_key: string; city_label: string; url: string; title: string; snippet: string | null;
  published: string | null; term: string | null; score: number; group_id: number | null; found_on: string;
  status: "new" | "drafted" | "approved" | "posted" | "skipped" | "expired"; profile_id: number | null; answer: string | null;
  checks: { blocks: string[]; notes: string[] } | null; link: string | null; wa_code: string; created_by: string | null;
  drafted_at: string | null; approved_by: string | null; approved_at: string | null; posted_by: string | null; posted_at: string | null;
  posted_url: string | null; skip_reason: string | null;
}
const COLS = `id, site, origin, city_key, city_label, url, title, snippet, DATE_FORMAT(published, '%Y-%m-%d') AS published, term, score, group_id,
  DATE_FORMAT(found_on, '%Y-%m-%d') AS found_on, status, profile_id, answer, checks, link, wa_code, created_by,
  DATE_FORMAT(drafted_at, '%Y-%m-%d %H:%i') AS drafted_at, approved_by, DATE_FORMAT(approved_at, '%Y-%m-%d %H:%i') AS approved_at,
  posted_by, DATE_FORMAT(posted_at, '%Y-%m-%d %H:%i') AS posted_at, posted_url, skip_reason`;
const toThread = (r: any): ThreadRow => ({ ...r, id: Number(r.id), score: Number(r.score), checks: parse(r.checks) });

export async function knownHashes(hashes: string[]): Promise<Set<string>> {
  if (!hashes.length) return new Set();
  const r = await rows<{ url_hash: string }>("SELECT url_hash FROM community_thread WHERE url_hash IN (?)", [hashes]);
  return new Set(r.map((x) => x.url_hash));
}

/** Inserts a thread; returns its id, or 0 when the URL is already known. */
export async function insertThread(t: {
  site: Site; origin: string; cityKey: string; cityLabel: string; url: string; hash: string; title: string; snippet: string | null;
  published: string | null; term: string | null; score: number; groupId: number | null; foundOn: string; waCode: string; by: string;
}): Promise<number> {
  const r = await exec(
    `INSERT IGNORE INTO community_thread (site, origin, city_key, city_label, url, url_hash, title, snippet, published, term, score, group_id, found_on, wa_code, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [t.site, t.origin, t.cityKey, t.cityLabel, t.url, t.hash, t.title.slice(0, 500), t.snippet, t.published, t.term, t.score, t.groupId, t.foundOn, t.waCode, t.by],
  );
  return r.affectedRows ? r.insertId : 0;
}
export async function idByHash(hash: string): Promise<number | null> {
  const [r] = await rows<{ id: number }>("SELECT id FROM community_thread WHERE url_hash = ?", [hash]);
  return r ? Number(r.id) : null;
}

export async function getThread(id: number): Promise<ThreadRow | null> {
  const [r] = await rows(`SELECT ${COLS} FROM community_thread WHERE id = ?`, [id]);
  return r ? toThread(r) : null;
}

export async function listThreads(f: { status?: string | null; open?: boolean; cityKey?: string | null; site?: string | null }) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.open) where.push("status IN ('new', 'drafted', 'approved')");
  else if (f.status) { where.push("status = ?"); params.push(f.status); }
  if (f.cityKey) { where.push("city_key = ?"); params.push(f.cityKey); }
  if (f.site) { where.push("site = ?"); params.push(f.site); }
  const order = f.open ? "FIELD(status, 'approved', 'drafted', 'new'), found_on DESC, score DESC" : "COALESCE(posted_at, updated_at, created_at) DESC";
  const r = await rows(`SELECT ${COLS} FROM community_thread ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT 300`, params);
  return r.map(toThread);
}

/** Draft saved (also a redraft): back to 'drafted', approval cleared. */
export async function saveDraft(id: number, f: { answer: string; checks: unknown; profileId: number | null; link: string | null }, by: string) {
  const r = await exec(
    `UPDATE community_thread SET answer = ?, checks = ?, profile_id = ?, link = COALESCE(?, link), status = 'drafted', drafted_at = COALESCE(drafted_at, NOW(3)),
            approved_by = NULL, approved_at = NULL, updated_by = ?, updated_at = NOW(3)
      WHERE id = ? AND status IN ('new', 'drafted', 'approved')`,
    [f.answer, j(f.checks), f.profileId, f.link, by, id],
  );
  return r.affectedRows;
}
export async function approve(id: number, by: string) {
  return (await exec("UPDATE community_thread SET status = 'approved', approved_by = ?, approved_at = NOW(3) WHERE id = ? AND status = 'drafted'", [by, id])).affectedRows;
}
export async function markPosted(id: number, url: string, by: string) {
  return (await exec("UPDATE community_thread SET status = 'posted', posted_url = ?, posted_by = ?, posted_at = NOW(3) WHERE id = ? AND status = 'approved'", [url, by, id])).affectedRows;
}
export async function skip(id: number, reason: string, by: string) {
  return (
    await exec("UPDATE community_thread SET status = 'skipped', skip_reason = ?, updated_by = ?, updated_at = NOW(3) WHERE id = ? AND status IN ('new', 'drafted', 'approved')", [reason, by, id])
  ).affectedRows;
}
/** Unanswered threads found more than `days` ago drop off. */
export async function expireOld(today: string, days: number) {
  return (await exec("UPDATE community_thread SET status = 'expired' WHERE status IN ('new', 'drafted') AND found_on < ? - INTERVAL ? DAY", [today, days])).affectedRows;
}

/** Posted counts per city × site since `from` (IST Monday). */
export async function postedSince(from: string) {
  const r = await rows("SELECT city_key, site, COUNT(*) AS n FROM community_thread WHERE status = 'posted' AND posted_at >= ? GROUP BY city_key, site", [from]);
  return r.map((x: any) => ({ city_key: String(x.city_key), site: x.site as Site, n: Number(x.n) }));
}
export async function openCounts() {
  const r = await rows("SELECT status, COUNT(*) AS n FROM community_thread WHERE status IN ('new', 'drafted', 'approved') GROUP BY status");
  return Object.fromEntries(r.map((x: any) => [x.status, Number(x.n)])) as Record<string, number>;
}
