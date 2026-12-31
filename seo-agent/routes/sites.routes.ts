/**
 * Sites router — /sites endpoints.
 * Ported from the Next.js dashboard API route:
 *   /api/sites/[site_id]/overview
 *
 * GET /sites/:site_id/overview
 *   Returns avg_position + traffic_sparkline (GSC) + open_alerts count.
 */

import { Router, Request, Response } from "express";
import { pool } from "../../db.js";
import { requireAuth } from "../../middleware/auth.middleware.js";
import { RowDataPacket } from "mysql2/promise";
import { logger } from "../utils/logger.js";
import { getCitiesBySiteId } from "../controllers/cities.controller.js";
import { getSiteBySiteID } from "../controllers/sites.controller.js";
import {
  getCityPerformanceMetrics,
  getSitePerformanceMetrics,
} from "../services/google.service.js";
import { requireForm, SEO_ACCESS } from "../../middleware/seo-access.js";
import { buildOverview } from "../services/site-overview.service.js";
import { missingPagePlan, overviewRange } from "../services/overview-rules.js";
import { randomUUID } from "node:crypto";
import { createOpportunity } from "../controllers/opportunities.controller.js";

const router = Router();

function fmt(d: Date): string {
  return d.toISOString().split("T")[0];
}

// GET /sites/overview — step 10 (F12): every site in one call, numbers built on the server,
// each part with its own ok / failed status. Must stay above the /:site_id routes.
router.get("/overview", requireAuth, requireForm(SEO_ACCESS), async (req: Request, res: Response) => {
  try {
    const range = overviewRange(req.query as Record<string, string>);
    const impactDays = Math.min(Math.max(Number(req.query.impact_days) || 180, 7), 730);
    const weeks = Math.min(Math.max(Number(req.query.weeks) || 12, 1), 52);
    res.json({ success: true, data: await buildOverview(range, { impactDays, weeks }) });
  } catch (err) {
    logger.error("[overview] combined error:", err);
    res.status(500).json({ success: false, error: "Could not load the site list" });
  }
});

// POST /sites/:site_id/page-plan  { city, service } — step 10: "Plan page" for a missing
// service × city. Creates one new_content opportunity (once per URL while it is still open).
router.post("/:site_id/page-plan", requireAuth, requireForm(SEO_ACCESS), async (req: Request, res: Response) => {
  const siteId = Number(req.params.site_id);
  try {
    const site = await getSiteBySiteID(siteId);
    if (!site) return res.status(404).json({ success: false, error: "Unknown site" });
    const plan = missingPagePlan(site.domain, req.body?.city, req.body?.service);
    if (!plan) return res.status(400).json({ success: false, error: "City and service are required" });
    const [open] = await pool.query<RowDataPacket[]>(
      `SELECT id FROM opportunities
       WHERE site_id = ? AND opportunity_type = 'new_content' AND status IN ('planned', 'generated')
         AND JSON_UNQUOTE(JSON_EXTRACT(opportunity_details, '$.url')) = ? LIMIT 1`,
      [siteId, plan.url],
    );
    if (open.length) return res.json({ success: true, data: { id: open[0].id, created: false } });
    const id = randomUUID();
    await createOpportunity({
      id,
      site_id: siteId,
      opportunity_type: "new_content",
      priority: "2",
      topic: plan.topic,
      description: `No page for ${plan.service} in ${plan.city} (missing-pages report).`,
      reasoning: "Planned from the SEO dashboard (missing city page).",
      opportunity_details: {
        url: plan.url,
        title: plan.topic,
        type: "page",
        target_keywords: [plan.keyword],
        city: plan.city,
        found_by: "missing_pages",
      },
    } as any);
    res.status(201).json({ success: true, data: { id, created: true } });
  } catch (err) {
    logger.error("[page-plan] error:", err);
    res.status(500).json({ success: false, error: "Could not plan the page" });
  }
});

// GET /sites/:site_id/overview
router.get("/:site_id/overview", requireAuth, async (req: Request, res: Response) => {
  const { site_id } = req.params;
  const { site_url, start_date, end_date } = req.query as {
    site_url?: string;
    start_date?: string;
    end_date?: string;
  };

  // Open alerts count — direct DB query instead of internal fetch
  let open_alerts = 0;
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS count FROM alerts WHERE status = 'open' AND site_id = ?",
      [Number(site_id)],
    );
    open_alerts = Number(rows[0].count);
  } catch (err) {
    logger.error("[overview] alerts query failed:", err);
  }

  // GSC: avg position + 28-day click sparkline
  let avg_position: number | null = null;
  let traffic_sparkline: Array<{ date: string; clicks: number }> = [];
  let position_sparkline: Array<{ date: string; position: number }> = [];
  let gsc_error: string | null = null;

  try {
    const siteUrl = site_url;
    if (!siteUrl) throw new Error(`Unknown site_id=${site_id}`);

    const end = end_date ? new Date(end_date) : new Date();
    const start = start_date ? new Date(start_date) : new Date(end);
    if (!start_date) start.setDate(end.getDate() - 28);

    const dayCount = Math.max(
      1,
      Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1,
    );

    const overview = await getSitePerformanceMetrics(
      siteUrl,
      { start: fmt(start), end: fmt(end) },
      dayCount,
    );

    avg_position = overview.avg_position ?? null;
    traffic_sparkline = overview.traffic_sparkline;
    position_sparkline = overview.position_sparkline;
  } catch (err) {
    logger.error("[overview] GSC error:", err);
    gsc_error = err instanceof Error ? err.message.slice(0, 200) : "Search Console request failed";
  }

  res.json({
    site_id: Number(site_id),
    avg_position,
    gbp_pack: null,
    avg_rating: null,
    open_alerts,
    traffic_sparkline,
    position_sparkline,
    gsc_error,
    last_updated: new Date().toISOString(),
  });
});

// GET /sites/:site_id/cities/overview
router.get("/:site_id/cities/overview", requireAuth, async (req: Request, res: Response) => {
  const { site_id } = req.params;
  const { start_date, end_date } = req.query as {
    start_date?: string;
    end_date?: string;
  };

  const end = end_date ? new Date(end_date) : new Date();
  const start = start_date ? new Date(start_date) : new Date(end);
  if (!start_date) start.setDate(end.getDate() - 28);

  const dayCount = Math.max(
    1,
    Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1,
  );

  let site: Awaited<ReturnType<typeof getSiteBySiteID>>;
  let cities: string[];
  try {
    site = await getSiteBySiteID(Number(site_id));
    cities = (await getCitiesBySiteId(Number(site_id))).map((city) => city.city);
  } catch (err) {
    logger.error("[cities overview] config error:", err);
    return res.status(500).json({ success: false, error: "Could not load the city list" });
  }

  const city_overview = await Promise.all(
    cities.map(async (city) => {
      try {
      const {
        avg_position,
        avg_impressions,
        traffic_sparkline,
        position_sparkline,
      } = await getCityPerformanceMetrics(
        site?.domain as string,
        city.toLowerCase(),
        {
          start: fmt(start),
          end: fmt(end),
        },
        dayCount,
      );

      return {
        site_id: site?.site_id,
        site_name: site?.brand_name,
        city: city,
        avg_position,
        avg_impressions,
        traffic_sparkline,
        position_sparkline,
        error: null as string | null,
      };
      } catch (err) {
        // F12: a failed city says so instead of showing as "no data"
        logger.error(`[cities overview] GSC error for ${city}:`, err);
        return {
          site_id: site?.site_id,
          site_name: site?.brand_name,
          city,
          avg_position: null,
          avg_impressions: null,
          traffic_sparkline: [],
          position_sparkline: [],
          error: err instanceof Error ? err.message.slice(0, 200) : "Search Console request failed",
        };
      }
    }),
  );

  res.json(city_overview);
});

export { router as sitesRouter };
