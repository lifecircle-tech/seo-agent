import { bestPagePerQuery, gscOnlyQueries } from "./gsc-merge.js";
import { getDomain } from "../../../libs/functions.js";
import {
  getKeywordsSuggestionForDomain,
  getKeywordsSuggestionForKeywords,
  getSearchConsoleClient,
  getSheetsClient,
  getSpreadsheetId,
} from "../../../libs/google.js";
import { getKeywordsSuggestions } from "../../services/dataForSEO.service.js";
import { MONTHS_TO_NUMBER } from "../../utils/constants.js";
import { logger } from "../../utils/logger.js";

export interface KeywordOpportunity {
  keyword: string;
  volume: number;
  difficulty: number;
  current_position: number | null;
  opportunity_score?: number;
  cluster?: string;
  clicks: number;
  impressions: number;
  ctr: number;
  cpc: number | null;
  competition: number | null;
  competition_level?: string | null;
  monthly_searches?: any[] | null;
  page?: number | null;
}

/**
 * Helper to extract a topic/cluster from a keyword string
 */
function extractTopic(keyword: string): string {
  const stopWords = new Set([
    "in",
    "near",
    "me",
    "best",
    "services",
    "company",
    "top",
    "at",
    "for",
  ]);
  const words = keyword.toLowerCase().split(/\s+/);
  for (const word of words) {
    if (!stopWords.has(word) && word.length > 3) return word;
  }
  return words[0] || "general";
}

export async function discoverSiteKeywords(siteUrl: string, cities: any[]) {
  logger.info(
    `[keyword-researcher] Discovering keywords for: ${getDomain(siteUrl)}`,
  );
  // 1. Fetch related keywords
  const suggestions = (await getKeywordsSuggestionForDomain(
    getDomain(siteUrl),
  )) as [];

  const suggestions_2 = (await getKeywordsSuggestionForKeywords(
    cities
      .map((c) =>
        c.services ? c.services.map((s: string) => s + " " + c.city) : c.city,
      )
      .flat(),
  )) as [];

  const total_suggestions = [...suggestions, ...suggestions_2];

  const discovered = total_suggestions
    .map((item: any) => ({
      keyword: item.keyword,
      volume: item.avgSearchVolume ?? 0,
      difficulty: item.competitionIndex ?? null,
      cpc: item?.avgCpcMicros / 1_000_000 || null,
      competition: 0,
      competition_level: item.competition ?? null,
      monthly_searches:
        item.monthlySearches?.map((search: any) => ({
          year: Number(search.year),
          month: MONTHS_TO_NUMBER[search.month],
          search_volume: Number(search.monthlySearches),
        })) || null,
    }))
    .sort((a, b) =>
      b.volume - a.volume != 0
        ? b.volume - a.volume
        : a.difficulty - b.difficulty,
    );

  // 2. Check current rankings in GSC to identify position gaps
  const searchConsole = getSearchConsoleClient();

  const gscResponse = await searchConsole.searchanalytics.query({
    siteUrl,
    requestBody: {
      startDate: new Date(Date.now() - 28 * 24 * 60 * 60 * 1000)
        .toISOString()
        .split("T")[0],
      endDate: new Date().toISOString().split("T")[0],
      dimensions: ["query", "page"],
      rowLimit: 5000,
    },
  });

  // Step 3 (F4): one entry per query with its best page (most clicks), not the last row seen.
  const rankingMap = bestPagePerQuery(gscResponse.data.rows ?? []);

  // Step 3 (F5): real Search Console queries Planner did not suggest are kept too.
  const known = new Set(discovered.map((d: any) => String(d.keyword).toLowerCase()));
  const withGsc = [...discovered, ...gscOnlyQueries(rankingMap, known)];

  // 3. Merge data
  const opportunities: KeywordOpportunity[] = withGsc.map((opp: any) => {
    const rank_keyword = rankingMap.get(opp.keyword.toLowerCase());
    return {
      ...opp,
      page: rank_keyword?.page,
      current_position: rank_keyword?.position ?? null,
      clicks: rank_keyword?.clicks,
      impressions: rank_keyword?.impressions,
      ctr: rank_keyword?.ctr,
    };
  });

  return opportunities
    .sort((a, b) => (a.current_position || 100) - (b.current_position || 100))
    .slice(0, 200);
}

/**
 * Tool: discover_city_keywords
 * Queries DataForSEO for related keywords and cross-references GSC for current rankings.
 */
export async function discoverCityKeywords(
  siteId: number,
  siteUrl: string,
  city: string,
  service: string,
): Promise<KeywordOpportunity[]> {
  const seedKeyword = `${service} ${city}`;
  logger.info(`[keyword-researcher] Discovering keywords for: ${seedKeyword}`);

  // 1. Fetch related keywords
  const suggestions = (await getKeywordsSuggestions(
    getDomain(siteUrl),
    seedKeyword,
  )) as [];
  logger.info(`SUGGESTIONS ${suggestions.length}`);

  const discovered = suggestions.map((item: any) => ({
    keyword: item.keyword,
    volume: item.keyword_info.search_volume,
    difficulty: item.keyword_properties.keyword_difficulty,
    cpc: item.keyword_info.cpc ?? 0,
    competition: item.keyword_info.competition ?? 0,
    competition_level: item.keyword_info.competition_level ?? null,
    monthly_searches: item.keyword_info.monthly_searches?.slice(0, 6) ?? null,
  }));

  // 2. Query SerpAPI for PAA/Related (Conceptual implementation)
  // Note: SerpAPI implementation would go here to expand the list

  // 3. Check current rankings in GSC to identify position gaps
  const searchConsole = getSearchConsoleClient();

  const gscResponse = await searchConsole.searchanalytics.query({
    siteUrl,
    requestBody: {
      startDate: new Date(Date.now() - 28 * 24 * 60 * 60 * 1000)
        .toISOString()
        .split("T")[0],
      endDate: new Date().toISOString().split("T")[0],
      dimensions: ["query"],
      rowLimit: 5000,
    },
  });

  const rankingMap = new Map<string, any>();
  (gscResponse.data.rows ?? []).forEach((row) => {
    if (row.keys?.[0])
      rankingMap.set(row.keys[0].toLowerCase(), {
        page: row?.keys?.[1],
        position: row.position ?? 100,
        clicks: row.clicks ?? 0,
        impressions: row.impressions ?? 0,
        ctr: row.ctr ?? 0,
      });
  });

  // 4. Merge data
  const opportunities: KeywordOpportunity[] = discovered.map((opp) => {
    const rank_keyword = rankingMap.get(opp.keyword.toLowerCase());
    return {
      ...opp,
      page: rank_keyword?.page,
      current_position: rank_keyword?.position ?? null,
      clicks: rank_keyword?.clicks,
      impressions: rank_keyword?.impressions,
      ctr: rank_keyword?.ctr,
    };
  });

  return opportunities.slice(0, 100);
}

/**
 * Tool: get_keyword_clusters
 * Groups keywords by topic cluster based on semantic similarity/common words.
 */
export function getKeywordClusters(
  keywords: KeywordOpportunity[],
): KeywordOpportunity[] {
  logger.info(`[keyword-researcher] Clustering keywords...`);
  return keywords.map((k) => ({
    ...k,
    cluster: extractTopic(k.keyword),
  }));
}

/**
 * Tool: prioritise_keywords
 *
 * Ranks keywords by how WINNABLE and valuable they are, not by raw volume.
 * The previous formula ((volume*0.4) + ...) was dominated by volume — a 301k-volume
 * national term scored ~120,000 vs ≤80 for everything else — and it rewarded keywords
 * we rank worst for. That steered the agent at national head terms it could not win.
 *
 * Score (higher = do first):
 *   position fit × 4   striking distance (4–20) = 1.0, 21–30 = 0.6, top 3 = 0.3 (defend),
 *                      not ranking / 30+ = 0.15
 *   log10(volume+1)    demand, on a log scale so big numbers don't swamp everything
 *   log10(impr+1)×1.5  we already show for it → Google sees us as relevant
 *   city match × 2     keyword names a city we serve (the business's core searches)
 *   ease × 1           (100 − difficulty) / 100
 *
 * Then × the city's lead-gap weight when `weightOf` is given (L6 R15, decision 29-Dec-2026):
 * gap ÷ target over the last 28 days, floor 0.2; a keyword with no city × 0.5.
 */
export function keywordPositionFit(position: number | null | undefined): number {
  if (position == null || position <= 0) return 0.15; // not ranking
  if (position < 4) return 0.3; // top 3 — defend, little room to grow
  if (position <= 20) return 1; // striking distance
  if (position <= 30) return 0.6;
  return 0.15;
}

export function prioritiseKeywords(
  keywords: KeywordOpportunity[],
  cityNames: string[] = [],
  weightOf?: (keyword: string) => number,
) {
  logger.info(`[keyword-researcher] Sorting Keywords by Opportunity...`);
  const cities = cityNames.map((c) => c.toLowerCase().trim()).filter(Boolean);

  return keywords
    .map((k) => {
      const kw = (k.keyword ?? "").toLowerCase();
      const cityMatch = cities.some((c) => kw.includes(c)) ? 1 : 0;
      // Unknown difficulty (Search Console-only query, step 3) counts as middling, not as easiest.
      const ease = k.difficulty === null || k.difficulty === undefined ? 0.5 : Math.max(0, Math.min(100, 100 - (Number(k.difficulty) || 0))) / 100;

      const base =
        keywordPositionFit(k.current_position) * 4 +
        Math.log10((Number(k.volume) || 0) + 1) +
        Math.log10((Number(k.impressions) || 0) + 1) * 1.5 +
        cityMatch * 2 +
        ease;
      const weight = weightOf ? weightOf(k.keyword ?? "") : 1;
      const score = base * weight;

      return {
        ...k,
        opportunity_score: parseFloat(score.toFixed(3)),
        ...(weightOf ? { lead_gap_weight: weight } : {}),
      };
    })
    .sort((a, b) => (b.opportunity_score || 0) - (a.opportunity_score || 0));
}

export async function writeToSheet(
  siteId: number,
  tabName: string,
  rows: unknown[][],
) {
  logger.info(
    `============= Sheets GSC Auth *************** site_id: ${siteId}`,
  );
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  logger.info("========== Appending to Sheet **********");
  const result = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${tabName}!A1`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: rows },
  });

  logger.info("========== Sheet Updated **********");
  return {
    ok: true,
    tab: tabName,
    updated_rows: result.data.updates?.updatedRows ?? 0,
  };
}

/**
 * Tool: write_keyword_matrix
 * Writes the processed keyword data to the "Keywords" tab in Google Sheets.
 */
export async function writeKeywordMatrix(
  siteId: number,
  city: string,
  keywords: KeywordOpportunity[],
): Promise<{ success: boolean; rows_written: number }> {
  logger.info(`[city] Writing keywords to Sheets... ${keywords.length}`);
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  // Format data for Sheets: [Keyword, Volume, Difficulty, Position, Score, Cluster, City, Timestamp]
  const timestamp = new Date().toISOString();
  const rows = keywords.map((k) => [
    k.keyword,
    k.volume,
    k.difficulty,
    k.current_position || "N/A",
    k.opportunity_score || 0,
    k.cluster || "un-clustered",
    city,
    timestamp,
  ]);

  try {
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: "Keywords!A1",
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: rows,
      },
    });

    return { success: true, rows_written: rows.length };
  } catch (error) {
    logger.error("[keyword-researcher] Error writing to sheets:", error);
    throw error;
  }
}
