/**
 * Learn weekly (L8) — SQL.
 *
 *  - seo_agent (`pool`): change_impact lead columns, learn_park, learn_report (migrations/010_learn_weekly.sql),
 *    plus reads of approvals, opportunities, social_post, community_thread. Every read survives the
 *    SQL not being run yet (notInstalled → empty / null).
 *  - lifecirclefamily (`pulsePool`): read only. n_pca_intake (website forms by page, utm_content per post),
 *    n_user (qualified = lead_status 1, source, city), n_site_page_stat (taps), n_gbp_daily (GBP calls).
 *    DB datetimes there are IST wall-clock, so the day is DATE_FORMAT(column).
 */
import { createHash } from "node:crypto";
import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../../db.js";
import pulsePool from "../../db-pulse.js";

type Db = Pick<typeof pool, "query">;
let seo: Db = pool;
let lc: Db = pulsePool;
/** Tests swap the pools for fakes. */
export function useDbs(fakeSeo: Db, fakeLc: Db) {
  seo = fakeSeo;
  lc = fakeLc;
}

const rows = async <T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T[]> =>
  (await db.query<RowDataPacket[]>(sql, params))[0] as unknown as T[];
const exec = async (db: Db, sql: string, params: unknown[] = []) => (await db.query<ResultSetHeader>(sql, params))[0];
export const notInstalled = (err: any) => err?.code === "ER_BAD_FIELD_ERROR" || err?.code === "ER_NO_SUCH_TABLE";
const quiet = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    if (notInstalled(err)) return fallback;
    throw err;
  }
};
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
export const hashUrl = (url: string) => createHash("sha256").update(url).digest("hex");

const NOT_CAREGIVER_ACCOUNT = `(
  (COALESCE(u.hp_unique_id, '') = '' AND COALESCE(u.firebaseuser_id_hp, '') = '')
  OR EXISTS (SELECT 1 FROM n_bookings ob WHERE ob.usr_id = u.id))`;

export async function installed(): Promise<boolean> {
  return quiet(async () => {
    await seo.query("SELECT lead_verdict FROM change_impact LIMIT 1");
    await seo.query("SELECT 1 FROM learn_park LIMIT 1");
    await seo.query("SELECT 1 FROM learn_report LIMIT 1");
    return true;
  }, false);
}

// ── change_impact lead columns ───────────────────────────────────────

export interface ImpactRow {
  id: string;
  site_id: number;
  source_type: string;
  source_id: string;
  change_type: string;
  url: string;
  changed_at: Date | string;
  before_start: Date | string;
  before_end: Date | string;
  after_start: Date | string;
  after_end: Date | string;
  status: string;
  before_clicks: number | null;
  after_clicks: number | null;
  city: string | null;
  topic: string | null;
  before_leads: number | null;
  after_leads: number | null;
  before_qualified: number | null;
  after_qualified: number | null;
  before_taps: number | null;
  after_taps: number | null;
  lead_verdict: string | null;
  lead_basis: string | null;
  leads_measured_at: Date | null;
}

/** Changes whose after window has passed (and clicks were measured or gave up) with no lead numbers yet. Oldest first: backfill. */
export async function dueForLeads(cutoffDay: string, limit = 300): Promise<ImpactRow[]> {
  return quiet(
    () =>
      rows<ImpactRow>(
        seo,
        `SELECT * FROM change_impact
          WHERE leads_measured_at IS NULL AND status IN ('measured','failed') AND after_end <= ?
          ORDER BY after_end ASC LIMIT ?`,
        [cutoffDay, limit],
      ),
    [],
  );
}

export async function saveLeads(
  id: string,
  v: {
    city: string | null;
    topic: string;
    before_leads: number;
    after_leads: number;
    before_qualified: number;
    after_qualified: number;
    before_taps: number;
    after_taps: number;
    lead_verdict: string | null;
    lead_basis: string;
  },
) {
  await exec(
    seo,
    `UPDATE change_impact SET city = ?, topic = ?, before_leads = ?, after_leads = ?, before_qualified = ?, after_qualified = ?,
            before_taps = ?, after_taps = ?, lead_verdict = ?, lead_basis = ?, leads_measured_at = NOW(3)
      WHERE id = ?`,
    [v.city, v.topic, v.before_leads, v.after_leads, v.before_qualified, v.after_qualified, v.before_taps, v.after_taps, v.lead_verdict, v.lead_basis, id],
  );
}

/** Lead-judged changes, newest first (park rule, report). */
export async function judgedChanges(siteId: number | null, sinceDay: string | null = null): Promise<ImpactRow[]> {
  const where = ["leads_measured_at IS NOT NULL"];
  const params: unknown[] = [];
  if (siteId) { where.push("site_id = ?"); params.push(siteId); }
  if (sinceDay) { where.push("after_end >= ?"); params.push(sinceDay); }
  return quiet(() => rows<ImpactRow>(seo, `SELECT * FROM change_impact WHERE ${where.join(" AND ")} ORDER BY changed_at DESC LIMIT 2000`, params), []);
}

/** Changes on this URL or in its keyword group (city × topic), newest first. */
export async function pastChanges(siteId: number, url: string | null, city: string | null, topic: string | null): Promise<ImpactRow[]> {
  const ors: string[] = [];
  const params: unknown[] = [siteId];
  if (url) { ors.push("url_hash = ?"); params.push(hashUrl(url)); }
  if (topic) { ors.push("(COALESCE(city,'') = ? AND topic = ?)"); params.push(city ?? "", topic); }
  if (!ors.length) return [];
  return quiet(
    () => rows<ImpactRow>(seo, `SELECT * FROM change_impact WHERE site_id = ? AND (${ors.join(" OR ")}) ORDER BY changed_at DESC LIMIT 8`, params),
    [],
  );
}

/** Lead verdicts of changes of these types in a city (priority factor). */
export async function cityResults(siteId: number, city: string, changeTypes: string[]): Promise<Array<{ lead_verdict: string | null; lead_basis: string | null }>> {
  if (!changeTypes.length) return [];
  return quiet(
    () =>
      rows(
        seo,
        `SELECT lead_verdict, lead_basis FROM change_impact
          WHERE site_id = ? AND city = ? AND change_type IN (?) AND lead_verdict IS NOT NULL
          ORDER BY changed_at DESC LIMIT 20`,
        [siteId, city, changeTypes],
      ),
    [],
  );
}

/** Reject reasons (approvals) and dismiss reasons (opportunities) for a URL, last 180 days. */
export async function reasonsFor(siteId: number, url: string): Promise<Array<{ at: string; kind: "rejected" | "dismissed"; reason: string }>> {
  const out: Array<{ at: string; kind: "rejected" | "dismissed"; reason: string }> = [];
  const rej = await quiet(
    () =>
      rows(
        seo,
        `SELECT actioned_at AS at, CONCAT_WS(' — ', reject_reason, NULLIF(remark, '')) AS reason FROM approvals
          WHERE site_id = ? AND status = 'rejected' AND actioned_at >= NOW(3) - INTERVAL 180 DAY
            AND (JSON_UNQUOTE(JSON_EXTRACT(original_content, '$.url')) = ? OR JSON_UNQUOTE(JSON_EXTRACT(updated_content, '$.url')) = ?)
          ORDER BY actioned_at DESC LIMIT 3`,
        [siteId, url, url],
      ),
    [] as any[],
  );
  for (const r of rej) if (r.reason) out.push({ at: String(r.at instanceof Date ? r.at.toISOString() : r.at), kind: "rejected", reason: String(r.reason) });
  const dis = await quiet(
    () =>
      rows(
        seo,
        `SELECT actioned_at AS at, JSON_UNQUOTE(JSON_EXTRACT(opportunity_details, '$.dismiss_reason')) AS reason FROM opportunities
          WHERE site_id = ? AND status = 'ignore' AND actioned_at >= NOW(3) - INTERVAL 180 DAY
            AND JSON_UNQUOTE(JSON_EXTRACT(opportunity_details, '$.url')) = ?
            AND JSON_EXTRACT(opportunity_details, '$.dismiss_reason') IS NOT NULL
          ORDER BY actioned_at DESC LIMIT 3`,
        [siteId, url],
      ),
    [] as any[],
  );
  for (const r of dis) if (r.reason && r.reason !== "null") out.push({ at: String(r.at instanceof Date ? r.at.toISOString() : r.at), kind: "dismissed", reason: String(r.reason) });
  return out;
}

// ── Parks ────────────────────────────────────────────────────────────

export interface Park {
  id: number;
  site_id: number;
  city: string;
  topic: string;
  reason: string;
  change_ids: string[] | null;
  parked_at: string;
  park_until: string;
  status: string;
  unparked_by: string | null;
  unparked_at: string | null;
}
const toPark = (r: any): Park => ({
  ...r,
  change_ids: parse(r.change_ids) ?? null,
  parked_at: r.parked_at instanceof Date ? r.parked_at.toISOString() : String(r.parked_at),
  park_until: r.park_until instanceof Date ? r.park_until.toISOString().slice(0, 10) : String(r.park_until).slice(0, 10),
});

export async function listParks(siteId: number | null, status?: string): Promise<Park[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (siteId) { where.push("site_id = ?"); params.push(siteId); }
  if (status) { where.push("status = ?"); params.push(status); }
  return quiet(
    async () => (await rows(seo, `SELECT * FROM learn_park ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY parked_at DESC LIMIT 500`, params)).map(toPark),
    [],
  );
}
export async function getPark(id: number): Promise<Park | null> {
  const [r] = await quiet(() => rows(seo, "SELECT * FROM learn_park WHERE id = ?", [id]), [] as any[]);
  return r ? toPark(r) : null;
}
export async function insertPark(p: { site_id: number; city: string; topic: string; reason: string; change_ids: string[]; park_until: string }) {
  const r = await exec(
    seo,
    "INSERT INTO learn_park (site_id, city, topic, reason, change_ids, park_until) VALUES (?, ?, ?, ?, ?, ?)",
    [p.site_id, p.city, p.topic, p.reason.slice(0, 500), JSON.stringify(p.change_ids), p.park_until],
  );
  return r.insertId;
}
export async function unpark(id: number, by: string): Promise<boolean> {
  const r = await exec(seo, "UPDATE learn_park SET status = 'unparked', unparked_by = ?, unparked_at = NOW(3) WHERE id = ? AND status = 'parked'", [by, id]);
  return r.affectedRows > 0;
}
export async function expireParks(today: string): Promise<number> {
  return quiet(async () => (await exec(seo, "UPDATE learn_park SET status = 'expired' WHERE status = 'parked' AND park_until < ?", [today])).affectedRows, 0);
}

// ── Reports ──────────────────────────────────────────────────────────

export async function saveReport(siteId: number, weekOf: string, report: unknown, by: string) {
  await exec(
    seo,
    `INSERT INTO learn_report (site_id, week_of, report, built_by) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE report = VALUES(report), built_by = VALUES(built_by), built_at = NOW(3)`,
    [siteId, weekOf, JSON.stringify(report), by],
  );
}
export async function getReport(siteId: number, weekOf: string): Promise<{ report: any; built_at: string; mailed_at: string | null; mailed_to: string | null } | null> {
  const [r] = await quiet(() => rows(seo, "SELECT report, built_at, mailed_at, mailed_to FROM learn_report WHERE site_id = ? AND week_of = ?", [siteId, weekOf]), [] as any[]);
  return r ? { report: parse(r.report), built_at: String(r.built_at), mailed_at: r.mailed_at ? String(r.mailed_at) : null, mailed_to: r.mailed_to ?? null } : null;
}
export async function reportWeeks(siteId: number): Promise<string[]> {
  const list = await quiet(() => rows(seo, "SELECT DATE_FORMAT(week_of, '%Y-%m-%d') AS w FROM learn_report WHERE site_id = ? ORDER BY week_of DESC LIMIT 26", [siteId]), [] as any[]);
  return list.map((r) => String(r.w));
}
export async function markMailed(siteId: number, weekOf: string, to: string) {
  await exec(seo, "UPDATE learn_report SET mailed_to = ?, mailed_at = NOW(3) WHERE site_id = ? AND week_of = ?", [to.slice(0, 500), siteId, weekOf]);
}

// ── Posted items (seo_agent) ─────────────────────────────────────────

export interface PostedItem {
  id: number;
  city_key: string;
  city_label: string;
  channel: string;
  topic: string;
  posted_day: string;
}
export async function socialPosted(fromDay: string, toDayEx: string): Promise<PostedItem[]> {
  return quiet(
    () =>
      rows<PostedItem>(
        seo,
        `SELECT id, city_key, city_label, channel, topic, DATE_FORMAT(posted_at, '%Y-%m-%d') AS posted_day FROM social_post
          WHERE status = 'posted' AND posted_at >= ? AND posted_at < ?`,
        [fromDay, toDayEx],
      ),
    [],
  );
}
export async function communityPosted(fromDay: string, toDayEx: string): Promise<PostedItem[]> {
  return quiet(
    () =>
      rows<PostedItem>(
        seo,
        `SELECT id, city_key, city_label, site AS channel, title AS topic, DATE_FORMAT(posted_at, '%Y-%m-%d') AS posted_day FROM community_thread
          WHERE status = 'posted' AND posted_at >= ? AND posted_at < ?`,
        [fromDay, toDayEx],
      ),
    [],
  );
}
/** Published GBP posts (approved gbp_post approvals). `city` is the n_master_cities name the post was drafted for. */
export async function gbpPosted(fromDay: string, toDayEx: string): Promise<Array<{ id: string; city: string | null; topic: string | null; posted_day: string; title: string }>> {
  return quiet(
    () =>
      rows(
        seo,
        `SELECT id, title, JSON_UNQUOTE(JSON_EXTRACT(original_content, '$.city')) AS city,
                JSON_UNQUOTE(JSON_EXTRACT(original_content, '$.topic')) AS topic,
                DATE_FORMAT(actioned_at, '%Y-%m-%d') AS posted_day
           FROM approvals WHERE type = 'gbp_post' AND status = 'approved' AND actioned_at >= ? AND actioned_at < ?`,
        [fromDay, toDayEx],
      ),
    [] as any[],
  );
}

// ── lifecirclefamily (read only) ─────────────────────────────────────

/** Website form arrivals with the page they came from, and whether the lead became qualified. */
export async function formsBetween(fromDay: string, toDayEx: string): Promise<Array<{ day: string; page_url: string; qualified: number }>> {
  return quiet(
    () =>
      rows(
        lc,
        `SELECT DATE_FORMAT(i.received_at, '%Y-%m-%d') AS day, JSON_UNQUOTE(JSON_EXTRACT(i.payload, '$.page_url')) AS page_url,
                CASE WHEN u.lead_status = 1 THEN 1 ELSE 0 END AS qualified
           FROM n_pca_intake i
           LEFT JOIN n_user u ON u.id = i.lead_user_id
          WHERE i.source = 'website' AND i.result <> 'junk' AND i.received_at >= ? AND i.received_at < ?
            AND JSON_EXTRACT(i.payload, '$.page_url') IS NOT NULL`,
        [fromDay, toDayEx],
      ),
    [] as any[],
  );
}

/** Call + WhatsApp taps per page and day (website plugin, server migration 20261229001). Empty until that table exists. */
export async function tapsBetween(fromDay: string, toDayEx: string): Promise<Array<{ day: string; path: string; taps: number }>> {
  return quiet(
    () =>
      rows(
        lc,
        `SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, path, SUM(call_taps + wa_taps) AS taps
           FROM n_site_page_stat WHERE day >= ? AND day < ? GROUP BY day, path`,
        [fromDay, toDayEx],
      ),
    [] as any[],
  );
}

/** Enquiries and qualified leads per post / answer id, from utm_content <prefix><id>. */
export async function enquiriesWithQualified(ids: number[], prefix: "sp" | "cf"): Promise<Map<number, { n: number; q: number }>> {
  const out = new Map<number, { n: number; q: number }>();
  if (!ids.length) return out;
  const list = await quiet(
    () =>
      rows(
        lc,
        `SELECT JSON_UNQUOTE(JSON_EXTRACT(i.utm, '$.utm_content')) AS c, COUNT(*) AS n, SUM(CASE WHEN u.lead_status = 1 THEN 1 ELSE 0 END) AS q
           FROM n_pca_intake i LEFT JOIN n_user u ON u.id = i.lead_user_id
          WHERE i.utm IS NOT NULL AND JSON_UNQUOTE(JSON_EXTRACT(i.utm, '$.utm_content')) IN (?)
          GROUP BY c`,
        [ids.map((id) => `${prefix}${id}`)],
      ),
    [] as any[],
  );
  for (const r of list) {
    const id = Number(String(r.c).slice(prefix.length));
    if (id) out.set(id, { n: Number(r.n) || 0, q: Number(r.q) || 0 });
  }
  return out;
}

/** Client leads per day × service city × source name (same filter as the City Lead Target board). */
export async function leadsBySource(fromDay: string, toDayEx: string): Promise<Array<{ day: string; city: string; source: string | null; leads: number; qualified: number }>> {
  return quiet(
    () =>
      rows(
        lc,
        `SELECT DATE_FORMAT(u.created_on, '%Y-%m-%d') AS day, TRIM(c.name) AS city, s.name AS source,
                COUNT(*) AS leads, SUM(CASE WHEN u.lead_status = 1 THEN 1 ELSE 0 END) AS qualified
           FROM n_user u
           JOIN n_master_cities c ON c.id = u.user_service_city
           LEFT JOIN n_master_user_source s ON s.id = u.user_source
          WHERE u.user_type_id = 1 AND (u.status IS NULL OR u.status <> 3)
            AND u.created_on >= ? AND u.created_on < ?
            AND ${NOT_CAREGIVER_ACCOUNT}
          GROUP BY day, c.name, s.name`,
        [fromDay, toDayEx],
      ),
    [] as any[],
  );
}

/** GBP calls per day and city (n_gbp_daily through n_gbp_city_map). Empty until the L5 tables exist. */
export async function gbpCalls(fromDay: string, toDayEx: string): Promise<Array<{ day: string; city: string; calls: number }>> {
  return quiet(
    () =>
      rows(
        lc,
        `SELECT DATE_FORMAT(d.day, '%Y-%m-%d') AS day, TRIM(c.name) AS city, SUM(d.calls) AS calls
           FROM n_gbp_daily d
           JOIN n_gbp_city_map m ON m.location_name = d.location_name
           JOIN n_master_cities c ON c.id = m.city_id
          WHERE d.day >= ? AND d.day < ?
          GROUP BY d.day, c.name`,
        [fromDay, toDayEx],
      ),
    [] as any[],
  );
}
