/**
 * Trend watch (L7t) — API for the Trends tab, mounted at /seo-agent/trends (requireAuth: the web
 * app's JWT; Template → /web/seo-agent/trends/... through hp-backend's /seo-agent proxy).
 *
 *   GET   /status                       { installed, cap_inr, month, spent_inr, by_source, runs }
 *   GET   /briefs?week_of=              briefs of a week (default: latest run) + their drafts
 *   GET   /items?week_of=&city_key=     raw items (headlines, links, rising queries) for a city
 *   POST  /run                          { week_of? } run the Monday job now (Monday dates only)
 *   POST  /briefs/:id/topics/:idx/draft { kind: gbp | opportunity | social }
 *   POST  /keywords                     { keyword } → keyword store, source = trend
 *   GET   /terms     POST /terms     PATCH /terms/:id        watch-list (edits logged)
 *   GET   /calendar  POST /calendar  PATCH /calendar/:id     awareness days (edits logged)
 *   GET   /log                          last 100 watch-list / calendar edits
 */
import { replyWithin, STILL_RUNNING } from "../services/reply-within.js";
import { Router, Request, Response } from "express";
import { AuthRequest, requireAuth } from "../../middleware/auth.middleware.js";
import { logger } from "../utils/logger.js";
import { addTrendKeyword } from "../lead-gap/lead-gap.model.js";
import * as R from "./trends.rules.js";
import * as M from "./trends.model.js";
import { CAP_INR, runWeek } from "./trends.job.js";
import { DraftError, KINDS, Kind, SITE_ID, draftIt } from "./trends.draft.js";

const userOf = (req: Request) => String((req as AuthRequest).user?.userId ?? "operator");
const fail = (res: Response, where: string, err: any) => {
  if (err instanceof R.CapReached) return res.status(409).json({ success: false, error: err.message });
  if (err instanceof DraftError) return res.status(err.status).json({ success: false, error: err.message });
  if (M.notInstalled(err)) return res.status(409).json({ success: false, error: "Trend watch is not installed yet (seo_agent SQL 007 not run)." });
  logger.error(`[trends ${where}] ${err?.message}`);
  res.status(500).json({ success: false, error: "Internal error" });
};
const flag = (v: unknown) => (v === undefined ? undefined : v ? 1 : 0);
const LANGS = ["en", "hi", "te"];
const CATEGORIES = ["core", "condition", "scheme", "economy", "jobs"];

function termInput(b: any, partial: boolean): Record<string, unknown> | string {
  const out: Record<string, unknown> = {};
  if (b.term !== undefined || !partial) {
    const t = String(b.term ?? "").trim().replace(/\s+/g, " ");
    if (!t || t.length > 120) return "Enter a term of up to 120 characters.";
    out.term = t;
  }
  if (b.lang !== undefined || !partial) {
    const l = String(b.lang ?? "en");
    if (!LANGS.includes(l)) return "Language must be en, hi or te.";
    out.lang = l;
  }
  if (b.category !== undefined || !partial) {
    const c = String(b.category ?? "core");
    if (!CATEGORIES.includes(c)) return `Category must be one of ${CATEGORIES.join(", ")}.`;
    out.category = c;
  }
  for (const k of ["use_trends", "use_news", "use_community", "active"]) if (flag(b[k]) !== undefined) out[k] = flag(b[k]);
  if (out.lang && out.lang !== "en") {
    out.use_trends = 0;
    out.use_community = 0;
  }
  return out;
}

function calendarInput(b: any, partial: boolean): Record<string, unknown> | string {
  const out: Record<string, unknown> = {};
  if (b.name !== undefined || !partial) {
    const n = String(b.name ?? "").trim();
    if (!n || n.length > 120) return "Enter a name of up to 120 characters.";
    out.name = n;
  }
  if (b.month_day !== undefined || b.on_date !== undefined || !partial) {
    const md = b.month_day ? String(b.month_day) : null;
    const od = b.on_date ? String(b.on_date) : null;
    if (md && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(md)) return "Every-year date must be MM-DD.";
    if (od && !/^\d{4}-\d{2}-\d{2}$/.test(od)) return "One-off date must be YYYY-MM-DD.";
    if (!md === !od) return "Give either an every-year date (MM-DD) or a one-off date, not both.";
    out.month_day = md;
    out.on_date = od;
  }
  if (b.theme !== undefined) out.theme = String(b.theme ?? "").trim().slice(0, 255) || null;
  if (flag(b.active) !== undefined) out.active = flag(b.active);
  return out;
}

export function trendsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get("/status", async (_req, res) => {
    try {
      if (!(await M.installed())) return res.json({ success: true, data: { installed: false, cap_inr: CAP_INR } });
      const month = R.monthOf();
      const spent = await M.spentThisMonth(month);
      res.json({ success: true, data: { installed: true, cap_inr: CAP_INR, month, spent_inr: spent.total, by_source: spent.by, runs: await M.listRuns() } });
    } catch (err) {
      fail(res, "status", err);
    }
  });

  router.get("/briefs", async (req, res) => {
    try {
      let week = String(req.query.week_of ?? "");
      if (!R.isMonday(week)) week = (await M.listRuns(1))[0]?.week_of ?? R.weekOf();
      const briefs = await M.briefsFor(week);
      const drafts = await M.draftsFor(briefs.map((b) => b.id));
      res.json({ success: true, data: { week_of: week, run: await M.getRun(week), briefs, drafts } });
    } catch (err) {
      fail(res, "briefs", err);
    }
  });

  router.get("/items", async (req, res) => {
    try {
      const week = String(req.query.week_of ?? "");
      if (!R.isMonday(week)) return res.status(400).json({ success: false, error: "week_of must be a Monday (YYYY-MM-DD)." });
      const city = req.query.city_key == null ? null : String(req.query.city_key).slice(0, 40);
      res.json({ success: true, data: await M.itemsFor(week, city) });
    } catch (err) {
      fail(res, "items", err);
    }
  });

  router.post("/run", async (req, res) => {
    try {
      const w = req.body?.week_of ? String(req.body.week_of) : R.weekOf();
      if (!R.isMonday(w)) return res.status(400).json({ success: false, error: "week_of must be a Monday (YYYY-MM-DD)." });
      if (w > R.weekOf()) return res.status(400).json({ success: false, error: "That week has not started yet." });
      const r = await replyWithin(`trends:${w}`, () => runWeek(w, userOf(req)));
      res.json({ success: true, data: r.done ? r.result : { week: w, skipped: STILL_RUNNING } });
    } catch (err) {
      fail(res, "run", err);
    }
  });

  router.post("/briefs/:id/topics/:idx/draft", async (req, res) => {
    try {
      const kind = String(req.body?.kind ?? "") as Kind;
      if (!KINDS.includes(kind)) return res.status(400).json({ success: false, error: "kind must be gbp, opportunity or social." });
      res.json({ success: true, data: await draftIt(Number(req.params.id), Number(req.params.idx), kind, userOf(req)) });
    } catch (err) {
      fail(res, "draft", err);
    }
  });

  router.post("/keywords", async (req, res) => {
    try {
      const k = String(req.body?.keyword ?? "").trim();
      if (!k || k.length > 200) return res.status(400).json({ success: false, error: "Enter a keyword of up to 200 characters." });
      const r = await addTrendKeyword(SITE_ID, k);
      if (r === null) return res.status(409).json({ success: false, error: "Keyword tags are not installed yet (seo_agent SQL 006 not run)." });
      res.json({ success: true, data: { result: r } });
    } catch (err) {
      fail(res, "keywords", err);
    }
  });

  router.get("/terms", async (_req, res) => {
    try {
      res.json({ success: true, data: await M.listTerms() });
    } catch (err) {
      fail(res, "terms", err);
    }
  });
  router.post("/terms", async (req, res) => {
    try {
      const d = termInput(req.body ?? {}, false);
      if (typeof d === "string") return res.status(400).json({ success: false, error: d });
      res.json({ success: true, data: { id: await M.saveTerm(null, d, userOf(req)) } });
    } catch (err: any) {
      if (err?.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, error: "That term is already on the list." });
      fail(res, "terms add", err);
    }
  });
  router.patch("/terms/:id", async (req, res) => {
    try {
      const d = termInput(req.body ?? {}, true);
      if (typeof d === "string") return res.status(400).json({ success: false, error: d });
      const id = await M.saveTerm(Number(req.params.id), d, userOf(req));
      if (!id) return res.status(404).json({ success: false, error: "Term not found." });
      res.json({ success: true, data: { id } });
    } catch (err: any) {
      if (err?.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, error: "That term is already on the list." });
      fail(res, "terms edit", err);
    }
  });

  router.get("/calendar", async (_req, res) => {
    try {
      res.json({ success: true, data: await M.listCalendar() });
    } catch (err) {
      fail(res, "calendar", err);
    }
  });
  router.post("/calendar", async (req, res) => {
    try {
      const d = calendarInput(req.body ?? {}, false);
      if (typeof d === "string") return res.status(400).json({ success: false, error: d });
      res.json({ success: true, data: { id: await M.saveCalendar(null, d, userOf(req)) } });
    } catch (err: any) {
      if (err?.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, error: "A day with that name already exists." });
      fail(res, "calendar add", err);
    }
  });
  router.patch("/calendar/:id", async (req, res) => {
    try {
      const d = calendarInput(req.body ?? {}, true);
      if (typeof d === "string") return res.status(400).json({ success: false, error: d });
      const id = await M.saveCalendar(Number(req.params.id), d, userOf(req));
      if (!id) return res.status(404).json({ success: false, error: "Day not found." });
      res.json({ success: true, data: { id } });
    } catch (err: any) {
      if (err?.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, error: "A day with that name already exists." });
      fail(res, "calendar edit", err);
    }
  });

  router.get("/log", async (_req, res) => {
    try {
      res.json({ success: true, data: await M.editLog() });
    } catch (err) {
      fail(res, "log", err);
    }
  });

  return router;
}
