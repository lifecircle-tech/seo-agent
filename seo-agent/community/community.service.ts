/**
 * Community finder (L7b) — the daily search (server.ts 08:00 IST when CRON_ENABLED and COMMUNITY_FINDER=on),
 * drafting, and pasted Facebook group posts. Searches and drafts count in trend_spend under the trend-watch
 * monthly cap. Never posts anything.
 */
import { dfsPost } from "../services/dataForSEO.service.js";
import { brandFactsFor } from "../lead-gap/lead-gap.service.js";
import { insightPackFor } from "../lead-gap/insights.js";
import * as TR from "../trends/trends.rules.js";
import * as TM from "../trends/trends.model.js";
import { cityGroups, spendGuard } from "../trends/trends.job.js";
import { EST_SERP_INR } from "../trends/trends.sources.js";
import type { Spend } from "../trends/trends.sources.js";
import { logger } from "../utils/logger.js";
import * as R from "./community.rules.js";
import * as M from "./community.model.js";
import * as AI from "./community.ai.js";

const SITE_ID = 1;
const TERMS_PER_DAY = Number(process.env.COMMUNITY_TERMS_PER_DAY) || 3;
export const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

export class CommunityError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

/** Google results (past week) for one term in one city, Quora + Reddit threads only. */
async function search(term: string, city: string, spend: Spend) {
  spend.budget.ensure(EST_SERP_INR);
  const json = await dfsPost("/serp/google/organic/live/advanced", [
    { keyword: R.finderQuery(term, city), location_code: 2356, language_code: "en", depth: 20, search_param: "&tbs=qdr:w" },
  ]);
  const parsed = TR.parseSerp(json);
  await spend.record("community", TR.usdToInr(parsed.cost, spend.rate));
  const problem = TR.taskProblem(json);
  if (problem) throw new Error(`DataForSEO: ${problem}`);
  if (!parsed.results.length) logger.warn(`[community search] nothing for "${term}" in ${city}: ${TR.serpSummary(json)}`);
  return parsed.results;
}

/** Drafts (or redrafts) the answer for one thread. Profile: given, else the thread's, else the least busy one. */
export async function draftThread(id: number, by: string, profileId?: number | null) {
  const t = await M.getThread(id);
  if (!t) throw new CommunityError("Thread not found.", 404);
  if (!["new", "drafted", "approved"].includes(t.status)) throw new CommunityError("This thread is closed.", 409);
  const pid = profileId ?? t.profile_id;
  let profile = pid ? await M.getProfile(pid) : await M.leastBusyProfile(t.site);
  if (profile && profile.site !== t.site) throw new CommunityError(`That profile is for ${R.SITES[profile.site].label}, not ${R.SITES[t.site].label}.`, 400);
  if (profile && !profile.active) profile = null;
  const group = t.group_id ? await M.getGroup(t.group_id) : null;
  const spend = await spendGuard();
  spend.budget.ensure(AI.EST_DRAFT_INR);
  const domain = await TM.siteDomain(SITE_ID);
  const link = R.answerLink(domain ? `${domain}/` : null, t.site, t.city_key, t.id);
  const city = (await cityGroups()).find((g) => g.key === t.city_key)?.cities[0] ?? t.city_label;
  const roleLine = profile?.role_line || "(I work at Life Circle, a home care company.)";
  const r = await AI.draftAnswer(
    {
      site: t.site, city, title: t.title, snippet: t.snippet, profileName: profile?.name ?? null, roleLine, link, waCode: t.wa_code,
      insightPack: await insightPackFor([t.title, t.term], city), brandFacts: await brandFactsFor(SITE_ID, [t.title, city]), groupRules: group?.rules_note,
    },
    spend.rate,
  );
  await spend.record("claude", r.inr);
  const checks = R.checkAnswer(t.site, r.answer, t.wa_code);
  if (!profile) checks.notes.push(`No active ${R.SITES[t.site].label} profile: add one under Profiles so the answer is posted by a named person`);
  await M.saveDraft(id, { answer: r.answer, checks, profileId: profile?.id ?? null, link }, by);
  return M.getThread(id);
}

/** Daily: per city, today's watch-list terms → Google (past week) → top 5 new threads → top 2 drafted. */
export async function runDay(dayArg?: string, by = "job") {
  const day = dayArg && /^\d{4}-\d{2}-\d{2}$/.test(dayArg) ? dayArg : todayIst();
  const out = { day, cities: 0, searches: 0, found: 0, added: 0, drafted: 0, expired: 0, errors: 0, cap_reached: false };
  try {
    if (!(await M.installed())) return { ...out, skipped_all: "community tables not created (migrations/009_community_finder.sql)" };
    if (!(await M.startRun(day, by))) return { ...out, skipped_all: `The ${day} run is already running or done.` };
  } catch (err: any) {
    logger.error("[community runDay]", err?.message);
    return { ...out, errors: 1 };
  }
  try {
    out.expired = await M.expireOld(day, R.EXPIRE_DAYS);
    const terms = (await TM.listTerms()).filter((t) => t.active && t.use_community && t.lang === "en").map((t) => t.term);
    const spend = await spendGuard();
    for (const g of await cityGroups()) {
      out.cities += 1;
      const city = g.cities[0];
      const words = TR.cityWords(g.cities);
      const cands: R.Candidate[] = [];
      for (const term of R.termsForDay(terms, day, TERMS_PER_DAY)) {
        try {
          const results = await search(term, city, spend);
          out.searches += 1;
          for (const x of results) {
            const th = R.threadOf(x.url);
            if (!th || th.site === "facebook") continue;
            const score = R.scoreThread({ title: x.title, snippet: x.snippet, published: x.published }, words, day);
            if (score == null) continue;
            out.found += 1;
            cands.push({ site: th.site, url: th.url, hash: R.urlHash(th.url), title: x.title, snippet: x.snippet || null, published: x.published, term, score });
          }
        } catch (err: any) {
          if (err instanceof TR.CapReached) throw err;
          out.errors += 1;
          logger.error(`[community runDay] ${g.key} "${term}":`, err?.message);
        }
      }
      const top = R.pickTop(cands, await M.knownHashes(cands.map((c) => c.hash)));
      const ids: number[] = [];
      for (const c of top) {
        const id = await M.insertThread({
          site: c.site, origin: "search", cityKey: g.key, cityLabel: g.label, url: c.url, hash: c.hash, title: c.title, snippet: c.snippet,
          published: c.published, term: c.term, score: c.score, groupId: null, foundOn: day, waCode: R.waCode(c.site, g.key).code, by,
        });
        if (id) ids.push(id);
      }
      out.added += ids.length;
      for (const id of ids.slice(0, R.AUTO_DRAFT_PER_CITY)) {
        try {
          await draftThread(id, by);
          out.drafted += 1;
        } catch (err: any) {
          if (err instanceof TR.CapReached) throw err;
          out.errors += 1;
          logger.error(`[community runDay] draft ${id}:`, err?.message);
        }
      }
    }
    await M.finishRun(day, "done", out);
  } catch (err: any) {
    if (err instanceof TR.CapReached) {
      out.cap_reached = true;
      await M.finishRun(day, "cap", out).catch(() => undefined);
    } else {
      out.errors += 1;
      logger.error("[community runDay]", err?.message);
      await M.finishRun(day, "failed", { ...out, error: String(err?.message ?? err).slice(0, 300) }).catch(() => undefined);
    }
  }
  console.log(`[community runDay] ${JSON.stringify(out)}`);
  return out;
}

/** A post staff found by hand (Facebook group, or a Quora / Reddit thread): stored and drafted at once. */
export async function pasteThread(p: { url: string; text: string; cityKey: string; groupId?: number | null; by: string }) {
  const th = R.threadOf(p.url);
  if (!th) throw new CommunityError("Paste the link of a Facebook group post, a Quora question or a Reddit thread.", 400);
  const text = String(p.text ?? "").replace(/\s+/g, " ").trim();
  if (text.length < 15) throw new CommunityError("Paste the post's text (what the person asked).", 400);
  const group = (await cityGroups()).find((g) => g.key === p.cityKey);
  if (!group) throw new CommunityError("Pick a city.", 400);
  let groupId: number | null = null;
  if (p.groupId) {
    const gr = await M.getGroup(Number(p.groupId));
    if (!gr) throw new CommunityError("Unknown group.", 400);
    groupId = gr.id;
  }
  const hash = R.urlHash(th.url);
  const known = await M.idByHash(hash);
  if (known) return { id: known, existed: true, thread: await M.getThread(known) };
  const id = await M.insertThread({
    site: th.site, origin: "paste", cityKey: group.key, cityLabel: group.label, url: th.url, hash, title: text.slice(0, 500), snippet: text.length > 500 ? text.slice(500, 2500) : null,
    published: null, term: null, score: 0, groupId, foundOn: todayIst(), waCode: R.waCode(th.site, group.key).code, by: p.by,
  });
  if (!id) throw new CommunityError("Could not save the post.", 500);
  return { id, existed: false, thread: await draftThread(id, p.by) };
}
