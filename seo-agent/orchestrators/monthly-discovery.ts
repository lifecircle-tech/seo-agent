import { jobSites } from "../services/job-sites.js";
import { randomUUID } from "node:crypto";
import {
  Message,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources";
import * as dotenv from "dotenv";
import { logger } from "../utils/logger.js";
import { renderPrompt, seoAgentModel } from "../prompts/index.js";
import { buildGroundingText, groundOpportunityKeywords } from "../utils/grounding.js";
import { getSheetsClient, getSpreadsheetId } from "../../libs/google.js";

// Import controllers for database operations
import { listSitesConfigs } from "../controllers/sites.controller.js";
import {
  upsertKeywords,
  getKeywordsAnalytics,
  getSiteKeywords,
} from "../controllers/keywords.controller.js";
import { createOpportunity } from "../controllers/opportunities.controller.js";
import { listCitiesConfigs } from "../controllers/cities.controller.js";
import { bulkUpsertPaaQuestions } from "../controllers/paa.controller.js";
import { getPaaQuestions } from "../services/dataForSEO.service.js";

// MCP Server Imports
import {
  prioritiseKeywords,
  KeywordOpportunity,
  discoverSiteKeywords,
} from "../mcp-servers/keyword-researcher/server.js";
import { postMonthlyDiscoveryToSlack } from "../mcp-servers/reporting/server.js";
import {
  bulkLinkKeywords,
  getPageIdsByUrls,
  upsertPages,
} from "../controllers/page.controller.js";
import { getPageRankings } from "../mcp-servers/keyword-tracker/server.js";
import {
  getAllWPPages,
  getWPPageDetails,
} from "../services/wordpress.service.js";
import { isUrlRedirected, redirectingToURL } from "../../libs/functions.js";
import { getPagePerformance } from "../services/google.service.js";
import { getCompetitorBySiteId } from "../controllers/competitor.controller.js";
import { getKeywordsGapForCompetitorDomain } from "../mcp-servers/competitor-intel/server.js";
import { queueCompetingPages } from "../lead-gap/lead-gap.service.js";
import { leadGaps, openCities, syncTargetKeywords, tagKeywords } from "../lead-gap/lead-gap.model.js";
import { cityWeight, tagCity } from "../lead-gap/lead-gap.rules.js";
import { getStreamedAIResponse } from "../services/anthropic.service.js";

// ── Types ─────────────────────────────────────────────────────────────

interface SiteDiscoveryConfig {
  site_id: number;
  domain: string;
  brand_name: string;
  industry: string;
  cities: string[];
}

interface ContentOpportunity {
  title: string;
  topic: string;
  target_keywords: string[];
  reasoning: string;
  priority: "High" | "Medium" | "Low";
}

// ── Config ──────────────────────────────────────────────────
dotenv.config();

const DRY_RUN = ["1", "true", "yes"].includes(
  (process.env.DRY_RUN || "false").toLowerCase(),
);
const MAX_RETRIES = 3;
const RETRY_BACKOFF = [2000, 5000, 10000]; // milliseconds between retries

// ── Helper ────────────────────────────────────────────────────────────
function extractJson(text: string) {
  try {
    return JSON.parse(text.replace(/```json|```/g, "").trim());
  } catch (e) {
    const match = text.match(/\{[\s\S]*\}/);
    return match ? JSON.parse(match[0]) : null;
  }
}

// ── Helper ────────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Retry helper ──────────────────────────────────────────────────────
async function callWithRetry(
  label: string,
  params: MessageCreateParamsNonStreaming,
): Promise<Message> {
  let lastExc: Error = new Error("No attempts made");

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await getStreamedAIResponse(label, params, { action: "seo.monthly_discovery" });
    } catch (exc: any) {
      lastExc = exc as Error;
      if (attempt < MAX_RETRIES - 1) {
        const waitMs = RETRY_BACKOFF[attempt];
        logger.warn(
          `[${label}] attempt ${attempt + 1} failed: ${exc.message}. Retrying in ${waitMs / 1000}s...`,
        );
        await sleep(waitMs);
      } else {
        logger.error(`[${label}] all ${MAX_RETRIES} attempts failed.`);
      }
    }
  }
  throw lastExc;
}

/**
 * Appends content opportunities to the "Content Calendar" tab
 */
async function writeToContentCalendar(
  siteId: number,
  opportunities: ContentOpportunity[],
  city: string = "",
) {
  logger.info(`[city] Writing contents to Sheets...`);
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const timestamp = new Date().toISOString().split("T")[0];

  const rows = opportunities.map((opp) => [
    timestamp,
    siteId,
    city,
    opp.title,
    opp.topic,
    opp.target_keywords.join(", "),
    opp.priority,
    opp.reasoning,
    "Planned", // Status
  ]);

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "Content Calendar!A:I",
    valueInputOption: "USER_ENTERED",
    requestBody: { values: rows },
  });
}

/**
 * Uses Claude to identify content strategies based on keyword data
 */
async function analyzeWithAI(
  site: { domain: string; brand_name: string },
  keywords: KeywordOpportunity[],
  pages: any[],
  competitors_keyword_gap: any[],
  site_pages: any[],
) {
  logger.info("Analyzing opportunities by AI...");

  let prompt_keywords = keywords.map((k) => {
    return {
      keyword: k.keyword,
      volume: k.volume,
      difficulty: k.difficulty,
      current_position: k.current_position,
      opportunity_score: k.opportunity_score,
      clicks: k.clicks,
      impressions: k.impressions,
      ctr: k.ctr,
      cpc: k.cpc,
      competition: k.competition_level,
      monthlySearches: k.monthly_searches?.slice(0, 2),
    };
  });

  logger.info("[monthly-discovery] Analyzing all details with AI...", {
    keywords: prompt_keywords.length,
    pages: pages.length,
    competitors: competitors_keyword_gap.length,
  });

  const prompt = renderPrompt("monthly_discovery", {
    brand_name: site.brand_name,
    domain: site.domain,
    keywords: JSON.stringify(prompt_keywords.slice(0, 150)),
    pages: JSON.stringify(pages),
    competitor_keyword_gaps: JSON.stringify(competitors_keyword_gap),
    site_pages: JSON.stringify(site_pages),
  });

  const response = await callWithRetry("monthly-discovery", {
    model: seoAgentModel(),
    max_tokens: 50000,
    messages: [
      {
        role: "user",
        content: prompt,
      },
    ],
  });

  logger.debug(`[monthly-discovery] Stop reason: ${response.stop_reason}`);
  logger.debug(`[monthly-discovery] Usage: `, response.usage);

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();

  const parsed = extractJson(text);
  if (!parsed) {
    logger.warn(`[monthly-discovery] Could not parse JSON from response`, {
      raw: text,
    });
    return [];
  }

  logger.info(`[monthly-discovery] Claude analysis complete`);

  // Enforce "do not fabricate keywords": keep only keywords present in the input data
  if (Array.isArray(parsed?.opportunities)) {
    const groundingText = buildGroundingText(
      prompt_keywords.slice(0, 150),
      pages,
      competitors_keyword_gap,
      site_pages,
    );
    parsed.opportunities = groundOpportunityKeywords(
      parsed.opportunities,
      groundingText,
      "monthly-discovery",
    );
  }

  return parsed || [];
}

async function updateNewUrlAndLinkKeywords(
  site: any,
  pagesMap: Map<string, string[]>,
) {
  const { keywords: allKeywords } = await getSiteKeywords({
    site_id: site.site_id,
    limit: 1000,
  });
  const keywordIdMap = new Map(
    allKeywords.map((k) => [k.keyword.toLowerCase(), k.id]),
  );

  const uniqueUrls = new Set<string>();
  for (const pages of pagesMap.values()) {
    for (const u of pages) uniqueUrls.add(u);
  }

  if (uniqueUrls.size > 0) {
    try {
      await upsertPages(
        [...uniqueUrls].map((url) => ({
          id: randomUUID(),
          site_id: site.site_id,
          url,
        })),
      );
      logger.info(`[monthly-discovery] Upserted ${uniqueUrls.size} page(s)`);
    } catch (err) {
      logger.error(`[monthly-discovery] Failed to upsert pages:`, err);
    }

    // 6. Resolve URL → page_id, then bulk-link keywords to pages with metrics
    try {
      const urlToPageId = await getPageIdsByUrls(site.site_id, [...uniqueUrls]);
      const links: Array<{
        page_id: string;
        keyword_id: string;
        site_id: number;
        position: number | null;
        clicks: number | null;
        impressions: number | null;
        ctr: number | null;
      }> = [];

      for (const [keyword, pages] of pagesMap) {
        const keywordId = keywordIdMap.get(keyword);
        if (!keywordId) continue;

        const { pages: rank_pages } = await getPageRankings(
          site.domain,
          keyword,
        );
        const matched_page = rank_pages
          ?.filter((p) => !!p.url)
          .find((p) => pages.includes(p.url as string));

        for (const url of pages) {
          const pageId = urlToPageId.get(url);
          if (!pageId) continue;
          links.push({
            page_id: pageId,
            keyword_id: keywordId,
            site_id: site.site_id,
            position: matched_page?.position ?? null,
            clicks: matched_page?.clicks ?? null,
            impressions: matched_page?.impressions ?? null,
            ctr: null, // GSC page-level endpoint does not return CTR per keyword
          });
        }
      }

      if (links.length > 0) {
        await bulkLinkKeywords(links);
        logger.info(
          `[monthly-discovery] Linked ${links.length} keyword-page pair(s)`,
        );
      }
    } catch (err) {
      logger.error(
        `[monthly-discovery] Failed to link keywords to pages:`,
        err,
      );
    }
  }
}

async function getPagesDetails(site: any, pagesMap: Map<string, string[]>) {
  const uniqueUrls = new Set<string>();
  for (const pages of pagesMap.values()) {
    for (const u of pages) uniqueUrls.add(u);
  }

  let pages = [];

  logger.info(`Getting Page details for ${uniqueUrls.size} pages`);

  for (let url of uniqueUrls.keys()) {
    const wp_page = await getWPPageDetails(site.site_id, url);

    if (wp_page) {
      const page_performance = await getPagePerformance(site.domain, url);
      const is_redirecting = await isUrlRedirected(wp_page.url);

      pages.push({
        url: wp_page.url,
        title: wp_page.title,
        meta_description: wp_page.meta_description,
        last_modified: wp_page.last_modified,
        target_keywords: [
          wp_page.primary_keywords,
          ...wp_page.secondary_keywords,
        ],
        canonical_to: wp_page.canonical_url,
        is_redirecting_url: is_redirecting,
        ...(is_redirecting
          ? {
              redirected_to: await redirectingToURL(wp_page.url),
            }
          : null),
        page_performance: page_performance?.[0],
      });
    }
  }

  return pages;
}

/**
 * Main Discovery Pipeline
 */
async function runMonthlyDiscovery() {
  const startTime = Date.now();
  const reportText = [] as string[];

  logger.info(`[monthly-discovery] ══════════════════════════════════════════`);
  logger.info(`[monthly-discovery] Starting Monthly Discovery...`);
  logger.info(`[monthly-discovery] ══════════════════════════════════════════`);

  // 1. Fetch Config from Database
  let { sites } = await listSitesConfigs({ limit: 1000 });
  const { cities } = await listCitiesConfigs({ limit: 100 });

  const detailed_sites = sites.map((site) => {
    const city = cities.filter((city) => city.site_id == site.site_id);
    return {
      ...site,
      cities: city.map((city) => ({
        city: city.city,
        state: city.state,
        country: city.country,
        services: city.services || [site.brand_name.toLowerCase()],
        get fullLocation() {
          return `${this.city},${this.state},${this.country}`;
        },
      })),
    };
  });

  const overallSummary: string[] = [];

  // 2. Loop Sites
  // let site = detailed_sites.find((s) => s.site_id == 2) as any;

  for (const site of detailed_sites.filter((s) => jobSites().includes(s.site_id))) {
    logger.info(`[site] ${site.domain} (${site.brand_name})`);
    let siteKeywordsTotal = 0;
    let siteOpportunitiesTotal = 0;

    try {
      // Inside the try: one site's WordPress being down must not stop the other sites.
      let site_pages = (await getAllWPPages(site.site_id)) as any[];
      site_pages = site_pages
        .filter((page) => !page.redirecting_to)
        .map((page) => ({
          url: page.url,
          type: page.type,
          canonical: page.canonical,
        }));

      logger.info(`[city] Researching: ${site.brand_name}...`);

      // Finding competitors keywords gap
      const competitor_config = await getCompetitorBySiteId(site.site_id);
      let competitors_keywords_gap: any[] = [];

      if (competitor_config) {
        const keywordGaps = await getKeywordsGapForCompetitorDomain(
          competitor_config.site_id,
          competitor_config?.domain as string,
          competitor_config.competitor_domain,
        );
        competitors_keywords_gap = keywordGaps.map(
          ({ competitor_domain, gaps }) => ({
            competitor_domain,
            keywords: gaps,
          }),
        );
      }

      // Call keyword-researcher MCP logic
      const rawKeywords = await discoverSiteKeywords(site.domain, site.cities);
      const pagesMap = new Map();

      rawKeywords.map((item) => {
        if (pagesMap.has(item.keyword)) {
          if (item.page) {
            pagesMap.set(item.keyword, [
              ...pagesMap.get(item.keyword),
              item.page,
            ]);
          }
        } else {
          if (item.page) {
            pagesMap.set(item.keyword, [item.page]);
          }
        }
      });

      if (!DRY_RUN) {
        if (rawKeywords.length > 0) {
          try {
            await upsertKeywords(
              rawKeywords.map((k) => ({
                id: randomUUID(),
                site_id: site.site_id,
                keyword: k.keyword,
                is_new: pagesMap.get(k.keyword) ? false : true,
                search_volume: k.volume ?? null,
                difficulty: k.difficulty ?? null,
                position: k.current_position ?? null,
                clicks: k.clicks,
                impressions: k.impressions,
                ctr: k.ctr,
                cpc: k.cpc,
                competition: k.competition ?? null,
                competition_level: k.competition_level ?? null,
                monthly_searches: k.monthly_searches || null,
              })),
            );
            logger.info(
              `[city] Persisted ${rawKeywords.length} keywords to DB`,
            );
          } catch (err) {
            logger.error(`[city] Failed to persist keywords:`, err);
          }
        }

        await updateNewUrlAndLinkKeywords(site, pagesMap);

        // L6: config target keywords tracked like the rest; city / intent / intended page tags
        try {
          const synced = await syncTargetKeywords(site.site_id);
          const tagged = await tagKeywords(site.site_id);
          logger.info(
            tagged < 0
              ? "[lead-gap] keyword tags not installed (migration 006 not run)"
              : `[lead-gap] target keywords added ${synced?.added ?? 0}, marked ${synced?.marked ?? 0}; ${tagged} keyword tag(s) updated`,
          );
        } catch (err) {
          logger.error("[lead-gap] keyword tagging failed:", err);
        }

        // R15: each keyword's score × its city's lead-gap weight (red cities first)
        const gaps = await leadGaps();
        const open = (await openCities().catch(() => [])).map((c) => c.name);
        const gapWeight = (keyword: string) => cityWeight(tagCity(keyword, open), gaps);

        // const clustered = getKeywordClusters(rawKeywords);
        // City + service searches first; national head terms we can't win drop down the list
        const prioritised = prioritiseKeywords(
          rawKeywords,
          site.cities.map((c) => c.city),
          gapWeight,
        );
        const pagesDetails = await getPagesDetails(site, pagesMap);

        siteKeywordsTotal += prioritised.length;

        // AI Analysis
        const { opportunities } = await analyzeWithAI(
          site,
          prioritised,
          pagesDetails,
          competitors_keywords_gap,
          site_pages,
        );
        siteOpportunitiesTotal += opportunities.length;

        if (opportunities.length > 0) {
          // ── PAA Discovery ──────────────────────────────────────────────
          // Collect target keywords across all opportunities,
          // fetch their PAA questions, and persist before creating opportunities.
          try {
            const allTargetKeywords = Array.from(
              new Set<string>(
                opportunities.flatMap(
                  (opp: any) =>
                    opp.opportunity_details.target_keywords as string[],
                ),
              ),
            );

            // Resolve keyword text → DB id for junction FK
            const keywords = await getKeywordsAnalytics(
              rawKeywords.map((k) => k.keyword),
            );
            const kwIdMap = new Map(
              keywords.map((k) => [k.keyword.toLowerCase(), k.id]),
            );

            logger.info(
              `[monthly-discovery] Fetching PAA for ${allTargetKeywords.length} opportunity keywords...`,
            );

            const paaItems: Parameters<typeof bulkUpsertPaaQuestions>[0] = [];

            await Promise.all(
              allTargetKeywords.map(async (kwText) => {
                try {
                  if (!kwText) return;
                  const results = await getPaaQuestions(kwText);
                  const keywordId = kwIdMap.get(kwText.toLowerCase());
                  if (!keywordId) return; // keyword not in DB yet — skip
                  for (const r of results) {
                    paaItems.push({
                      id: randomUUID(),
                      site_id: site.site_id,
                      keyword_id: keywordId,
                      question: r.question,
                      answer: r.answer,
                      source_url: r.source_url,
                      category: null,
                    });
                  }
                } catch (err: any) {
                  logger.warn(
                    `[monthly-discovery] PAA fetch failed for "${kwText}": ${err.message}`,
                  );
                }
              }),
            );

            if (paaItems.length > 0) {
              await bulkUpsertPaaQuestions(paaItems);
              logger.info(
                `[monthly-discovery] Persisted ${paaItems.length} PAA questions to DB`,
              );
              reportText.push(`- Found ${paaItems.length} PAA opportunities`);
            }
          } catch (err) {
            logger.error(`[monthly-discovery] PAA discovery failed:`, err);
          }

          for (const opp of opportunities) {
            try {
              if (opp.opportunity_type === "consolidate_or_differentiate") {
                // L6-4: no group canonical approvals; a competing-pages item with Merge / Differentiate / Set intended page
                await queueCompetingPages(site.site_id, opp, "monthly_discovery");
              } else {
                await createOpportunity({
                  id: randomUUID(),
                  site_id: site.site_id,
                  opportunity_type: opp.opportunity_type,
                  priority: opp.priority ?? null,
                  reasoning: opp.reasoning ?? null,
                  topic: opp.topic,
                  description: opp.description,
                  opportunity_details: opp.opportunity_details,
                });
              }
            } catch (err) {
              logger.error(
                `[monthly-discovery] Failed to save opportunity:`,
                err,
              );
            }
          }
          logger.info(
            `[monthly-discovery] Persisted ${opportunities.length} opportunities to DB`,
          );
        }
      }
    } catch (err: any) {
      logger.error(
        `[error] Failed discovery for ${site.brand_name}: ${err.message}`,
      );
    }

    const siteReport = `${site.brand_name} (${site.domain}):
    - Discovered ${siteKeywordsTotal} keywords.
    - Created ${siteOpportunitiesTotal} content ideas.
    ${reportText.join("\n")}`;
    overallSummary.push(siteReport);
    logger.info(
      `[monthly-discovery] All Cities for site_id ${site.site_id} Finished`,
    );
  }

  // 3. Post to Slack
  if (!DRY_RUN) {
    logger.info(`[monthly-discovery] Summary `, overallSummary);

    await postMonthlyDiscoveryToSlack({
      summary: overallSummary,
    });
  }

  const elapsed = (Date.now() - startTime) / 1000;
  logger.info(
    `[monthly-discovery] Finished in ${elapsed.toFixed(1)}s. All Sites Finished.`,
  );
  logger.info(`[monthly-discovery] ══════════════════════════════════════════`);
}

/** Awaited, and a fatal error is thrown: the job runner then records how long it took and that it failed. */
export async function monthlyDiscovery() {
  await runMonthlyDiscovery();
}
