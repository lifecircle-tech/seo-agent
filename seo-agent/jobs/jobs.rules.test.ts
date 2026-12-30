import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "./jobs.rules.js";

const cols = (o: Partial<R.TokenCols>): R.TokenCols => ({
  input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_5m_tokens: 0, cache_write_1h_tokens: 0, web_search_requests: 0, ...o,
});

test("Claude prices by model, longest prefix, unknown priced high", () => {
  assert.deepEqual(R.priceFor("claude-haiku-5-5"), [0.1, 0.5]);
  assert.deepEqual(R.priceFor("claude-sonnet-5-6"), [2, 10]);
  assert.deepEqual(R.priceFor("claude-opus-5-6"), [4, 20]);
  assert.deepEqual(R.priceFor("claude-opus-5"), [5, 25]);
  assert.deepEqual(R.priceFor("claude-haiku-4-5"), [1, 5]);
  assert.deepEqual(R.priceFor("something-new"), [5, 25]);
  // 1M in + 1M out on Sonnet 5.6 = 12 USD; cache read 1M = 0.2; web search 100 = 1
  assert.equal(R.claudeUsd("claude-sonnet-5-6", cols({ input_tokens: 1e6, output_tokens: 1e6 })), 12);
  assert.ok(Math.abs(R.claudeUsd("claude-sonnet-5-6", cols({ cache_read_tokens: 1e6 })) - 0.2) < 1e-9);
  assert.ok(Math.abs(R.claudeUsd("claude-sonnet-5-6", cols({ web_search_requests: 100 })) - 1) < 1e-9);
});

test("DataForSEO cost, caps, warnings", () => {
  assert.equal(R.dfsUsd({ cost: 0.0125 }), 0.0125);
  assert.equal(R.dfsUsd({}), 0);
  assert.equal(R.capInr("claude", {}), 15000);
  assert.equal(R.capInr("dataforseo", { SEO_CAP_DFS_INR: "5000" }), 5000);
  assert.equal(R.usdInr({}), 86);
  assert.equal(R.capState(11999, 15000).level, "ok");
  assert.equal(R.capState(12000, 15000).level, "warn");
  assert.equal(R.capState(15000, 15000).level, "over");
  assert.deepEqual(R.warningsDue(R.capState(15200, 15000), { warned_80: false, warned_100: false }), [80, 100]);
  assert.deepEqual(R.warningsDue(R.capState(13000, 15000), { warned_80: true, warned_100: false }), []);
  assert.match(new R.BudgetError("claude", 15010, 15000).message, /Monthly SEO budget reached \(Claude: Rs 15,010 of Rs 15,000\)/);
});

test("IST month/day and missed-run check", () => {
  const t = Date.parse("2026-12-31T19:00:00Z"); // 1 Jan 00:30 IST
  assert.equal(R.monthKey(t), "2027-01");
  assert.equal(R.istDay(t), "2027-01-01");
  const due = Date.parse("2027-01-04T03:00:00Z");
  assert.equal(R.isMissed(due, due + 59 * 60_000, null), false, "inside grace");
  assert.equal(R.isMissed(due, due + 61 * 60_000, null), true);
  assert.equal(R.isMissed(due, due + 61 * 60_000, due + 5_000), false, "it ran");
  assert.equal(R.isMissed(due, due + 61 * 60_000, due - 86_400_000), true, "last run was the week before");
});
