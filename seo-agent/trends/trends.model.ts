/**
 * Trend watch (L7t) — storage in the seo_agent schema (migrations/007_trend_watch.sql).
 * Every read returns an empty result / null when the tables are not installed yet.
 */
import { createHash } from "node:crypto";
import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../../db.js";
import type { CalendarRow, Item, Topic } from "./trends.rules.js";

type Db = Pick<typeof pool, "query">;
let db: Db = pool;
/** Tests swap the pool for a fake. */
export function useDb(fake: Db) {
  db = fake;
}

export const notInstalled = (err: any) => err?.code === "ER_NO_SUCH_TABLE" || err?.code === "ER_BAD_FIELD_ERROR";
async function rows<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  const [r] = await db.query<RowDataPacket[]>(sql, params);
  return r as T[];
}
async function exec(sql: string, params: unknown[] = []): Promise<ResultSetHeader> {
  const [r] = await db.query<ResultSetHeader>(sql, params);
  return r;
}
const j = (v: unknown) => (v == null ? null : JSON.stringify(v));
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

export async function installed(): Promise<boolean> {
  try {
    await rows("SELECT 1 FROM trend_run LIMIT 1");
    return true;
  } catch (err) {
    if (notInstalled(err)) return false;
    throw err;
  }
}

// ── Watch-list + calendar (logged edits) ─────────────────────────────

export interface TermRow {
  id: number;
  term: string;
  lang: string;
  category: string;
  use_trends: number;
  use_news: number;
  use_community: number;
  active: number;
  updated_by: string | null;
  updated_at: string;
}
export const listTerms = () => rows<TermRow>("SELECT * FROM trend_watch_term ORDER BY active DESC, lang, category, term");
export const listCalendar = () =>
  rows<CalendarRow & { updated_by: string | null }>(
    "SELECT id, name, month_day, DATE_FORMAT(on_date, '%Y-%m-%d') AS on_date, theme, active, updated_by FROM trend_calendar ORDER BY COALESCE(month_day, DATE_FORMAT(on_date, '%m-%d'))",
  );

async function log(entity: string, id: number, action: string, before: unknown, after: unknown, by: string) {
  await exec("INSERT INTO trend_edit_log (entity, entity_id, action, before_json, after_json, edited_by) VALUES (?, ?, ?, ?, ?, ?)", [
    entity,
    id,
    action,
    j(before),
    j(after),
    by,
  ]);
}

const TERM_FIELDS = ["term", "lang", "category", "use_trends", "use_news", "use_community", "active"] as const;
const CAL_FIELDS = ["name", "month_day", "on_date", "theme", "active"] as const;

async function save(table: string, entity: string, fields: readonly string[], id: number | null, data: Record<string, unknown>, by: string) {
  const keys = fields.filter((f) => data[f] !== undefined);
  if (id == null) {
    const r = await exec(
      `INSERT INTO ${table} (${[...keys, "updated_by"].join(", ")}) VALUES (${[...keys, "updated_by"].map(() => "?").join(", ")})`,
      [...keys.map((k) => data[k]), by],
    );
    await log(entity, r.insertId, "add", null, data, by);
    return r.insertId;
  }
  const [before] = await rows(`SELECT * FROM ${table} WHERE id = ?`, [id]);
  if (!before) return 0;
  if (!keys.length) return id;
  await exec(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_by = ? WHERE id = ?`, [...keys.map((k) => data[k]), by, id]);
  await log(entity, id, "edit", Object.fromEntries(keys.map((k) => [k, before[k]])), Object.fromEntries(keys.map((k) => [k, data[k]])), by);
  return id;
}
export const saveTerm = (id: number | null, data: Record<string, unknown>, by: string) => save("trend_watch_term", "term", TERM_FIELDS, id, data, by);
export const saveCalendar = (id: number | null, data: Record<string, unknown>, by: string) => save("trend_calendar", "calendar", CAL_FIELDS, id, data, by);
export const editLog = (limit = 100) =>
  rows("SELECT id, entity, entity_id, action, before_json, after_json, edited_by, DATE_FORMAT(edited_at, '%Y-%m-%d %H:%i') AS edited_at FROM trend_edit_log ORDER BY id DESC LIMIT ?", [limit]);

// ── Runs ─────────────────────────────────────────────────────────────

export async function getRun(week: string) {
  const [r] = await rows("SELECT week_of, status, started_at, finished_at, summary FROM trend_run WHERE DATE_FORMAT(week_of, '%Y-%m-%d') = ?", [week]);
  return r ? { ...r, summary: parse(r.summary) } : null;
}
/** Claims the week; false when a run for it is already going (started under 2 hours ago). */
export async function startRun(week: string, now: string, by: string): Promise<boolean> {
  const [cur] = await rows(
    "SELECT status, started_at > ? - INTERVAL 2 HOUR AS fresh FROM trend_run WHERE week_of = ?",
    [now, week],
  );
  if (cur && cur.status === "running" && Number(cur.fresh)) return false;
  await exec(
    `INSERT INTO trend_run (week_of, status, started_at, started_by) VALUES (?, 'running', ?, ?)
     ON DUPLICATE KEY UPDATE status = 'running', started_at = VALUES(started_at), started_by = VALUES(started_by), finished_at = NULL, summary = NULL`,
    [week, now, by],
  );
  return true;
}
export async function finishRun(week: string, status: string, summary: unknown, now: string) {
  await exec("UPDATE trend_run SET status = ?, summary = ?, finished_at = ? WHERE week_of = ?", [status, j(summary), now, week]);
}
export const listRuns = (limit = 12) =>
  rows(
    "SELECT DATE_FORMAT(week_of, '%Y-%m-%d') AS week_of, status, DATE_FORMAT(finished_at, '%Y-%m-%d %H:%i') AS finished_at, summary FROM trend_run ORDER BY week_of DESC LIMIT ?",
    [limit],
  ).then((r) => r.map((x: any) => ({ ...x, summary: parse(x.summary) })));

// ── Items ────────────────────────────────────────────────────────────

const hash = (s: string) => createHash("sha1").update(s).digest("hex");
export async function clearWeek(week: string) {
  await exec("DELETE FROM trend_item WHERE week_of = ?", [week]);
}
export async function addItems(week: string, items: Item[]) {
  for (let i = 0; i < items.length; i += 200) {
    const chunk = items.slice(i, i + 200);
    await exec(
      `INSERT IGNORE INTO trend_item (week_of, city_key, source, lang, term, title, url, url_hash, snippet, score, published) VALUES ?`,
      [
        chunk.map((x) => [
          week,
          x.city_key,
          x.source,
          x.lang,
          x.term?.slice(0, 120) ?? null,
          x.title.slice(0, 500),
          x.url,
          hash(`${x.url ?? ""}|${x.title}`),
          x.snippet?.slice(0, 400) ?? null,
          x.score,
          x.published,
        ]),
      ],
    );
  }
}
export interface StoredItem extends Item {
  id: number;
}
export const itemsFor = (week: string, cityKey?: string | null) =>
  rows<StoredItem>(
    `SELECT id, city_key, source, lang, term, title, url, snippet, score, DATE_FORMAT(published, '%Y-%m-%d') AS published
       FROM trend_item WHERE week_of = ? ${cityKey == null ? "" : "AND city_key IN ('', ?)"} ORDER BY source, score DESC, id`,
    cityKey == null ? [week] : [week, cityKey],
  );

// ── Briefs + drafts ──────────────────────────────────────────────────

export async function saveBrief(b: {
  week: string;
  key: string;
  label: string;
  scope: string | null;
  topics: Topic[];
  rising: unknown;
  model: string | null;
}) {
  await exec(
    `INSERT INTO trend_brief (week_of, city_key, city_label, trends_scope, topics, rising, model) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE city_label = VALUES(city_label), trends_scope = VALUES(trends_scope), topics = VALUES(topics),
       rising = VALUES(rising), model = VALUES(model), created_at = CURRENT_TIMESTAMP(3)`,
    [b.week, b.key, b.label, b.scope, j(b.topics), j(b.rising), b.model],
  );
}
export interface BriefRow {
  id: number;
  week_of: string;
  city_key: string;
  city_label: string;
  trends_scope: string | null;
  topics: Topic[];
  rising: Array<{ query: string; value: number }> | null;
  model: string | null;
  created_at: string;
}
const BRIEF_COLS = "id, DATE_FORMAT(week_of, '%Y-%m-%d') AS week_of, city_key, city_label, trends_scope, topics, rising, model, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS created_at";
const toBrief = (r: any): BriefRow => ({ ...r, id: Number(r.id), topics: parse(r.topics) ?? [], rising: parse(r.rising) });
export const briefsFor = (week: string) => rows(`SELECT ${BRIEF_COLS} FROM trend_brief WHERE week_of = ? ORDER BY city_label`, [week]).then((r) => r.map(toBrief));
export async function getBrief(id: number): Promise<BriefRow | null> {
  const [r] = await rows(`SELECT ${BRIEF_COLS} FROM trend_brief WHERE id = ?`, [id]);
  return r ? toBrief(r) : null;
}

export async function getDraft(briefId: number, idx: number, kind: string) {
  const [r] = await rows("SELECT * FROM trend_draft WHERE brief_id = ? AND topic_idx = ? AND kind = ?", [briefId, idx, kind]);
  return r ? { ...r, body: parse(r.body) } : null;
}
export async function saveDraft(d: { briefId: number; idx: number; kind: string; refId: string | null; body: unknown; by: string }) {
  await exec(
    `INSERT INTO trend_draft (brief_id, topic_idx, kind, ref_id, body, created_by) VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE ref_id = VALUES(ref_id), body = VALUES(body), created_by = VALUES(created_by), created_at = CURRENT_TIMESTAMP(3)`,
    [d.briefId, d.idx, d.kind, d.refId, j(d.body), d.by],
  );
}
export const draftsFor = (briefIds: number[]) =>
  briefIds.length
    ? rows(
        "SELECT brief_id, topic_idx, kind, ref_id, body, created_by, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS created_at FROM trend_draft WHERE brief_id IN (?) ORDER BY id",
        [briefIds],
      ).then((r) => r.map((x: any) => ({ ...x, brief_id: Number(x.brief_id), body: parse(x.body) })))
    : Promise.resolve([]);

// ── Spend ────────────────────────────────────────────────────────────

export async function spentThisMonth(month: string): Promise<{ total: number; by: Array<{ source: string; calls: number; cost_inr: number }> }> {
  const by = (await rows("SELECT source, calls, cost_inr FROM trend_spend WHERE month = ?", [month])).map((r: any) => ({
    source: r.source,
    calls: Number(r.calls),
    cost_inr: Number(r.cost_inr),
  }));
  return { total: by.reduce((s, r) => s + r.cost_inr, 0), by };
}
export async function addSpend(month: string, source: string, inr: number) {
  await exec(
    `INSERT INTO trend_spend (month, source, calls, cost_inr) VALUES (?, ?, 1, ?)
     ON DUPLICATE KEY UPDATE calls = calls + 1, cost_inr = cost_inr + VALUES(cost_inr)`,
    [month, source, Math.max(0, inr)],
  );
}

// ── Site + keywords ──────────────────────────────────────────────────

export async function siteDomain(siteId: number): Promise<string | null> {
  const [r] = await rows<{ domain: string }>("SELECT domain FROM sites_config WHERE site_id = ? LIMIT 1", [siteId]);
  if (!r?.domain) return null;
  const d = String(r.domain).trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(d) ? d : `https://${d}`;
}
