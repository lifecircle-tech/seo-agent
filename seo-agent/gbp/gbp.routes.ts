/**
 * GBP engine (L5) — the GBP screen's API, mounted at /seo-agent/gbp (requireAuth: the web app's JWT).
 * The web app reaches it through hp-backend's /seo-agent proxy (Template → /web/seo-agent/gbp/...).
 *
 *   GET  /overview                 profiles (health, mapped cities, last 7/28 days of calls etc.),
 *                                  the city map, review and ask counts
 *   POST /city-map/:cityId         { location_name | null }      set or clear a city's profile
 *   POST /locations/update         { location_name, review_url?, is_active? }
 *   GET  /reviews?days=30&location=&low=1
 *   POST /reviews/cm-note          { review_name, note }         the CM's note on a 1-2 star review
 *   POST /sync-profiles            run the profile sync now (after a profile is added on Google)
 *
 * Replies, posts and name fixes are approved in the existing approvals queue (types gbp_*).
 */
import { Router, Request, Response } from "express";
import { AuthRequest, requireAuth } from "../../middleware/auth.middleware.js";
import * as R from "./gbp.rules.js";
import * as model from "./gbp.model.js";
import { syncInsights, syncProfiles } from "./gbp.jobs.js";

const fail = (res: Response, where: string, err: any) => {
  console.error(`[gbp ${where}]`, err?.message);
  res.status(500).json({ success: false, error: "Internal error" });
};

export function gbpRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get("/overview", async (_req: Request, res: Response) => {
    try {
      const today = R.istDay();
      const to = R.addDays(today, -1);
      const [locations, cityMap, d7, d28, reviews, asks] = await Promise.all([
        model.listLocations(),
        model.cityMap(),
        model.dailyTotals(R.addDays(to, -6), to),
        model.dailyTotals(R.addDays(to, -27), to),
        model.reviewStats(),
        model.askStats(R.addDays(today, -27)),
      ]);
      const by = <T extends { location_name: string }>(list: T[]) => new Map(list.map((x) => [x.location_name, x]));
      const m7 = by(d7 as any[]);
      const m28 = by(d28 as any[]);
      const mr = by(reviews as any[]);
      res.json({
        success: true,
        data: {
          locations: locations.map((l) => ({
            ...l,
            review_link: R.reviewUrl(l),
            last7: m7.get(l.location_name) ?? null,
            last28: m28.get(l.location_name) ?? null,
            reviews: mr.get(l.location_name) ?? null,
          })),
          city_map: cityMap,
          asks,
          insights_to: to,
        },
      });
    } catch (err) {
      fail(res, "overview", err);
    }
  });

  router.post("/city-map/:cityId", async (req: Request, res: Response) => {
    const cityId = Number(req.params.cityId);
    const locationName = req.body?.location_name ? String(req.body.location_name) : null;
    if (!Number.isInteger(cityId) || cityId <= 0) return void res.status(400).json({ success: false, error: "Bad city" });
    try {
      if (locationName && !(await model.getLocation(locationName))) return void res.status(404).json({ success: false, error: "Unknown profile" });
      await model.setCityMap(cityId, locationName, Number((req as AuthRequest).user?.userId) || null, R.istNow());
      res.json({ success: true });
    } catch (err) {
      fail(res, "city-map", err);
    }
  });

  router.post("/locations/update", async (req: Request, res: Response) => {
    const b = req.body ?? {};
    const name = String(b.location_name || "");
    const reviewUrl = b.review_url === undefined ? undefined : String(b.review_url || "").trim() || null;
    if (reviewUrl && !/^https:\/\//i.test(reviewUrl)) return void res.status(400).json({ success: false, error: "The review link must start with https://" });
    try {
      const n = await model.setLocationFields(name, { review_url: reviewUrl, is_active: b.is_active === undefined ? undefined : Boolean(b.is_active) });
      if (!n) return void res.status(404).json({ success: false, error: "Unknown profile or nothing to change" });
      res.json({ success: true });
    } catch (err) {
      fail(res, "locations/update", err);
    }
  });

  router.get("/reviews", async (req: Request, res: Response) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    try {
      const list = await model.listReviews({
        from: R.addDays(R.istDay(), -days),
        location: req.query.location ? String(req.query.location) : undefined,
        low: req.query.low === "1",
      });
      res.json({ success: true, data: list });
    } catch (err) {
      fail(res, "reviews", err);
    }
  });

  router.post("/reviews/cm-note", async (req: Request, res: Response) => {
    const name = String(req.body?.review_name || "");
    const note = String(req.body?.note || "").trim();
    if (note.length < 10) return void res.status(400).json({ success: false, error: "Write what was done (at least 10 characters)" });
    try {
      const n = await model.setCmNote(name, note.slice(0, 2000), Number((req as AuthRequest).user?.userId) || null, R.istNow());
      if (!n) return void res.status(404).json({ success: false, error: "Review not found" });
      res.json({ success: true });
    } catch (err) {
      fail(res, "cm-note", err);
    }
  });

  router.post("/sync-profiles", async (_req: Request, res: Response) => {
    try {
      const data = await syncProfiles();
      if (data.error) return void res.status(502).json({ success: false, error: `Google profiles could not be read: ${data.error}`, data });
      const insights = await syncInsights();
      if (insights.error && !insights.profiles) {
        return void res.status(502).json({ success: false, error: `Profiles synced, but calls and clicks could not be read: ${insights.error}`, data });
      }
      res.json({ success: true, data: { ...data, errors: data.errors + insights.errors, insights } });
    } catch (err) {
      fail(res, "sync-profiles", err);
    }
  });

  return router;
}
