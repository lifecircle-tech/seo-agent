/**
 * SEO insight packs (L6c) — the seo-agent side. hp-backend's nightly job `seo_insights_build`
 * writes n_seo_insight_pack (lifecirclefamily, db/20261229b-seo-insights.sql); this reads only that
 * table, read-only through pulsePool, and picks the pack for a page or a Google post.
 *
 * Choice: the page's city (from URL / keywords / title) and condition (the pack's match words),
 * then the first pack that exists with text: city + condition → city, all → India + condition →
 * India, all. Never throws: no pack → a line that forbids stating numbers about families.
 */
import { RowDataPacket } from "mysql2/promise";
import pulsePool from "../../db-pulse.js";
import { logger } from "../utils/logger.js";
import { tagCity } from "./lead-gap.rules.js";
import { openCities } from "./lead-gap.model.js";

export const NO_PACK = "No insight pack is available for this page. Do not state any numbers or shares about the families we support.";

export interface PackRow {
  city_id: number;
  cond: string;
  city_name: string;
  match_words: string;
  prompt_text: string;
}

type Db = Pick<typeof pulsePool, "query">;
let db: Db = pulsePool;
let cache: { at: number; rows: PackRow[] } | null = null;
/** Tests swap the pool for a fake. */
export function useDb(fake: Db) {
  db = fake;
  cache = null;
}

async function packs(): Promise<PackRow[]> {
  if (cache && Date.now() - cache.at < 3_600_000) return cache.rows;
  try {
    const [rows] = await db.query<RowDataPacket[]>(
      "SELECT city_id, cond, city_name, match_words, prompt_text FROM n_seo_insight_pack WHERE prompt_text <> ''",
    );
    cache = { at: Date.now(), rows: rows.map((r) => ({ ...r, city_id: Number(r.city_id) }) as PackRow) };
  } catch (err: any) {
    if (err?.code !== "ER_NO_SUCH_TABLE") logger.warn(`[insights] packs unavailable: ${err.message}`);
    cache = { at: Date.now(), rows: [] };
  }
  return cache.rows;
}

const words = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9']+/g, " ").trim()} `;

/** Pure: the pack to use, from the rows, the hint text and the page's city name (or null). */
export function choosePack(rows: PackRow[], hints: string, city: string | null): PackRow | null {
  const text = words(hints);
  const conds = new Map<string, number>();
  for (const r of rows) {
    if (r.cond === "all" || conds.has(r.cond)) continue;
    const hit = r.match_words.split("|").map((w) => words(w).trim()).filter(Boolean).find((w) => text.includes(` ${w}`));
    if (hit) conds.set(r.cond, text.indexOf(` ${hit}`));
  }
  // The condition named first in the hints wins
  const cond = [...conds.entries()].sort((a, b) => a[1] - b[1])[0]?.[0] ?? null;
  const cityRows = city ? rows.filter((r) => r.city_id !== 0 && r.city_name.toLowerCase() === city.toLowerCase()) : [];
  const india = rows.filter((r) => r.city_id === 0);
  const order: Array<PackRow | undefined> = [
    cond ? cityRows.find((r) => r.cond === cond) : undefined,
    cityRows.find((r) => r.cond === "all"),
    cond ? india.find((r) => r.cond === cond) : undefined,
    india.find((r) => r.cond === "all"),
  ];
  return order.find(Boolean) ?? null;
}

/** The INSIGHT PACK block for a draft. `hints`: URL, title, keywords, topic. */
export async function insightPackFor(hints: Array<string | null | undefined>, cityName?: string | null): Promise<string> {
  try {
    const rows = await packs();
    if (!rows.length) return NO_PACK;
    const text = hints.map((h) => String(h ?? "").replace(/[/_-]+/g, " ")).join(" ");
    let city = cityName ?? null;
    if (!city) {
      const open = (await openCities().catch(() => [])).map((c) => c.name);
      city = hints.map((h) => tagCity(String(h ?? "").replace(/[/_-]+/g, " "), open)).find(Boolean) ?? null;
    }
    return choosePack(rows, text, city)?.prompt_text || NO_PACK;
  } catch (err: any) {
    logger.warn(`[insights] pack choice failed: ${err.message}`);
    return NO_PACK;
  }
}
