/**
 * Step 10 (F12) — one combined overview for every site, built on the server:
 * Search Console totals + sparklines, open alerts, change markers, impact summary and rank trend.
 * Each part loads on its own; a failed part says "failed" instead of looking like "no data".
 * Alerts and change markers use one query for all sites (no N+1).
 */
import { RowDataPacket } from "mysql2/promise";
import { pool } from "../../db.js";
import { getSitePerformanceMetrics } from "./google.service.js";
import { summarizeImpact } from "./change-impact.service.js";
import { getSiteRankTrend } from "./rank-history.service.js";
import { getCitiesBySiteId } from "../controllers/cities.controller.js";
import { changeMarkers, ChangeMarker, Part, settle, sumClicks } from "./overview-rules.js";

type Spark = { traffic_sparkline: Array<{ date: string; clicks: number }>; position_sparkline: Array<{ date: string; position: number }>; avg_position: number | null };

export interface OverviewDeps {
  sites(): Promise<Array<{ site_id: number; domain: string; brand_name?: string | null }>>;
  gsc(domain: string, range: { start: string; end: string }, days: number): Promise<Spark>;
  openAlerts(siteIds: number[]): Promise<Map<number, number>>;
  changes(siteIds: number[], start: string, end: string): Promise<Array<{ site_id: number; changed_at: Date | string; change_type: string }>>;
  impact(siteId: number, days: number): Promise<unknown>;
  trend(siteId: number, weeks: number): Promise<unknown[]>;
}

const defaultDeps: OverviewDeps = {
  async sites() {
    const [rows] = await pool.query<RowDataPacket[]>("SELECT site_id, domain, brand_name FROM sites_config ORDER BY site_id ASC");
    return rows as any;
  },
  async gsc(domain, range, days) {
    const m = await getSitePerformanceMetrics(domain, range, days);
    return { avg_position: m.avg_position ?? null, traffic_sparkline: m.traffic_sparkline, position_sparkline: m.position_sparkline };
  },
  async openAlerts(siteIds) {
    const out = new Map<number, number>();
    if (!siteIds.length) return out;
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT site_id, COUNT(*) AS n FROM alerts WHERE status = 'open' AND site_id IN (?) GROUP BY site_id",
      [siteIds],
    );
    for (const r of rows) out.set(Number(r.site_id), Number(r.n));
    return out;
  },
  async changes(siteIds, start, end) {
    if (!siteIds.length) return [];
    // changed_at is stored in UTC; widen by a day each side and let changeMarkers cut by IST date.
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT site_id, changed_at, change_type FROM change_impact
       WHERE site_id IN (?) AND changed_at >= ? - INTERVAL 1 DAY AND changed_at < ? + INTERVAL 2 DAY`,
      [siteIds, start, end],
    );
    return rows as any;
  },
  impact: (siteId, days) => summarizeImpact(siteId, days),
  async trend(siteId, weeks) {
    const rows: any[] = (await getCitiesBySiteId(siteId)) ?? [];
    const cities = [...new Set(rows.map((c) => String(c.city ?? "").trim()).filter(Boolean))];
    return getSiteRankTrend(siteId, weeks, cities);
  },
};

export interface SiteOverview {
  site_id: number;
  site: string;
  domain: string;
  gsc: Part<{ total_clicks: number; avg_position: number | null; traffic_sparkline: Spark["traffic_sparkline"]; position_sparkline: Spark["position_sparkline"] }>;
  open_alerts: number | null;
  markers: ChangeMarker[];
  impact: Part<unknown>;
  rank_trend: Part<unknown[]>;
}

export async function buildOverview(
  range: { start: string; end: string; days: number },
  opts: { impactDays: number; weeks: number },
  deps: OverviewDeps = defaultDeps,
) {
  const sites = await deps.sites();
  const ids = sites.map((s) => Number(s.site_id));
  const [alerts, changes] = await Promise.all([settle(() => deps.openAlerts(ids)), settle(() => deps.changes(ids, range.start, range.end))]);

  const perSite: SiteOverview[] = await Promise.all(
    sites.map(async (s) => {
      const id = Number(s.site_id);
      const [gsc, impact, rank_trend] = await Promise.all([
        settle(async () => {
          if (!s.domain) throw new Error("No domain set for this site in Config");
          const m = await deps.gsc(s.domain, range, range.days);
          return { total_clicks: sumClicks(m.traffic_sparkline), ...m };
        }),
        settle(() => deps.impact(id, opts.impactDays)),
        settle(() => deps.trend(id, opts.weeks)),
      ]);
      return {
        site_id: id,
        site: s.brand_name || s.domain,
        domain: s.domain,
        gsc,
        open_alerts: alerts.status === "ok" ? alerts.data.get(id) ?? 0 : null,
        markers: changes.status === "ok" ? changeMarkers(changes.data.filter((c) => Number(c.site_id) === id), range.start, range.end) : [],
        impact,
        rank_trend,
      };
    }),
  );

  const okGsc = perSite.filter((s) => s.gsc.status === "ok");
  return {
    range,
    sites: perSite,
    totals: {
      clicks: okGsc.reduce((sum, s) => sum + (s.gsc.status === "ok" ? s.gsc.data.total_clicks : 0), 0),
      open_alerts: alerts.status === "ok" ? [...alerts.data.values()].reduce((a, b) => a + b, 0) : null,
      sites_failed: perSite.length - okGsc.length,
    },
    markers_status: changes.status,
  };
}
