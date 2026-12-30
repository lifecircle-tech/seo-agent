import { test } from "node:test";
import assert from "node:assert/strict";
import { bestPagePerQuery, gscOnlyQueries } from "./gsc-merge.js";

test("best page per query, totals summed, GSC-only queries kept", () => {
  const ranks = bestPagePerQuery([
    { keys: ["Elder Care Pune", "/elder-care-pune/"], clicks: 5, impressions: 100, position: 6 },
    { keys: ["elder care pune", "/blog/elder-tips/"], clicks: 1, impressions: 300, position: 14 },
    { keys: ["night nurse kothrud", "/home-nursing-pune/"], clicks: 0, impressions: 40, position: 22 },
    { keys: ["rare query", "/x/"], clicks: 0, impressions: 3, position: 50 },
  ]);
  const r = ranks.get("elder care pune")!;
  assert.equal(r.page, "/elder-care-pune/", "most clicks wins, not the last row");
  assert.equal(r.clicks, 6);
  assert.equal(r.impressions, 400);
  assert.equal(r.position, 12); // (6*100 + 14*300) / 400
  assert.equal(r.pages, 2);
  const extra = gscOnlyQueries(ranks, new Set(["elder care pune"]));
  assert.deepEqual(extra.map((e) => e.keyword), ["night nurse kothrud"]);
});
