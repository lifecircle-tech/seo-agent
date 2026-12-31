/**
 * Trend watch (L7t) — the four sources. Paid calls (DataForSEO) go through the run's Budget and
 * record their real cost; RSS fetches are free. Nothing here writes to the database.
 */
import { dfsPost } from "../services/dataForSEO.service.js";
import * as R from "./trends.rules.js";

const TIMEOUT_MS = 20_000;
const UA = "Mozilla/5.0 (compatible; LifeCircleTrendWatch/1.0)";

/** Rough per-call estimates (Rs) checked against the cap before each paid call. */
export const EST_TRENDS_INR = 8;
export const EST_SERP_INR = 1;

export interface Spend {
  budget: R.Budget;
  record: (source: "trends" | "community" | "claude", inr: number) => Promise<void>;
  rate: number;
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/rss+xml, application/xml, text/xml" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${res.status} ${url.slice(0, 80)}`);
  return res.text();
}

/**
 * Google Trends rising queries for up to 5 terms at the most specific location that works.
 * Falls back city → state → India when DataForSEO rejects the location or returns nothing.
 */
export async function trendsFor(loc: R.TrendLocation, terms: string[], spend: Spend): Promise<{ scope: string; rising: Array<{ query: string; value: number; term: string }> }> {
  for (const name of loc.names) {
    const out: Array<{ query: string; value: number; term: string }> = [];
    let any = false;
    for (let i = 0; i < terms.length; i += 5) {
      const batch = terms.slice(i, i + 5);
      spend.budget.ensure(EST_TRENDS_INR);
      const json = await dfsPost("/keywords_data/google_trends/explore/live", [
        { keywords: batch, location_name: name, type: "web", time_range: "past_30_days", item_types: ["google_trends_queries_list"] },
      ]);
      const parsed = R.parseTrends(json);
      await spend.record("trends", R.usdToInr(parsed.cost, spend.rate));
      const status = R.taskStatus(json);
      if (status && status !== 20000) {
        if (i === 0) break; // bad location → try the next one
        continue;
      }
      if (parsed.rising.length || parsed.top.length) any = true;
      for (const r of parsed.rising) out.push({ ...r, term: batch.join(", ") });
    }
    if (any) return { scope: name, rising: out };
  }
  return { scope: R.INDIA, rising: [] };
}

/** Quora / Reddit / YouTube results from the last month for one term in one city (Google search). */
export async function communityFor(term: string, city: string, spend: Spend) {
  spend.budget.ensure(EST_SERP_INR);
  const json = await dfsPost("/serp/google/organic/live/advanced", [
    { keyword: R.communityQuery(term, city), location_code: 2356, language_code: "en", depth: 10, search_param: "&tbs=qdr:m" },
  ]);
  const parsed = R.parseSerp(json);
  await spend.record("community", R.usdToInr(parsed.cost, spend.rate));
  return parsed.results.filter((r) => R.COMMUNITY_SITES.some((s) => r.url.includes(s)));
}

export async function googleNews(term: string, lang: string) {
  return R.parseRss(await fetchText(R.googleNewsUrl(term, lang)), 15);
}

/** PIB press releases (this feed serves Hindi titles; matched with Hindi words too). TREND_PIB_FEEDS = comma-separated RSS URLs to override. */
export const PIB_FEEDS = (process.env.TREND_PIB_FEEDS || "https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
export async function pibReleases(terms: string[]) {
  const out: Array<{ title: string; url: string; published: string | null }> = [];
  for (const feed of PIB_FEEDS) {
    const xml = await fetchText(feed);
    if (!/<rss[\s>]/i.test(xml)) throw new Error(`not an RSS feed: ${feed.slice(0, 80)}`);
    for (const it of R.parseRss(xml, 100)) if (R.pibRelevant(it.title, terms)) out.push(it);
  }
  return out;
}
