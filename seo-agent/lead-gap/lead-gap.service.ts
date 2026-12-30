/**
 * SEO pointed at lead gaps (L6) — helpers the orchestrators call.
 */
import { logger } from "../utils/logger.js";
import { factsText, tagCity } from "./lead-gap.rules.js";
import { latestFacts, openCities } from "./lead-gap.model.js";
import { randomUUID } from "node:crypto";
import { RowDataPacket } from "mysql2/promise";
import { pool } from "../../db.js";
import { createOpportunity } from "../controllers/opportunities.controller.js";

/**
 * The BRAND FACTS block for one page: the latest saved version, with price bands for the page's
 * city only (city from the URL or the target keywords). Never throws: on any failure the block
 * says "no facts", which forbids the model from stating any.
 */
export async function brandFactsFor(siteId: number, hints: Array<string | null | undefined>): Promise<string> {
  try {
    const facts = await latestFacts(siteId);
    if (!facts) return factsText(null);
    const open = (await openCities().catch(() => [])).map((c) => c.name);
    const words = hints.map((h) => String(h ?? "").replace(/[/_-]+/g, " "));
    const city = words.map((w) => tagCity(w, open)).find(Boolean) ?? null;
    return factsText(facts.facts, city);
  } catch (err: any) {
    logger.warn(`[lead-gap] brand facts unavailable for site ${siteId}: ${err.message}`);
    return factsText(null);
  }
}

// ── Competing pages (L6-4) ───────────────────────────────────────────


/** Same window as weekly_consolidation: one suggestion per keyword / kept page per 90 days. */
const COMPETING_DEDUPE_DAYS = 90;

/**
 * Replaces the old group canonical approval (which pointed whole groups of pages at one page with
 * no cooldown). The AI's "consolidate_or_differentiate" finding becomes a competing-pages item
 * (opportunity type consolidate_pages) that a person resolves with Merge, Differentiate or Set
 * intended page. Returns false when skipped as a repeat.
 */
export async function queueCompetingPages(
  siteId: number,
  opp: { priority?: any; reasoning?: string | null; opportunity_details?: any },
  from: string,
): Promise<boolean> {
  const d = opp.opportunity_details ?? {};
  const keywords: string[] = Array.isArray(d.target_keywords) ? d.target_keywords.filter(Boolean) : [];
  const keyword = String(keywords[0] ?? d.title ?? "").trim();
  const primary = String(d.recommended_primary_url ?? d.url ?? "").trim();
  const competing: string[] = (Array.isArray(d.competing_urls) ? d.competing_urls : [])
    .map((u: unknown) => String(u ?? "").trim())
    .filter((u: string) => u && u !== primary);
  if (!primary || !competing.length) return false;

  const [dup] = await pool.query<RowDataPacket[]>(
    `SELECT 1 FROM opportunities
      WHERE site_id = ? AND opportunity_type = 'consolidate_pages'
        AND created_at >= NOW() - INTERVAL ? DAY
        AND (LOWER(JSON_UNQUOTE(JSON_EXTRACT(opportunity_details, '$.keyword'))) = ?
             OR JSON_UNQUOTE(JSON_EXTRACT(opportunity_details, '$.recommended_primary_url')) = ?)
      LIMIT 1`,
    [siteId, COMPETING_DEDUPE_DAYS, keyword.toLowerCase() || "\u0000", primary],
  );
  if (dup.length) return false;

  await createOpportunity({
    id: randomUUID(),
    site_id: siteId,
    opportunity_type: "consolidate_pages",
    priority: opp.priority ?? "2",
    topic: `${competing.length + 1} pages compete${keyword ? ` for "${keyword}"` : ""}`,
    description:
      `Keep ${primary}. Choose one: Merge (a 301 task for marketing), Differentiate (a refresh brief ` +
      `so each page serves a different service or locality), or Set intended page.`,
    reasoning: opp.reasoning ?? null,
    opportunity_details: {
      keyword,
      target_keywords: keywords,
      recommended_primary_url: primary,
      competing_urls: competing,
      found_by: from,
    },
  } as any);
  return true;
}
