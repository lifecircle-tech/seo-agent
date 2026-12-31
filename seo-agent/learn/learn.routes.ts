/**
 * Learn weekly (L8) — API mounted at /seo-agent/learn (requireAuth).
 *
 *   GET  /status                   { installed, week_of, weeks[], enabled, mail_set }
 *   GET  /report?week_of=          the saved "What worked" report for a week (Monday), or null
 *   POST /report/build             { week_of? } rebuild now (lead numbers + parks + report; no mail)
 *   GET  /parks?status=            parked keyword groups (city × topic)
 *   POST /parks/:id/unpark         end a park early
 *   GET  /past?url=&hints=         the PAST RESULTS block a prompt would get for this URL (check only)
 */
import { Router, Request, Response } from "express";
import { AuthRequest, requireAuth } from "../../middleware/auth.middleware.js";
import { logger } from "../utils/logger.js";
import * as R from "./learn.rules.js";
import * as M from "./learn.model.js";
import { MAIN_SITE_ID, buildReport, measureLeads, parkCheck, pastResultsFor } from "./learn.service.js";

const userOf = (req: Request) => String((req as AuthRequest).user?.userId ?? "operator");
const fail = (res: Response, where: string, err: any) => {
  if (M.notInstalled(err)) return res.status(409).json({ success: false, error: "Learn weekly is not installed yet (seo_agent SQL 010 not run)." });
  logger.error(`[learn ${where}] ${err?.message}`);
  res.status(500).json({ success: false, error: "Internal error" });
};
const weekArg = (v: unknown) => (typeof v === "string" && R.isMonday(v) ? v : R.weekOf());

export function learnRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get("/status", async (_req, res) => {
    try {
      const installed = await M.installed();
      res.json({
        success: true,
        data: {
          installed,
          week_of: R.weekOf(),
          weeks: installed ? await M.reportWeeks(MAIN_SITE_ID) : [],
          enabled: process.env.LEARN_WEEKLY === "on",
          mail_set: Boolean(String(process.env.LEARN_MAIL_TO || "").trim()),
          rules: {
            min_delta: R.LEAD_MIN_DELTA,
            min_pct: R.LEAD_MIN_PCT,
            min_signal: R.MIN_SIGNAL,
            park_days: R.PARK_DAYS,
            min_effort_weeks: R.MIN_EFFORT_WEEKS,
            min_effort_items: R.MIN_EFFORT_ITEMS,
          },
        },
      });
    } catch (err) {
      fail(res, "status", err);
    }
  });

  router.get("/report", async (req, res) => {
    try {
      const week = weekArg(req.query.week_of);
      res.json({ success: true, data: { week_of: week, saved: await M.getReport(MAIN_SITE_ID, week) } });
    } catch (err) {
      fail(res, "report", err);
    }
  });

  router.post("/report/build", async (req, res) => {
    try {
      if (!(await M.installed())) return res.status(409).json({ success: false, error: "Learn weekly is not installed yet (seo_agent SQL 010 not run)." });
      const week = weekArg(req.body?.week_of);
      const by = userOf(req);
      const leads = await measureLeads();
      const parked = await parkCheck();
      const report = await buildReport(week, by);
      await M.saveReport(MAIN_SITE_ID, week, report, by);
      res.json({ success: true, data: { week_of: week, leads, parked, saved: await M.getReport(MAIN_SITE_ID, week) } });
    } catch (err) {
      fail(res, "build", err);
    }
  });

  router.get("/parks", async (req, res) => {
    try {
      const status = typeof req.query.status === "string" && ["parked", "unparked", "expired"].includes(req.query.status) ? req.query.status : undefined;
      const list = await M.listParks(MAIN_SITE_ID, status);
      res.json({ success: true, data: list.map((p) => ({ ...p, label: R.groupLabel(p.city, p.topic) })) });
    } catch (err) {
      fail(res, "parks", err);
    }
  });

  router.post("/parks/:id/unpark", async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, error: "Bad park id." });
      const p = await M.getPark(id);
      if (!p) return res.status(404).json({ success: false, error: "Park not found." });
      if (p.status !== "parked") return res.status(409).json({ success: false, error: "This group is no longer parked." });
      await M.unpark(id, userOf(req));
      logger.info(`[learn] ${userOf(req)} unparked ${R.groupLabel(p.city, p.topic)}`);
      res.json({ success: true, data: await M.getPark(id) });
    } catch (err) {
      fail(res, "unpark", err);
    }
  });

  router.get("/past", async (req, res) => {
    try {
      const url = typeof req.query.url === "string" ? req.query.url.slice(0, 1000) : "";
      if (!/^https?:\/\//.test(url)) return res.status(400).json({ success: false, error: "Give a full page URL." });
      const hints = typeof req.query.hints === "string" ? req.query.hints.split(",").map((h) => h.trim()).filter(Boolean).slice(0, 10) : [];
      res.json({ success: true, data: { text: await pastResultsFor(MAIN_SITE_ID, url, hints) } });
    } catch (err) {
      fail(res, "past", err);
    }
  });

  return router;
}
