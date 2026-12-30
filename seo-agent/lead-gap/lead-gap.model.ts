/**
 * SEO pointed at lead gaps (L6) — SQL.
 *
 *  - seo_agent schema (`pool`): keyword tags, target keywords, brand facts, merge tasks, URL events
 *    for the cooldown. Columns/tables from migrations/006_lead_gap.sql; every read and write here
 *    survives that SQL not being run yet (ER_BAD_FIELD_ERROR / ER_NO_SUCH_TABLE → the old behaviour).
 *  - lifecirclefamily (`pulsePool`): qualified leads per city (same filter as the City Lead Target
 *    board, lifecircle-hp-backend app/lead-targets/model.js), open cities, services, price bands.
 *    Read only.
 */
import { randomUUID } from "node:crypto";
import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../../db.js";
import pulsePool from "../../db-pulse.js";
import { logger } from "../utils/logger.js";
import {
  autoTags,
  buildGaps,
  cooldownBlocks,
  COOLDOWN_DAYS,
  DEFAULT_GROUPS,
  DEFAULT_TARGET,
  GAP_WINDOW_DAYS,
  INTENTS,
  prefillFacts,
  type BrandFacts,
  type CityGap,
  type LeadGroup,
  type UrlEvent,
} from "./lead-gap.rules.js";

type Db = Pick<typeof pool, "query">;
let seo: Db = pool;
let lc: Db = pulsePool;
/** Tests swap the pools for fakes. */
export function useDbs(fakeSeo: Db, fakeLc: Db) {
  seo = fakeSeo;
  lc = fakeLc;
  gapCache = null;
  citiesCache = null;
}

const rows = async <T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T[]> =>
  (await db.query<RowDataPacket[]>(sql, params))[0] as unknown as T[];
const exec = async (db: Db, sql: string, params: unknown[] = []) => (await db.query<ResultSetHeader>(sql, params))[0];

/** The 006 SQL hasn't run: a missing column or table. */
export const notInstalled = (err: any) => err?.code === "ER_BAD_FIELD_ERROR" || err?.code === "ER_NO_SUCH_TABLE";

const IST_NOW = "CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30')";
const NOT_CAREGIVER_ACCOUNT = `(
  (COALESCE(u.hp_unique_id, '') = '' AND COALESCE(u.firebaseuser_id_hp, '') = '')
  OR EXISTS (SELECT 1 FROM n_bookings ob WHERE ob.usr_id = u.id))`;

// ── Lead gaps (lifecirclefamily, read only) ──────────────────────────

let citiesCache: { at: number; value: Array<{ id: number; name: string }> } | null = null;
export async function openCities(): Promise<Array<{ id: number; name: string }>> {
  if (citiesCache && Date.now() - citiesCache.at < 3_600_000) return citiesCache.value;
  const value = await rows<{ id: number; name: string }>(
    lc,
    "SELECT id, TRIM(name) AS name FROM n_master_cities WHERE status <> 4 ORDER BY id",
  );
  citiesCache = { at: Date.now(), value };
  return value;
}

async function targetGroups(): Promise<{ groups: LeadGroup[]; defaultTarget: number }> {
  try {
    const [r] = await rows(lc, "SELECT setting_value FROM n_app_settings WHERE setting_key = 'lead_targets_config' LIMIT 1");
    if (!r?.setting_value) return { groups: DEFAULT_GROUPS, defaultTarget: DEFAULT_TARGET };
    const cfg = JSON.parse(r.setting_value);
    const groups = Array.isArray(cfg.groups)
      ? cfg.groups.filter((g: any) => g?.key && Array.isArray(g.cities) && Number(g.target) > 0)
      : DEFAULT_GROUPS;
    const dt = Number(cfg.default_target) > 0 ? Number(cfg.default_target) : DEFAULT_TARGET;
    return { groups, defaultTarget: dt };
  } catch {
    return { groups: DEFAULT_GROUPS, defaultTarget: DEFAULT_TARGET };
  }
}

let gapCache: { at: number; value: CityGap[] } | null = null;
/**
 * Each lead group's gap over the last 28 full IST days (today excluded). Cached 1 hour.
 * Null when lifecirclefamily can't be read: callers then leave the ranking unchanged.
 */
export async function leadGaps(): Promise<CityGap[] | null> {
  if (gapCache && Date.now() - gapCache.at < 3_600_000) return gapCache.value;
  try {
    const cities = await openCities();
    const counts = await rows<{ city: string; n: number }>(
      lc,
      `SELECT TRIM(c.name) AS city, COUNT(*) AS n
         FROM n_user u
         JOIN n_master_cities c ON c.id = u.user_service_city
        WHERE u.user_type_id = 1
          AND (u.status IS NULL OR u.status <> 3)
          AND u.lead_status = 1
          AND u.created_on >= DATE(${IST_NOW}) - INTERVAL ? DAY
          AND u.created_on <  DATE(${IST_NOW})
          AND ${NOT_CAREGIVER_ACCOUNT}
        GROUP BY c.name`,
      [GAP_WINDOW_DAYS],
    );
    const { groups, defaultTarget } = await targetGroups();
    const value = buildGaps(
      cities.map((c) => c.name),
      Object.fromEntries(counts.map((r) => [r.city, Number(r.n)])),
      groups,
      defaultTarget,
    );
    gapCache = { at: Date.now(), value };
    return value;
  } catch (err: any) {
    logger.warn(`[lead-gap] lead gaps unavailable, ranking unchanged: ${err.message}`);
    return null;
  }
}

// ── Keyword tags ─────────────────────────────────────────────────────

/**
 * Re-tags a site's keywords (all, or only `keywordTexts`). Writes only rows whose tags changed;
 * manual values are kept. Returns the number of rows changed, or -1 when 006 isn't installed.
 */
export async function tagKeywords(siteId: number, keywordTexts?: string[]): Promise<number> {
  try {
    const only = keywordTexts?.map((k) => k.trim().toLowerCase()).filter(Boolean);
    if (only && !only.length) return 0;
    const kws = await rows(
      seo,
      `SELECT id, keyword, city, intent, intended_page_url, city_manual, intent_manual, page_manual
         FROM keywords WHERE site_id = ? ${only ? "AND LOWER(keyword) IN (?)" : ""}`,
      only ? [siteId, only] : [siteId],
    );
    if (!kws.length) return 0;
    const pages = await rows<{ keyword_id: string; url: string; impressions: number }>(
      seo,
      `SELECT pk.keyword_id, p.url, pk.impressions
         FROM page_keywords pk JOIN pages p ON p.id = pk.page_id
        WHERE pk.site_id = ? AND pk.impressions > 0 ${only ? "AND pk.keyword_id IN (?)" : ""}`,
      only ? [siteId, kws.map((k) => k.id)] : [siteId],
    );
    const byKw = new Map<string, Array<{ url: string; impressions: number }>>();
    for (const p of pages) {
      const list = byKw.get(p.keyword_id) ?? [];
      list.push({ url: p.url, impressions: Number(p.impressions) || 0 });
      byKw.set(p.keyword_id, list);
    }
    const open = (await openCities().catch(() => [])).map((c) => c.name);
    let changed = 0;
    for (const k of kws) {
      const t = autoTags(k, byKw.get(k.id) ?? [], open);
      if (t.city === k.city && t.intent === k.intent && t.intended_page_url === k.intended_page_url) continue;
      await exec(seo, "UPDATE keywords SET city = ?, intent = ?, intended_page_url = ? WHERE id = ?", [
        t.city,
        t.intent,
        t.intended_page_url,
        k.id,
      ]);
      changed++;
    }
    return changed;
  } catch (err: any) {
    if (notInstalled(err)) return -1;
    throw err;
  }
}

/** Keyword text → its city (tags), for weighting. Empty when 006 isn't installed. */
export async function keywordCities(siteId: number): Promise<Map<string, string | null>> {
  try {
    const r = await rows<{ keyword: string; city: string | null }>(seo, "SELECT keyword, city FROM keywords WHERE site_id = ?", [siteId]);
    return new Map(r.map((x) => [x.keyword.toLowerCase(), x.city]));
  } catch (err: any) {
    if (notInstalled(err)) return new Map();
    throw err;
  }
}

/**
 * A person sets a tag on Site Keywords. A value marks the tag manual; `null` with `auto: true`
 * hands it back to the automatic tagger. Returns false when the keyword doesn't exist.
 */
export async function setKeywordTags(
  id: string,
  input: { city?: string | null; intent?: string | null; intended_page_url?: string | null; auto?: Array<"city" | "intent" | "page"> },
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const auto = new Set(input.auto ?? []);
  if (auto.has("city")) sets.push("city_manual = 0");
  else if (input.city !== undefined) {
    sets.push("city = ?", "city_manual = 1");
    params.push(input.city ? String(input.city).trim().slice(0, 60) : null);
  }
  if (auto.has("intent")) sets.push("intent_manual = 0");
  else if (input.intent !== undefined) {
    if (input.intent !== null && !INTENTS.includes(input.intent as any)) throw new Error("bad intent");
    sets.push("intent = ?", "intent_manual = 1");
    params.push(input.intent);
  }
  if (auto.has("page")) sets.push("page_manual = 0");
  else if (input.intended_page_url !== undefined) {
    sets.push("intended_page_url = ?", "page_manual = 1");
    params.push(input.intended_page_url ? String(input.intended_page_url).trim().slice(0, 1000) : null);
  }
  if (!sets.length) return true;
  const r = await exec(seo, `UPDATE keywords SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  if (!r.affectedRows) return false;
  if (auto.size) {
    const [k] = await rows(seo, "SELECT site_id, keyword FROM keywords WHERE id = ?", [id]);
    if (k) await tagKeywords(k.site_id, [k.keyword]);
  }
  return true;
}

/**
 * Config target keywords → tracked keywords (source = target). New ones are inserted; existing
 * ones are marked target. Returns { added, marked } or null when 006 isn't installed.
 */
export async function syncTargetKeywords(siteId: number): Promise<{ added: number; marked: number } | null> {
  try {
    const cfg = await rows<{ target_keywords: any }>(seo, "SELECT target_keywords FROM keywords_config WHERE site_id = ?", [siteId]);
    const list = [
      ...new Set(
        cfg
          .flatMap((c) => (typeof c.target_keywords === "string" ? JSON.parse(c.target_keywords) : c.target_keywords) ?? [])
          .map((k: unknown) => String(k ?? "").trim().toLowerCase())
          .filter((k: string) => k && k.length <= 512),
      ),
    ] as string[];
    if (!list.length) return { added: 0, marked: 0 };
    const existing = await rows<{ keyword: string; source: string }>(
      seo,
      "SELECT LOWER(keyword) AS keyword, source FROM keywords WHERE site_id = ? AND LOWER(keyword) IN (?)",
      [siteId, list],
    );
    const have = new Map(existing.map((e) => [e.keyword, e.source]));
    const toMark = list.filter((k) => have.has(k) && have.get(k) !== "target");
    const toAdd = list.filter((k) => !have.has(k));
    if (toMark.length) {
      await exec(seo, "UPDATE keywords SET source = 'target' WHERE site_id = ? AND LOWER(keyword) IN (?)", [siteId, toMark]);
    }
    for (const k of toAdd) {
      await exec(seo, "INSERT IGNORE INTO keywords (id, site_id, is_new, keyword, source) VALUES (?, ?, 1, ?, 'target')", [
        randomUUID(),
        siteId,
        k,
      ]);
    }
    if (toAdd.length || toMark.length) await tagKeywords(siteId, [...toAdd, ...toMark]);
    return { added: toAdd.length, marked: toMark.length };
  } catch (err: any) {
    if (notInstalled(err)) return null;
    throw err;
  }
}

/** Trend watch (L7t) "Add to keywords": tracked like the rest, source = trend. null = 006 not run. */
export async function addTrendKeyword(siteId: number, keyword: string): Promise<"added" | "exists" | null> {
  const k = keyword.trim().toLowerCase().slice(0, 512);
  try {
    const have = await rows(seo, "SELECT 1 FROM keywords WHERE site_id = ? AND LOWER(keyword) = ? LIMIT 1", [siteId, k]);
    if (have.length) return "exists";
    await exec(seo, "INSERT IGNORE INTO keywords (id, site_id, is_new, keyword, source) VALUES (?, ?, 1, ?, 'trend')", [randomUUID(), siteId, k]);
    await tagKeywords(siteId, [k]);
    return "added";
  } catch (err: any) {
    if (notInstalled(err)) return null;
    throw err;
  }
}

// ── Cooldown: URL events ─────────────────────────────────────────────

/**
 * Every change that blocks a URL: waiting approvals / page contents / merge tasks, and changes
 * that went live in the last 60 days (change_impact, approved approvals, done merges).
 */
export async function urlEvents(siteId: number): Promise<UrlEvent[]> {
  const out: UrlEvent[] = [];
  const safe = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err: any) {
      if (!notInstalled(err)) throw err;
    }
  };
  await safe(async () => {
    const r = await rows(
      seo,
      `SELECT type, status, COALESCE(actioned_at, created_at) AS at,
              JSON_UNQUOTE(JSON_EXTRACT(original_content, '$.url')) AS url,
              JSON_EXTRACT(suggested_content, '$.competing_urls') AS competing
         FROM approvals
        WHERE site_id = ? AND type IN ('meta_rewrite', 'canonical')
          AND (status = 'pending' OR (status = 'approved' AND actioned_at >= NOW() - INTERVAL ? DAY))`,
      [siteId, COOLDOWN_DAYS],
    );
    for (const a of r) {
      const state = a.status === "pending" ? "pending" : "done";
      let competing: string[] = [];
      try {
        competing = typeof a.competing === "string" ? JSON.parse(a.competing) : a.competing ?? [];
      } catch {
        competing = [];
      }
      for (const url of [a.url, ...(Array.isArray(competing) ? competing : [])]) {
        if (url) out.push({ url, kind: a.type, state, at: a.at });
      }
    }
  });
  await safe(async () => {
    const r = await rows(seo, "SELECT url, created_at AS at FROM page_content WHERE site_id = ? AND status IN (1, 11)", [siteId]);
    for (const p of r) if (p.url) out.push({ url: p.url, kind: "refresh", state: "pending", at: p.at });
  });
  await safe(async () => {
    const r = await rows(
      seo,
      "SELECT url, change_type, changed_at AS at FROM change_impact WHERE site_id = ? AND changed_at >= NOW() - INTERVAL ? DAY",
      [siteId, COOLDOWN_DAYS],
    );
    for (const c of r) out.push({ url: c.url, kind: c.change_type, state: "done", at: c.at });
  });
  await safe(async () => {
    const r = await rows(
      seo,
      `SELECT from_url, to_url, status, COALESCE(done_at, created_at) AS at FROM merge_tasks
        WHERE site_id = ? AND (status = 'open' OR (status = 'done' AND done_at >= NOW() - INTERVAL ? DAY))`,
      [siteId, COOLDOWN_DAYS],
    );
    for (const m of r) {
      const state = m.status === "open" ? "pending" : "done";
      out.push({ url: m.from_url, kind: "merge", state, at: m.at }, { url: m.to_url, kind: "merge", state, at: m.at });
    }
  });
  return out;
}

/** URL (normalised) → why no other change may be made to it now. */
export async function getUrlChangeBlocks(siteId: number): Promise<Map<string, string>> {
  return cooldownBlocks(await urlEvents(siteId));
}

// ── Brand facts ──────────────────────────────────────────────────────

export interface FactsVersion {
  version: number;
  facts: BrandFacts;
  note: string | null;
  saved_by: string | null;
  saved_at: string;
}

const parseFacts = (r: any): FactsVersion => ({
  version: Number(r.version),
  facts: typeof r.facts === "string" ? JSON.parse(r.facts) : r.facts,
  note: r.note ?? null,
  saved_by: r.saved_by ?? null,
  saved_at: r.saved_at instanceof Date ? r.saved_at.toISOString() : String(r.saved_at),
});

/** The live (latest) facts, or null when none saved / 006 not installed. */
export async function latestFacts(siteId: number): Promise<FactsVersion | null> {
  try {
    const [r] = await rows(seo, "SELECT * FROM brand_facts WHERE site_id = ? ORDER BY version DESC LIMIT 1", [siteId]);
    return r ? parseFacts(r) : null;
  } catch (err: any) {
    if (notInstalled(err)) return null;
    throw err;
  }
}

export async function factsHistory(siteId: number, limit = 20): Promise<FactsVersion[]> {
  try {
    const r = await rows(seo, "SELECT * FROM brand_facts WHERE site_id = ? ORDER BY version DESC LIMIT ?", [siteId, limit]);
    return r.map(parseFacts);
  } catch (err: any) {
    if (notInstalled(err)) return [];
    throw err;
  }
}

/** Saves a new version (never overwrites). Retries once on a version race. */
export async function saveFacts(siteId: number, facts: BrandFacts, savedBy: string, note?: string | null): Promise<number> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [m] = await rows(seo, "SELECT COALESCE(MAX(version), 0) AS v FROM brand_facts WHERE site_id = ?", [siteId]);
    const version = Number(m?.v ?? 0) + 1;
    try {
      await exec(seo, "INSERT INTO brand_facts (site_id, version, facts, note, saved_by) VALUES (?, ?, ?, ?, ?)", [
        siteId,
        version,
        JSON.stringify(facts),
        note ? String(note).slice(0, 255) : null,
        savedBy,
      ]);
      return version;
    } catch (err: any) {
      if (err?.code !== "ER_DUP_ENTRY" || attempt) throw err;
    }
  }
  throw new Error("unreachable");
}

/** A first draft from our data (open cities, services, price bands); founded year and counts left blank. */
export async function prefill(siteId: number): Promise<BrandFacts> {
  const [site] = await rows(seo, "SELECT brand_name FROM sites_config WHERE site_id = ? LIMIT 1", [siteId]);
  const cities = await openCities();
  const rates = await rows(
    lc,
    `SELECT sc.city_id, s.name AS service, sc.unit,
            sc.rate - ROUND(sc.rate * COALESCE(sc.base_discount_percentage, 0) / 100, 2) AS final
       FROM n_service_city sc
       JOIN n_master_services s ON s.id = sc.service_id
      WHERE sc.status = 2 AND s.status = 2`,
  );
  const services = [...new Set(rates.map((r) => String(r.service)))].sort();
  return prefillFacts({ brand_name: site?.brand_name || "Life Circle", cities, rates, services });
}

// ── Merge tasks ──────────────────────────────────────────────────────

export interface MergeTask {
  id: string;
  site_id: number;
  keyword: string | null;
  from_url: string;
  to_url: string;
  opportunity_id: string | null;
  status: "open" | "done" | "cancelled";
  note: string | null;
  created_by: string | null;
  created_at: string;
  done_by: string | null;
  done_at: string | null;
}

export async function createMergeTask(t: {
  site_id: number;
  keyword: string | null;
  from_url: string;
  to_url: string;
  opportunity_id: string | null;
  created_by: string;
}): Promise<string> {
  const id = randomUUID();
  await exec(
    seo,
    "INSERT INTO merge_tasks (id, site_id, keyword, from_url, to_url, opportunity_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, t.site_id, t.keyword, t.from_url, t.to_url, t.opportunity_id, t.created_by],
  );
  return id;
}

export async function listMergeTasks(siteId: number | null, status?: string): Promise<MergeTask[] | null> {
  try {
    const where: string[] = [];
    const params: unknown[] = [];
    if (siteId) {
      where.push("site_id = ?");
      params.push(siteId);
    }
    if (status) {
      where.push("status = ?");
      params.push(status);
    }
    return await rows<MergeTask>(
      seo,
      `SELECT * FROM merge_tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY status = 'open' DESC, created_at DESC LIMIT 200`,
      params,
    );
  } catch (err: any) {
    if (notInstalled(err)) return null;
    throw err;
  }
}

export async function getMergeTask(id: string): Promise<MergeTask | null> {
  const [r] = await rows<MergeTask>(seo, "SELECT * FROM merge_tasks WHERE id = ?", [id]);
  return r ?? null;
}

/** open → done / cancelled, once. False when it wasn't open. */
export async function closeMergeTask(id: string, status: "done" | "cancelled", by: string, note?: string | null): Promise<boolean> {
  const r = await exec(
    seo,
    "UPDATE merge_tasks SET status = ?, done_by = ?, done_at = NOW(3), note = COALESCE(?, note) WHERE id = ? AND status = 'open'",
    [status, by, note ? String(note).slice(0, 500) : null, id],
  );
  return r.affectedRows > 0;
}

// ── Competing pages ──────────────────────────────────────────────────

/** Open competing-pages items (opportunity type consolidate_pages, not yet resolved). */
export async function openCompeting(siteId: number): Promise<any[]> {
  const r = await rows(
    seo,
    `SELECT id, site_id, priority, topic, description, reasoning, opportunity_details, status, created_at
       FROM opportunities
      WHERE site_id = ? AND opportunity_type = 'consolidate_pages' AND status IN ('planned', 'pending', 'generated')
      ORDER BY priority ASC, created_at DESC
      LIMIT 200`,
    [siteId],
  );
  return r.map((o) => ({
    ...o,
    opportunity_details: typeof o.opportunity_details === "string" ? JSON.parse(o.opportunity_details) : o.opportunity_details,
  }));
}

/** Marks a competing-pages item resolved with the action taken, once. False when already resolved. */
export async function resolveCompeting(id: string, action: string, by: string, detail: Record<string, unknown>): Promise<boolean> {
  const r = await exec(
    seo,
    `UPDATE opportunities
        SET status = 'completed', actioned_by = ?, actioned_at = NOW(3),
            opportunity_details = JSON_SET(COALESCE(opportunity_details, JSON_OBJECT()), '$.resolution', CAST(? AS JSON))
      WHERE id = ? AND opportunity_type = 'consolidate_pages' AND status IN ('planned', 'pending', 'generated')`,
    [by, JSON.stringify({ action, by, ...detail }), id],
  );
  return r.affectedRows > 0;
}

/** Sets the intended page on the keyword (by text) as a manual value. False when the keyword isn't tracked. */
export async function setIntendedByKeyword(siteId: number, keyword: string, url: string): Promise<boolean> {
  const r = await exec(
    seo,
    "UPDATE keywords SET intended_page_url = ?, page_manual = 1 WHERE site_id = ? AND LOWER(keyword) = ?",
    [url.slice(0, 1000), siteId, keyword.trim().toLowerCase()],
  );
  return r.affectedRows > 0;
}
