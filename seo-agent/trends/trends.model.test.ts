import { test } from "node:test";
import assert from "node:assert/strict";
import * as M from "./trends.model.js";

function fakeDb(answers: Array<unknown[] | Error>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    db: {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        const a = answers.shift() ?? [];
        if (a instanceof Error) throw a;
        return [a];
      },
    } as any,
  };
}

test("startRun refuses while a fresh run holds the week, claims it otherwise", async () => {
  const held = fakeDb([[{ status: "running", fresh: 1 }]]);
  M.useDb(held.db);
  assert.equal(await M.startRun("2026-12-28", "2026-12-28 07:00:00", "job"), false);
  assert.equal(held.calls.length, 1);

  const stale = fakeDb([[{ status: "running", fresh: 0 }], { affectedRows: 2 } as any]);
  M.useDb(stale.db);
  assert.equal(await M.startRun("2026-12-28", "2026-12-28 10:00:00", "42"), true);
  assert.match(stale.calls[1].sql, /ON DUPLICATE KEY UPDATE status = 'running'/);
});

test("installed() is false when the tables are missing", async () => {
  M.useDb(fakeDb([Object.assign(new Error("x"), { code: "ER_NO_SUCH_TABLE" })]).db);
  assert.equal(await M.installed(), false);
});

test("spentThisMonth sums sources; addSpend never records a negative cost", async () => {
  const f = fakeDb([[{ source: "trends", calls: 3, cost_inr: "12.50" }, { source: "claude", calls: 2, cost_inr: "7.25" }], { affectedRows: 1 } as any]);
  M.useDb(f.db);
  const s = await M.spentThisMonth("2026-12");
  assert.equal(s.total, 19.75);
  await M.addSpend("2026-12", "claude", -5);
  assert.deepEqual(f.calls[1].params, ["2026-12", "claude", 0]);
});

test("addItems stores a stable hash per url + title and '' for national", async () => {
  const f = fakeDb([{ affectedRows: 1 } as any]);
  M.useDb(f.db);
  await M.addItems("2026-12-28", [
    { source: "news", lang: "en", term: "elder care", title: "T", url: "https://a", snippet: null, score: null, published: null, city_key: "" },
  ]);
  const row = (f.calls[0].params[0] as unknown[][])[0];
  assert.equal(row[1], "");
  assert.match(String(row[7]), /^[0-9a-f]{40}$/);
});
