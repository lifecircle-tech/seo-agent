/**
 * Trend watch (L7t) — the Monday job (server.ts: 07:00 IST when CRON_ENABLED and TREND_WATCH=on;
 * also POST /seo-agent/trends/run). For the week:
 *
 *   1. national: Google News per watch term (en / hi / te editions), PIB releases, awareness days
 *      in the next 14 days. A headline naming one of our cities is filed under that city.
 *   2. per city group: Google Trends rising queries (city, else state, else India) and community
 *      questions (Quora / Reddit / YouTube via Google search, last month).
 *   3. per city group: Claude picks the top 5 topics; topics without a real source are dropped (S9).
 *
 * The monthly cap (TREND_MONTHLY_CAP_INR, default 6000) is checked before every paid call; once
 * reached, the run stops paying and finishes as cap_reached. Never throws.
 */
import { buildGaps } from "../lead-gap/lead-gap.rules.js";
import { leadGaps, openCities } from "../lead-gap/lead-gap.model.js";
import { istNow } from "../gbp/gbp.rules.js";
import { logger } from "../utils/logger.js";
import * as R from "./trends.rules.js";
import * as M from "./trends.model.js";
import * as S from "./trends.sources.js";
import * as AI from "./trends.ai.js";

export const CAP_INR = Number(process.env.TREND_MONTHLY_CAP_INR) || 6000;
const RATE = Number(process.env.TREND_USD_INR) || 85;
const COMMUNITY_TERMS = Number(process.env.TREND_COMMUNITY_TERMS) || 6;
const NEWS_PER_BRIEF = 25;

function locationOverride(): Record<string, R.TrendLocation> | null {
  try {
    return process.env.TREND_LOCATIONS ? JSON.parse(process.env.TREND_LOCATIONS) : null;
  } catch {
    return null;
  }
}

export async function cityGroups(): Promise<R.CityGroup[]> {
  const gaps = await leadGaps().catch(() => null);
  if (gaps?.length) return gaps.map((g) => ({ key: g.key, label: g.label, cities: g.cities }));
  const open = (await openCities().catch(() => [])).map((c) => c.name);
  return buildGaps(open, {}).map((g) => ({ key: g.key, label: g.label, cities: g.cities }));
}

export async function spendGuard(month = R.monthOf()): Promise<S.Spend> {
  const spent = (await M.spentThisMonth(month)).total;
  const budget = new R.Budget(spent, CAP_INR);
  return {
    budget,
    rate: RATE,
    record: async (source, inr) => {
      budget.add(inr);
      await M.addSpend(month, source, inr);
    },
  };
}

const trendsLink = (q: string, scope: string) =>
  `https://trends.google.com/trends/explore?date=today%201-m&geo=IN&q=${encodeURIComponent(q)}${scope !== R.INDIA ? `#${encodeURIComponent(scope)}` : ""}`;

export async function runWeek(weekArg?: string, by = "job") {
  const week = weekArg && R.isMonday(weekArg) ? weekArg : R.weekOf();
  const out = { week, news: 0, pib: 0, calendar: 0, trends: 0, community: 0, briefs: 0, topics: 0, errors: 0, pib_failed: false, cap_reached: false, spent_inr: 0 };
  try {
    if (!(await M.installed())) return { ...out, skipped: "tables not created (migrations/007_trend_watch.sql)" };
    if (!(await M.startRun(week, istNow(), by))) return { ...out, skipped: "a run for this week is already going" };
  } catch (err: any) {
    logger.error("[trends runWeek] start", err?.message);
    return { ...out, errors: 1 };
  }

  const items: R.Item[] = [];
  const scopes = new Map<string, string>();
  const rising = new Map<string, Array<{ query: string; value: number }>>();
  let spend: S.Spend | null = null;
  const capHit = (err: unknown) => {
    if (err instanceof R.CapReached) {
      out.cap_reached = true;
      return true;
    }
    return false;
  };

  try {
    spend = await spendGuard();
    const [terms, calendar, groups] = await Promise.all([M.listTerms(), M.listCalendar(), cityGroups()]);
    const active = terms.filter((t) => Number(t.active));
    const fileCity = (text: string) => R.cityKeyOf(text, groups) ?? "";

    // 1. National, free sources
    for (const t of active.filter((x) => Number(x.use_news))) {
      try {
        for (const n of await S.googleNews(t.term, t.lang)) {
          items.push({ source: "news", lang: t.lang, term: t.term, title: n.title, url: n.url, snippet: null, score: null, published: n.published, city_key: fileCity(n.title) });
          out.news += 1;
        }
      } catch (err: any) {
        out.errors += 1;
        logger.error(`[trends news] ${t.term}:`, err?.message);
      }
    }
    try {
      for (const p of await S.pibReleases(active.map((t) => t.term))) {
        items.push({ source: "pib", lang: /[\u0900-\u097F]/.test(p.title) ? "hi" : "en", term: null, title: p.title, url: p.url, snippet: null, score: null, published: p.published, city_key: fileCity(p.title) });
        out.pib += 1;
      }
    } catch (err: any) {
      // PIB's feed is flaky (sometimes serves an HTML page); a miss is a warning, not a failed run
      out.pib_failed = true;
      console.warn("[trends pib]", err?.message);
    }
    for (const d of R.upcomingDays(calendar, week)) {
      items.push({ source: "calendar", lang: "en", term: null, title: `${d.name} on ${d.date}${d.theme ? `: ${d.theme}` : ""}`, url: null, snippet: null, score: null, published: null, city_key: "" });
      out.calendar += 1;
    }

    // 2. Per city, paid sources
    const trendTerms = active.filter((t) => t.lang === "en" && Number(t.use_trends)).map((t) => t.term);
    const communityTerms = active.filter((t) => t.lang === "en" && Number(t.use_community)).map((t) => t.term).slice(0, COMMUNITY_TERMS);
    const override = locationOverride();
    const trendCache: Parameters<typeof S.trendsFor>[3] = new Map();
    for (const g of groups) {
      if (out.cap_reached) break;
      try {
        const t = await S.trendsFor(R.locationFor(g.key, override), trendTerms, spend, trendCache);
        scopes.set(g.key, t.scope);
        rising.set(g.key, R.risingToOffer(t.rising));
        for (const r of t.rising) {
          items.push({ source: "trends", lang: "en", term: r.term, title: r.query, url: trendsLink(r.query, t.scope), snippet: `Rising in ${t.scope}`, score: Math.min(r.value, 2_000_000_000), published: null, city_key: g.key });
          out.trends += 1;
        }
      } catch (err: any) {
        if (!capHit(err)) {
          out.errors += 1;
          logger.error(`[trends google] ${g.key}:`, err?.message);
        }
      }
      for (const term of communityTerms) {
        if (out.cap_reached) break;
        try {
          for (const c of await S.communityFor(term, g.cities[0], spend)) {
            items.push({ source: "community", lang: "en", term, title: c.title, url: c.url, snippet: c.snippet, score: null, published: c.published, city_key: g.key });
            out.community += 1;
          }
        } catch (err: any) {
          if (!capHit(err)) {
            out.errors += 1;
            logger.error(`[trends community] ${g.key} ${term}:`, err?.message);
          }
        }
      }
    }

    await M.clearWeek(week);
    await M.addItems(week, items);

    // 3. Briefs
    for (const g of groups) {
      try {
        const stored = await M.itemsFor(week, g.key);
        const own = stored.filter((i) => i.city_key === g.key);
        const national = stored.filter((i) => i.city_key === "");
        const pick = [
          ...own.slice(0, 60),
          ...national.filter((i) => i.source === "calendar"),
          ...national.filter((i) => i.source === "pib").slice(0, 10),
          ...national.filter((i) => i.source === "news").slice(0, NEWS_PER_BRIEF),
        ];
        if (!pick.length) continue;
        spend.budget.ensure(AI.EST_BRIEF_INR);
        const r = await AI.briefTopics({ city: g.label, items: pick.map((i) => ({ ...i, id: Number(i.id) })), scope: scopes.get(g.key) ?? R.INDIA }, RATE);
        await spend.record("claude", r.inr);
        const topics = R.validateTopics(r.raw, pick.map((i) => ({ id: Number(i.id), title: i.title, url: i.url, source: i.source })));
        await M.saveBrief({ week, key: g.key, label: g.label, scope: scopes.get(g.key) ?? null, topics, rising: rising.get(g.key) ?? [], model: AI.BRIEF_MODEL });
        out.briefs += 1;
        out.topics += topics.length;
      } catch (err: any) {
        if (capHit(err)) break;
        out.errors += 1;
        logger.error(`[trends brief] ${g.key}:`, err?.message);
      }
    }
  } catch (err: any) {
    if (!capHit(err)) {
      out.errors += 1;
      logger.error("[trends runWeek]", err?.message);
    }
  }
  out.spent_inr = Math.round((spend?.budget.spent ?? 0) * 100) / 100;
  const status = out.cap_reached ? "cap_reached" : out.briefs === 0 ? "failed" : out.errors ? "partial" : "done";
  await M.finishRun(week, status, out, istNow()).catch((err) => logger.error("[trends finish]", err?.message));
  console.log(`[trends runWeek] ${JSON.stringify(out)}`);
  return out;
}
