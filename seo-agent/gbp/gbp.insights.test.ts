/** syncInsights with a fake DB and a fake Google: nothing real is touched. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as model from "./gbp.model.js";
import * as R from "./gbp.rules.js";
import { syncInsights } from "./gbp.jobs.js";

const inserts: any[][] = [];
model.useDb({
  query: (async (sql: string, params: any[] = []) => {
    if (/INSERT INTO n_gbp_daily/.test(sql)) {
      inserts.push(params);
      return [{ affectedRows: 1 }];
    }
    return [/FROM n_gbp_location/.test(sql) ? [{ location_name: "locations/1" }, { location_name: "locations/2" }] : []];
  }) as any,
});

test("one run reads enough days for the 28-day totals; one failing profile does not stop the rest", async () => {
  const ranges: string[][] = [];
  const out = await syncInsights(undefined, async (loc, _m, from, to) => {
    ranges.push([from, to]);
    if (loc === "locations/1") throw new Error("PERMISSION_DENIED");
    const [year, month, day] = to.split("-").map(Number);
    return { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [{ dailyMetric: "CALL_CLICKS", timeSeries: { datedValues: [{ date: { year, month, day }, value: "7" }] } }] }] };
  });
  const yesterday = R.addDays(R.istDay(), -1);
  assert.deepEqual(ranges[0], [R.addDays(yesterday, -29), yesterday]);
  assert.deepEqual(out, { profiles: 1, rows: 1, errors: 1, error: "PERMISSION_DENIED" });
  assert.equal(inserts.length, 1);
  assert.deepEqual([inserts[0][0], inserts[0][1], inserts[0][4]], ["locations/2", yesterday, 7]);
});
