/**
 * Jobs page (Step 0b) — view only, mounted at /seo-agent/jobs (login + SEO dashboard access).
 *
 *   GET /status            { installed, host, jobs[] (schedule, next run, last run, failures 7 d), spend }
 *   GET /runs?job=&status=&limit=   run history, newest first (max 200)
 */
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware.js";
import { requireForm, SEO_ACCESS } from "../../middleware/seo-access.js";
import { logger } from "../utils/logger.js";
import * as M from "./jobs.model.js";
import { jobsOverview, jobKeys } from "./runner.js";
import { spendState } from "./budget.js";

const STATUSES = new Set(["running", "ok", "partial", "failed", "skipped"]);

export function jobsRouter(): Router {
  const router = Router();
  router.use(requireAuth, requireForm(SEO_ACCESS));

  router.get("/status", async (_req, res) => {
    try {
      const [overview, spend] = await Promise.all([jobsOverview(), spendState()]);
      res.json({ success: true, data: { ...overview, spend } });
    } catch (err: any) {
      logger.error(`[jobs status] ${err?.message}`);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  });

  router.get("/runs", async (req, res) => {
    try {
      const job = typeof req.query.job === "string" && jobKeys().includes(req.query.job) ? req.query.job : undefined;
      const status = typeof req.query.status === "string" && STATUSES.has(req.query.status) ? req.query.status : undefined;
      const runs = await M.listRuns({ jobKey: job, status, limit: Number(req.query.limit) || 50 });
      res.json({ success: true, data: runs });
    } catch (err: any) {
      if (M.notInstalled(err)) return res.json({ success: true, data: [] });
      logger.error(`[jobs runs] ${err?.message}`);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  });

  return router;
}
