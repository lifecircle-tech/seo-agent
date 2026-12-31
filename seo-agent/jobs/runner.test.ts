process.env.CRON_ENABLED = "false";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as M from "./jobs.model.js";
import { usePoster } from "./jobs.slack.js";
import { defineJob, runJob, checkMissed, resetRegistry, setExpected } from "./runner.js";
import { assertBudget, recordSpend, resetBudgetCache, BudgetError } from "./budget.js";
import { logger } from "../utils/logger.js";

type Row = Record<string, any>;
function fakeDb(opts: { lockFree?: boolean; spend?: Row[] } = {}) {
  const runs: Row[] = [];
  const alerts = new Set<string>();
  const spend: Row[] = opts.spend ?? [];
  const sqls: string[] = [];
  const query = async (sql: string, p: any[] = []) => {
    sqls.push(sql);
    if (/^INSERT INTO seo_job_run .*'running'/s.test(sql)) { runs.push({ id: runs.length + 1, job_key: p[0], status: "running" }); return [{ insertId: runs.length }]; }
    if (/^INSERT INTO seo_job_run/.test(sql)) { runs.push({ id: runs.length + 1, job_key: p[0], status: "skipped", skip_reason: p[2] }); return [{ insertId: runs.length }]; }
    if (/^UPDATE seo_job_run SET finished_at = UTC_TIMESTAMP\(3\), status = \?/.test(sql)) { Object.assign(runs[p[4] - 1], { status: p[0], error: p[2], error_count: p[3] }); return [{ affectedRows: 1 }]; }
    if (/status = 'skipped'/.test(sql)) { Object.assign(runs[p[2] - 1], { status: "skipped", skip_reason: p[0] }); return [{ affectedRows: 1 }]; }
    if (/INSERT IGNORE INTO seo_job_alert/.test(sql)) { const k = p.join("|"); const had = alerts.has(k); alerts.add(k); return [{ affectedRows: had ? 0 : 1 }]; }
    if (/MAX\(started_at\)/.test(sql)) return [runs.filter((r) => r.started).map((r) => ({ job_key: r.job_key, last: new Date(r.started) }))];
    if (/FROM seo_spend_month WHERE month/.test(sql)) return [spend.filter((s) => s.month === p[0])];
    if (/INSERT INTO seo_spend_month/.test(sql)) {
      let r = spend.find((s) => s.month === p[0] && s.source === p[1]);
      if (!r) spend.push((r = { month: p[0], source: p[1], usd: 0, inr: 0, calls: 0, warned_80: 0, warned_100: 0 }));
      r.usd += p[2]; r.inr += p[3]; r.calls += 1; return [{ affectedRows: 1 }];
    }
    if (/UPDATE seo_spend_month SET (warned_80|warned_100)/.test(sql)) {
      const col = sql.includes("warned_80") ? "warned_80" : "warned_100";
      const r = spend.find((s) => s.month === p[0] && s.source === p[1]);
      if (!r || r[col]) return [{ affectedRows: 0 }];
      r[col] = 1; return [{ affectedRows: 1 }];
    }
    return [[]];
  };
  const conn = { query: async (sql: string) => (/GET_LOCK/.test(sql) ? [[{ got: opts.lockFree === false ? 0 : 1 }]] : [[]]), release() {} };
  return { db: { query, getConnection: async () => conn }, runs, alerts, spend, sqls };
}

let slack: string[] = [];
beforeEach(() => {
  resetRegistry();
  resetBudgetCache();
  slack = [];
  usePoster(async (t) => { slack.push(t); });
});

test("ok, partial (logged error), failed with one Slack alert a day", async () => {
  const f = fakeDb(); M.useDb(f.db as any);
  let n = 0;
  defineJob("a", "Job A", "0 9 * * 1", async () => { n++; }, { on: false });
  defineJob("b", "Job B", "0 9 * * 1", async () => { logger.error("site 2 broke"); }, { on: false });
  defineJob("c", "Job C", "0 9 * * 1", async () => { throw new Error("WordPress down"); }, { on: false });
  assert.equal((await runJob("a")).status, "ok");
  assert.equal(n, 1);
  const b = await runJob("b");
  assert.equal(b.status, "partial");
  assert.equal(f.runs[1].error_count, 1);
  assert.equal((await runJob("c")).status, "failed");
  await runJob("c");
  assert.equal(f.runs[2].status, "failed");
  assert.match(f.runs[2].error, /WordPress down/);
  assert.equal(slack.length, 1, "second failure the same day is not re-alerted");
  assert.match(slack[0], /Job C/);
});

test("lock held elsewhere → skipped, job not run", async () => {
  const f = fakeDb({ lockFree: false }); M.useDb(f.db as any);
  let ran = false;
  defineJob("a", "Job A", "0 9 * * 1", async () => { ran = true; }, { on: false });
  const r = await runJob("a");
  assert.deepEqual(r, { status: "skipped", reason: "running elsewhere" });
  assert.equal(ran, false);
  assert.equal(f.runs[0].skip_reason, "running elsewhere");
});

test("budget: refuses at the cap, warns at 80 % and 100 % once; a job stopped by it is skipped", async () => {
  const month = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7);
  const f = fakeDb({ spend: [{ month, source: "claude", usd: 0, inr: 11900, calls: 10, warned_80: 0, warned_100: 0 }] });
  M.useDb(f.db as any);
  await assertBudget("claude");
  await recordSpend("claude", 2); // + Rs 172 → 12,072 (80 %)
  assert.equal(slack.length, 1);
  assert.match(slack[0], /80/);
  await recordSpend("claude", 40); // + Rs 3,440 → over
  assert.equal(slack.length, 2);
  assert.match(slack[1], /budget reached/);
  await recordSpend("claude", 1);
  assert.equal(slack.length, 2, "no repeat warnings");
  await assert.rejects(assertBudget("claude"), BudgetError);
  await assertBudget("dataforseo"); // other source still open
  defineJob("d", "Job D", "0 9 * * 1", () => assertBudget("claude"), { on: false });
  const r = await runJob("d");
  assert.equal(r.status, "skipped");
  assert.match(String(r.reason), /Monthly SEO budget reached/);
  assert.equal(slack.length, 2, "no failure alert for a budget stop");
});

test("missed run: alert once when 60+ min late with no run row", async () => {
  const f = fakeDb(); M.useDb(f.db as any);
  defineJob("m", "Job M", "0 9 * * 1", async () => undefined, { on: true });
  const due = Date.now() - 2 * 3600_000;
  setExpected("m", due);
  assert.deepEqual(await checkMissed(), ["m"]);
  assert.equal(slack.length, 1);
  assert.match(slack[0], /did not run/);
  resetRegistry();
});

test("budget tables missing → calls allowed, nothing thrown", async () => {
  M.useDb({ query: async () => { const e: any = new Error("Table 'seo_agent.seo_spend_month' doesn't exist"); e.code = "ER_NO_SUCH_TABLE"; throw e; } } as any);
  await assertBudget("claude");
  await recordSpend("dataforseo", 1);
  defineJob("x", "Job X", "0 9 * * 1", async () => undefined, { on: false });
  assert.equal((await runJob("x")).status, "ok");
});
