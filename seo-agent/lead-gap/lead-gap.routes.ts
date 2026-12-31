/**
 * SEO pointed at lead gaps (L6) — API for Site Keywords, Opportunities and SEO config, mounted at
 * /seo-agent/lead-gap (requireAuth: the web app's JWT). The web app reaches it through hp-backend's
 * /seo-agent proxy (Template → /web/seo-agent/lead-gap/...).
 *
 *   GET  /gaps                               each city group: target, qualified per day (28 days), weight
 *   GET  /status?site_id=                    { tags_installed } (migration 006 run?)
 *   POST /keywords/:id/tags                  { city?, intent?, intended_page_url?, auto?: [...] }
 *   POST /keywords/retag                     { site_id } track target keywords + re-tag now
 *   GET  /competing?site_id=                 open competing-pages items, each URL with its cooldown
 *   POST /competing/:id/merge                { from_urls[], to_url }   → merge tasks for marketing
 *   POST /competing/:id/differentiate        { urls[] }                → refresh briefs
 *   POST /competing/:id/intended             { url }                   → intended page on the keyword
 *   GET  /merge-tasks?site_id=&status=
 *   POST /merge-tasks/:id/done               { note? }  the 301 is live: records the change, starts the cooldown
 *   POST /merge-tasks/:id/cancel             { note? }
 *   GET  /brand-facts?site_id=               { live, history, prefill }
 *   POST /brand-facts                        { site_id, facts, note? }  saves a new version
 */
import { randomUUID } from "node:crypto";
import { Router, Request, Response } from "express";
import { AuthRequest, requireAuth } from "../../middleware/auth.middleware.js";
import { logger } from "../utils/logger.js";
import { recordChange } from "../services/change-impact.service.js";
import { createOpportunity, getOpportunityById } from "../controllers/opportunities.controller.js";
import { getMetaRewriteBlocks } from "../services/seo-guards.service.js";
import * as R from "./lead-gap.rules.js";
import * as M from "./lead-gap.model.js";

const fail = (res: Response, where: string, err: any) => {
  logger.error(`[lead-gap ${where}] ${err?.message}`);
  res.status(500).json({ success: false, error: "Internal error" });
};
const notInstalled = (res: Response) =>
  res.status(409).json({ success: false, error: "Keyword tags are not installed yet (seo_agent SQL 006 not run)." });
const userOf = (req: Request) => String((req as AuthRequest).user?.userId ?? "operator");
const siteOf = (req: Request) => Number(req.query.site_id ?? req.body?.site_id) || 0;
const isUrl = (u: unknown) => typeof u === "string" && /^https?:\/\/\S+$/i.test(u.trim()) && u.length <= 1000;

export function leadGapRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get("/gaps", async (_req, res) => {
    try {
      const gaps = await M.leadGaps();
      res.json({ success: true, data: { ready: !!gaps, window_days: R.GAP_WINDOW_DAYS, floor: R.WEIGHT_FLOOR, no_city: R.NO_CITY_WEIGHT, gaps: gaps ?? [] } });
    } catch (err) {
      fail(res, "gaps", err);
    }
  });

  router.get("/status", async (req, res) => {
    try {
      const siteId = siteOf(req);
      const tagged = siteId ? await M.keywordCities(siteId) : new Map();
      const facts = siteId ? await M.latestFacts(siteId) : null;
      const tasks = await M.listMergeTasks(siteId || null, "open");
      res.json({
        success: true,
        data: {
          tags_installed: tasks !== null,
          keywords_tagged: [...tagged.values()].filter(Boolean).length,
          brand_facts_version: facts?.version ?? null,
          open_merge_tasks: tasks?.length ?? 0,
          cooldown_days: R.COOLDOWN_DAYS,
        },
      });
    } catch (err) {
      fail(res, "status", err);
    }
  });

  // ── Keyword tags ───────────────────────────────────────────────────

  router.post("/keywords/:id/tags", async (req, res) => {
    try {
      const { city, intent, intended_page_url, auto } = req.body ?? {};
      if (intent !== undefined && intent !== null && !R.INTENTS.includes(intent)) {
        return res.status(400).json({ success: false, error: `Intent must be one of ${R.INTENTS.join(", ")}` });
      }
      if (intended_page_url && !isUrl(intended_page_url)) {
        return res.status(400).json({ success: false, error: "Intended page must be a full https:// URL" });
      }
      if (city && String(city).length > 60) return res.status(400).json({ success: false, error: "City is too long" });
      const autoList = Array.isArray(auto) ? auto.filter((a: string) => ["city", "intent", "page"].includes(a)) : [];
      const ok = await M.setKeywordTags(req.params.id, { city, intent, intended_page_url, auto: autoList });
      if (!ok) return res.status(404).json({ success: false, error: "Keyword not found" });
      res.json({ success: true });
    } catch (err: any) {
      if (M.notInstalled(err)) return notInstalled(res);
      fail(res, "tags", err);
    }
  });

  router.post("/keywords/retag", async (req, res) => {
    try {
      const siteId = siteOf(req);
      if (!siteId) return res.status(400).json({ success: false, error: "site_id is required" });
      const synced = await M.syncTargetKeywords(siteId);
      const tagged = await M.tagKeywords(siteId);
      if (synced === null || tagged < 0) return notInstalled(res);
      res.json({ success: true, data: { ...synced, tagged } });
    } catch (err) {
      fail(res, "retag", err);
    }
  });

  // ── Competing pages ────────────────────────────────────────────────

  router.get("/competing", async (req, res) => {
    try {
      const siteId = siteOf(req);
      if (!siteId) return res.status(400).json({ success: false, error: "site_id is required" });
      const [items, blocks] = await Promise.all([M.openCompeting(siteId), getMetaRewriteBlocks(siteId)]);
      const withCooldown = (url: string) => ({ url, cooldown: blocks.get(R.normalizeUrl(url)) ?? null });
      res.json({
        success: true,
        data: items.map((o) => {
          const d = o.opportunity_details ?? {};
          const pages = Array.isArray(d.pages) ? d.pages : [];
          const stat = (url: string) => pages.find((p: any) => p.url === url) ?? {};
          return {
            id: o.id,
            priority: Number(o.priority) || 3,
            topic: o.topic,
            reasoning: o.reasoning,
            keyword: d.keyword ?? (d.target_keywords ?? [])[0] ?? null,
            created_at: o.created_at,
            primary: { ...withCooldown(d.recommended_primary_url), ...stat(d.recommended_primary_url) },
            competing: (d.competing_urls ?? []).map((u: string) => ({ ...withCooldown(u), ...stat(u) })),
          };
        }),
      });
    } catch (err) {
      fail(res, "competing", err);
    }
  });

  const loadItem = async (req: Request, res: Response) => {
    const opp = await getOpportunityById(req.params.id);
    if (!opp || opp.opportunity_type !== "consolidate_pages") {
      res.status(404).json({ success: false, error: "Competing-pages item not found" });
      return null;
    }
    if (!["planned", "pending", "generated"].includes(String(opp.status))) {
      res.status(409).json({ success: false, error: "This item is already resolved" });
      return null;
    }
    return opp;
  };
  const cooldownProblem = async (siteId: number, urls: string[]) => {
    const blocks = await getMetaRewriteBlocks(siteId);
    const hit = urls.find((u) => blocks.has(R.normalizeUrl(u)));
    return hit ? `${hit}: ${blocks.get(R.normalizeUrl(hit))}` : null;
  };

  router.post("/competing/:id/merge", async (req, res) => {
    try {
      const opp = await loadItem(req, res);
      if (!opp) return;
      const d: any = opp.opportunity_details ?? {};
      const to = String(req.body?.to_url ?? d.recommended_primary_url ?? "").trim();
      const from: string[] = (Array.isArray(req.body?.from_urls) ? req.body.from_urls : d.competing_urls ?? [])
        .map((u: unknown) => String(u ?? "").trim())
        .filter((u: string) => u && u !== to);
      if (!isUrl(to) || !from.length || !from.every(isUrl)) {
        return res.status(400).json({ success: false, error: "Pick the page to keep and at least one page to redirect" });
      }
      const blocked = await cooldownProblem(opp.site_id, from);
      if (blocked) return res.status(409).json({ success: false, error: `Cooldown: ${blocked}` });
      const by = userOf(req);
      if (!(await M.resolveCompeting(opp.id, "merge", by, { to_url: to, from_urls: from }))) {
        return res.status(409).json({ success: false, error: "This item is already resolved" });
      }
      const ids: string[] = [];
      for (const u of from) {
        ids.push(await M.createMergeTask({ site_id: opp.site_id, keyword: d.keyword ?? null, from_url: u, to_url: to, opportunity_id: opp.id, created_by: by }));
      }
      res.json({ success: true, data: { merge_task_ids: ids } });
    } catch (err: any) {
      if (M.notInstalled(err)) return notInstalled(res);
      fail(res, "merge", err);
    }
  });

  router.post("/competing/:id/differentiate", async (req, res) => {
    try {
      const opp = await loadItem(req, res);
      if (!opp) return;
      const d: any = opp.opportunity_details ?? {};
      const all: string[] = [d.recommended_primary_url, ...(d.competing_urls ?? [])].filter(Boolean);
      const urls: string[] = (Array.isArray(req.body?.urls) ? req.body.urls : d.competing_urls ?? [])
        .map((u: unknown) => String(u ?? "").trim())
        .filter((u: string) => all.includes(u));
      if (!urls.length) return res.status(400).json({ success: false, error: "Pick at least one page to differentiate" });
      const blocked = await cooldownProblem(opp.site_id, urls);
      if (blocked) return res.status(409).json({ success: false, error: `Cooldown: ${blocked}` });
      const by = userOf(req);
      if (!(await M.resolveCompeting(opp.id, "differentiate", by, { urls }))) {
        return res.status(409).json({ success: false, error: "This item is already resolved" });
      }
      const keyword = d.keyword ?? "";
      for (const url of urls) {
        const city = R.tagCity(url.replace(/[/_-]+/g, " "));
        await createOpportunity({
          id: randomUUID(),
          site_id: opp.site_id,
          opportunity_type: "refresh_content",
          priority: opp.priority === "High" ? "1" : "2",
          topic: `Differentiate ${url}`,
          description:
            `Differentiate this page so it no longer competes${keyword ? ` for "${keyword}"` : ""} with ` +
            `${all.filter((u) => u !== url).join(", ")}. Make it clearly serve ${city ? `families in ${city}` : "its own service or locality"}: ` +
            `its own headings, FAQs and examples. Do not repeat the other pages' sections.`,
          reasoning: `Chosen on the competing-pages list (Differentiate) by user ${by}.`,
          opportunity_details: { url, target_keywords: d.target_keywords ?? [], differentiate_from: all.filter((u) => u !== url), from_competing: opp.id },
        } as any);
      }
      res.json({ success: true, data: { refresh_briefs: urls.length } });
    } catch (err) {
      fail(res, "differentiate", err);
    }
  });

  router.post("/competing/:id/intended", async (req, res) => {
    try {
      const opp = await loadItem(req, res);
      if (!opp) return;
      const d: any = opp.opportunity_details ?? {};
      const url = String(req.body?.url ?? "").trim();
      const all: string[] = [d.recommended_primary_url, ...(d.competing_urls ?? [])].filter(Boolean);
      if (!all.includes(url)) return res.status(400).json({ success: false, error: "Pick one of the competing pages" });
      const keyword = String(d.keyword ?? (d.target_keywords ?? [])[0] ?? "").trim();
      if (!keyword) return res.status(400).json({ success: false, error: "This item has no keyword" });
      const ok = await M.setIntendedByKeyword(opp.site_id, keyword, url);
      if (!ok) return res.status(404).json({ success: false, error: `"${keyword}" is not a tracked keyword` });
      await M.resolveCompeting(opp.id, "intended", userOf(req), { url, keyword });
      res.json({ success: true });
    } catch (err: any) {
      if (M.notInstalled(err)) return notInstalled(res);
      fail(res, "intended", err);
    }
  });

  // ── Merge tasks ────────────────────────────────────────────────────

  router.get("/merge-tasks", async (req, res) => {
    try {
      const status = ["open", "done", "cancelled"].includes(String(req.query.status)) ? String(req.query.status) : undefined;
      const list = await M.listMergeTasks(siteOf(req) || null, status);
      if (list === null) return res.json({ success: true, data: { installed: false, tasks: [] } });
      res.json({ success: true, data: { installed: true, tasks: list } });
    } catch (err) {
      fail(res, "merge-tasks", err);
    }
  });

  router.post("/merge-tasks/:id/:action(done|cancel)", async (req, res) => {
    try {
      const task = await M.getMergeTask(req.params.id);
      if (!task) return res.status(404).json({ success: false, error: "Merge task not found" });
      const status = req.params.action === "done" ? "done" : "cancelled";
      const ok = await M.closeMergeTask(task.id, status, userOf(req), req.body?.note);
      if (!ok) return res.status(409).json({ success: false, error: "This task is already closed" });
      if (status === "done") {
        // The 301 is live: tracked for impact, and both URLs start the 60-day cooldown
        await recordChange({ site_id: task.site_id, source_type: "merge_task", source_id: task.id, change_type: "merge", urls: [task.from_url, task.to_url] });
      }
      res.json({ success: true });
    } catch (err: any) {
      if (M.notInstalled(err)) return notInstalled(res);
      fail(res, "merge-close", err);
    }
  });

  // ── Brand facts ────────────────────────────────────────────────────

  router.get("/brand-facts", async (req, res) => {
    try {
      const siteId = siteOf(req);
      if (!siteId) return res.status(400).json({ success: false, error: "site_id is required" });
      const [history, prefill] = await Promise.all([
        M.factsHistory(siteId),
        M.prefill(siteId).catch((err) => {
          logger.warn(`[lead-gap] brand facts prefill failed: ${err.message}`);
          return null;
        }),
      ]);
      const live = history[0] ?? null;
      res.json({ success: true, data: { live, history: history.map(({ facts: _f, ...h }) => h), prefill, prompt_text: R.factsText(live?.facts ?? null) } });
    } catch (err) {
      fail(res, "brand-facts", err);
    }
  });

  router.post("/brand-facts", async (req, res) => {
    try {
      const siteId = siteOf(req);
      if (!siteId) return res.status(400).json({ success: false, error: "site_id is required" });
      const f = req.body?.facts;
      const problem = R.factsProblem(f);
      if (problem) return res.status(400).json({ success: false, error: problem });
      const clean: R.BrandFacts = {
        brand_name: String(f.brand_name).trim().slice(0, 80),
        founded_year: f.founded_year ? String(f.founded_year).trim().slice(0, 20) : null,
        caregivers_trained: f.caregivers_trained ? String(f.caregivers_trained).trim().slice(0, 40) : null,
        cities: f.cities.map((c: any) => ({
          name: String(c.name).trim().slice(0, 60),
          prices: (c.prices ?? []).map((p: any) => ({
            service: String(p.service ?? "").trim().slice(0, 60),
            from: Math.round(Number(p.from)),
            to: Math.round(Number(p.to)),
            unit: String(p.unit ?? "PERDAY").toUpperCase().slice(0, 12),
          })),
        })),
        services: f.services.map((s: unknown) => String(s ?? "").trim().slice(0, 80)).filter(Boolean),
        other_facts: (f.other_facts ?? []).map((s: unknown) => String(s ?? "").trim().slice(0, 300)).filter(Boolean),
      };
      const version = await M.saveFacts(siteId, clean, userOf(req), req.body?.note);
      res.json({ success: true, data: { version } });
    } catch (err: any) {
      if (M.notInstalled(err)) return res.status(409).json({ success: false, error: "Brand facts are not installed yet (seo_agent SQL 006 not run)." });
      fail(res, "brand-facts-save", err);
    }
  });

  return router;
}
