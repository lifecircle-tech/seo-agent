import { test } from "node:test";
import assert from "node:assert/strict";
import { bandCondition, changeMarkers, hasPageCondition, overviewRange, settle, sumClicks } from "./overview-rules.js";
import { buildOverview, OverviewDeps } from "./site-overview.service.js";

test("keyword filters: bands and has page", () => {
  assert.equal(bandCondition("1-3"), "k.position BETWEEN 1 AND 3");
  assert.match(bandCondition("none")!, /IS NULL OR k.position = 0/);
  assert.equal(bandCondition("drop table"), null);
  assert.match(hasPageCondition("yes")!, /^\(k.intended_page_url IS NOT NULL/);
  assert.match(hasPageCondition("no")!, /^NOT \(/);
  assert.equal(hasPageCondition(""), null);
});

test("markers group by IST day inside the range; totals sum on the server", () => {
  const rows = [
    { changed_at: "2026-12-01T20:00:00Z", change_type: "meta_rewrite" }, // 02-12 in IST
    { changed_at: "2026-12-02T05:00:00Z", change_type: "meta_rewrite" },
    { changed_at: "2026-12-02T06:00:00Z", change_type: "page_updated" },
    { changed_at: "2026-11-01T06:00:00Z", change_type: "canonical" }, // outside
  ];
  const m = changeMarkers(rows, "2026-11-20", "2026-12-10");
  assert.equal(m.length, 1);
  assert.equal(m[0].date, "02-12-2026");
  assert.equal(m[0].count, 3);
  assert.equal(m[0].label, "3 changes live: 2 meta rewrites, 1 page rewrite");
  assert.equal(sumClicks([{ clicks: 3 }, { clicks: null }, { clicks: 4 }]), 7);
});

test("range defaults to 30 days ending 3 days ago and rejects bad dates", () => {
  const r = overviewRange({}, new Date("2026-12-30T06:00:00Z"));
  assert.equal(r.end, "2026-12-27");
  assert.equal(r.start, "2026-11-27");
  assert.equal(r.days, 31);
  assert.equal(overviewRange({ start_date: "2026-12-10", end_date: "x" }, new Date("2026-12-30T06:00:00Z")).end, "2026-12-27");
  assert.equal(overviewRange({ start_date: "2026-12-20", end_date: "2026-12-10" }).start, "2026-12-10");
});

test("combined overview: one failed part says failed, others still load; alerts in one call", async () => {
  let alertCalls = 0;
  const deps: OverviewDeps = {
    sites: async () => [{ site_id: 1, domain: "https://a.in/", brand_name: "A" }, { site_id: 2, domain: "https://b.in/" }],
    gsc: async (d) => {
      if (d.includes("b.in")) throw new Error("User does not have sufficient permission");
      return { avg_position: 8.2, traffic_sparkline: [{ date: "01-12-2026", clicks: 5 }, { date: "02-12-2026", clicks: 7 }], position_sparkline: [] };
    },
    openAlerts: async () => { alertCalls++; return new Map([[1, 2]]); },
    changes: async () => [{ site_id: 1, changed_at: "2026-12-02T05:00:00Z", change_type: "canonical" }],
    impact: async (id) => { if (id === 1) throw new Error("db down"); return { tracked: 0 }; },
    trend: async () => [],
  };
  const o = await buildOverview({ start: "2026-12-01", end: "2026-12-10", days: 10 }, { impactDays: 180, weeks: 12 }, deps);
  assert.equal(alertCalls, 1);
  const [a, b] = o.sites;
  assert.equal(a.gsc.status, "ok");
  assert.equal(a.gsc.status === "ok" && a.gsc.data.total_clicks, 12);
  assert.equal(a.open_alerts, 2);
  assert.equal(a.markers.length, 1);
  assert.equal(a.impact.status, "failed");
  assert.equal(b.gsc.status, "failed");
  assert.match(b.gsc.status === "failed" ? b.gsc.error : "", /permission/);
  assert.equal(b.open_alerts, 0);
  assert.equal(b.impact.status, "ok");
  assert.equal(o.totals.clicks, 12);
  assert.equal(o.totals.sites_failed, 1);
  assert.equal((await settle(async () => { throw "x"; })).status, "failed");
});

test("missing page plan: url, keyword; bad input refused", async () => {
  const { missingPagePlan } = await import("./overview-rules.js");
  const p = missingPagePlan("https://www.lifecircle.in/", "Pune", "Live-In Care");
  assert.deepEqual(p, { url: "https://www.lifecircle.in/live-in-care-pune/", keyword: "live-in care in pune", topic: "Live-In Care in Pune", city: "Pune", service: "Live-In Care" });
  assert.equal(missingPagePlan("", "Pune", "Nursing"), null);
  assert.equal(missingPagePlan("https://x.in", "P", "Nursing"), null);
});
