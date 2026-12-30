import { test } from "node:test";
import assert from "node:assert/strict";
import * as M from "./learn.model.js";
import { useDbs as useLeadGapDbs } from "../lead-gap/lead-gap.model.js";
import { measureLeads, pastResultsFor, learnRanker } from "./learn.service.js";

type Call = { sql: string; params: unknown[] };
function fake(handler: (sql: string, params: unknown[]) => unknown[] | { affectedRows: number }) {
  const calls: Call[] = [];
  return {
    calls,
    db: {
      async query(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        return [handler(sql, params), []] as any;
      },
    } as any,
  };
}

const lcCities = (sql: string) => (/n_master_cities WHERE status/.test(sql) ? [{ id: 5, name: "Pune" }, { id: 1, name: "Hyderabad" }] : []);

test("measureLeads counts forms and taps per page and window, then saves the verdict", async () => {
  const seo = fake((sql) => {
    if (/FROM change_impact\s+WHERE leads_measured_at IS NULL/.test(sql))
      return [{
        id: "c1", site_id: 1, url: "https://lifecircle.in/dementia-care-pune/", change_type: "page_updated", status: "measured",
        before_start: "2026-09-03", before_end: "2026-09-30", after_start: "2026-10-02", after_end: "2026-10-29",
        before_clicks: 10, after_clicks: 11, city: null, topic: null,
      }];
    if (/^UPDATE change_impact/.test(sql)) return { affectedRows: 1 };
    return [];
  });
  const lc = fake((sql) => {
    if (/FROM n_pca_intake i/.test(sql))
      return [
        { day: "2026-09-10", page_url: "https://lifecircle.in/dementia-care-pune/?utm_source=x", qualified: 1 },
        { day: "2026-10-05", page_url: "https://lifecircle.in/Dementia-Care-Pune", qualified: 1 },
        { day: "2026-10-06", page_url: "https://lifecircle.in/dementia-care-pune/", qualified: 1 },
        { day: "2026-10-07", page_url: "https://lifecircle.in/dementia-care-pune/", qualified: 1 },
        { day: "2026-10-08", page_url: "https://lifecircle.in/other-page/", qualified: 1 },
        { day: "2026-10-01", page_url: "https://lifecircle.in/dementia-care-pune/", qualified: 1 }, // change day: in neither window
      ];
    if (/FROM n_site_page_stat/.test(sql)) return [{ day: "2026-10-03", path: "/dementia-care-pune/", taps: 4 }];
    return lcCities(sql);
  });
  M.useDbs(seo.db, lc.db);
  useLeadGapDbs(seo.db, lc.db);
  const out = await measureLeads();
  assert.deepEqual(out, { measured: 1, qualified: 1, leads: 0, clicks_only: 0 });
  const upd = seo.calls.find((c) => /^UPDATE change_impact/.test(c.sql))!;
  // city, topic, before/after leads, before/after qualified, before/after taps, verdict, basis, id
  assert.deepEqual(upd.params, ["Pune", "dementia", 1, 3, 1, 3, 0, 4, "improved", "qualified", "c1"]);
});

test("pastResultsFor never throws and falls back when the SQL has not run", async () => {
  const missing = Object.assign(new Error("no col"), { code: "ER_BAD_FIELD_ERROR" });
  const seo = { async query() { throw missing; } } as any;
  const lc = fake(lcCities);
  M.useDbs(seo, lc.db);
  useLeadGapDbs(seo, lc.db);
  assert.match(await pastResultsFor(1, "https://lifecircle.in/elder-care-pune/"), /^No past results/);
});

test("learnRanker skips parked groups and lifts change types that worked", async () => {
  const seo = fake((sql) => {
    if (/FROM learn_park/.test(sql)) return [{ id: 1, site_id: 1, city: "Pune", topic: "dementia", status: "parked", park_until: "2099-01-01", parked_at: "2026-12-01", change_ids: "[]" }];
    if (/SELECT lead_verdict, lead_basis FROM change_impact/.test(sql)) return [{ lead_verdict: "improved", lead_basis: "qualified" }, { lead_verdict: "improved", lead_basis: "leads" }];
    return [];
  });
  const lc = fake(lcCities);
  M.useDbs(seo.db, lc.db);
  useLeadGapDbs(seo.db, lc.db);
  const r = await learnRanker(1);
  assert.equal(await r.factor({ opportunity_type: "refresh_content", url: "https://lifecircle.in/dementia-care-pune/" }), 0);
  assert.equal(await r.factor({ opportunity_type: "refresh_content", url: "https://lifecircle.in/home-nursing-pune/" }), 1.25);
  assert.equal(await r.factor({ opportunity_type: "refresh_content", url: "https://lifecircle.in/about-us/" }), 1);
});
