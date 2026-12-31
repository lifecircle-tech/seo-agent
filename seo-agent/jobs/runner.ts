/**
 * Job runner (Step 0b): every scheduled SEO job goes through here.
 *
 *   defineJob(key, name, cron, fn, { on, off })   registers the job (listed on the Jobs page even when off)
 *                                                 and, when on, schedules it with noOverlap.
 *   runJob(key)                                   takes the MySQL lock (else "skipped: running elsewhere"),
 *                                                 writes a seo_job_run row, awaits the job, records ok /
 *                                                 partial (finished but logged errors) / failed, and posts
 *                                                 one Slack alert per job per day on failure.
 *   startWatchdog()                               every 30 min: a scheduled time 60+ min past with no run
 *                                                 row → one "missed" Slack alert per job per day.
 *
 * A job that hits the monthly budget (BudgetError) is recorded as skipped, not failed: the budget alert
 * already went to Slack.
 */
import os from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";
import cron, { type ScheduledTask } from "node-cron";
import { logger, setErrorHook } from "../utils/logger.js";
import * as R from "./jobs.rules.js";
import * as M from "./jobs.model.js";
import { acquire } from "./jobs.lock.js";
import { alert } from "./jobs.slack.js";

export const TIMEZONE = "Asia/Kolkata";

interface JobDef {
  key: string;
  name: string;
  cron: string;
  on: boolean;
  off: string | null;
  fn: () => Promise<unknown>;
  task: ScheduledTask | null;
  expected: number | null;
}

interface RunCtx {
  key: string;
  errors: number;
  firstError: string | null;
}

const registry = new Map<string, JobDef>();
const als = new AsyncLocalStorage<RunCtx>();
const running = new Set<string>();
export const HOST = `${os.hostname()}#${process.env.NODE_APP_INSTANCE ?? process.env.pm_id ?? process.pid}`.slice(0, 80);

// Errors a job logs while it carries on (most orchestrators catch per site / per step) mark the run "partial".
setErrorHook((args) => {
  const ctx = als.getStore();
  if (!ctx) return;
  ctx.errors += 1;
  if (!ctx.firstError) ctx.firstError = R.errText(args.map((a) => (typeof a === "string" ? a : (a as Error)?.message ?? "")).join(" "), 500);
});

const nextRun = (task: ScheduledTask | null): number | null => {
  try {
    const d = task?.getNextRun();
    return d ? d.getTime() : null;
  } catch {
    return null;
  }
};

export function defineJob(
  key: string,
  name: string,
  cronExpr: string,
  fn: () => Promise<unknown>,
  opts: { on: boolean; off?: string | null },
): void {
  if (registry.has(key)) throw new Error(`job ${key} defined twice`);
  const def: JobDef = { key, name, cron: cronExpr, on: opts.on, off: opts.on ? null : (opts.off ?? "off"), fn, task: null, expected: null };
  registry.set(key, def);
  if (!opts.on) return;
  def.task = cron.schedule(cronExpr, () => runJob(key), { timezone: TIMEZONE, name, noOverlap: true });
  def.expected = nextRun(def.task);
}

export type RunResult = { status: "ok" | "partial" | "failed" | "skipped"; reason?: string; error?: string };

export async function runJob(key: string): Promise<RunResult> {
  const def = registry.get(key);
  if (!def) throw new Error(`unknown job ${key}`);
  if (running.has(key)) {
    await safe(() => M.skippedRun(key, def.name, HOST, "still running here"));
    return { status: "skipped", reason: "still running here" };
  }
  const release = await acquire(key);
  if (!release) {
    await safe(() => M.skippedRun(key, def.name, HOST, "running elsewhere"));
    logger.info(`[jobs] ${def.name}: skipped, running on another instance`);
    return { status: "skipped", reason: "running elsewhere" };
  }
  running.add(key);
  const runId = await safe(() => M.startRun(key, def.name, HOST));
  const ctx: RunCtx = { key, errors: 0, firstError: null };
  const t0 = Date.now();
  let result: RunResult;
  try {
    await als.run(ctx, () => def.fn());
    result = ctx.errors ? { status: "partial", error: ctx.firstError ?? undefined } : { status: "ok" };
  } catch (err) {
    result = err instanceof R.BudgetError ? { status: "skipped", reason: err.message } : { status: "failed", error: R.errText(err) };
    if (result.status === "failed") logger.error(`[jobs] ${def.name} failed: ${result.error}`);
  } finally {
    running.delete(key);
    await release();
  }
  const ms = Date.now() - t0;
  if (runId) {
    if (result.status === "skipped") {
      await safe(() => M.finishSkipped(runId, ms, String(result.reason)));
    } else {
      await safe(() => M.finishRun(runId, result.status as "ok" | "partial" | "failed", ms, result.error ?? null, ctx.errors));
    }
  }
  if (result.status === "failed") await alertOnce(key, "failed", `:x: SEO job failed: *${def.name}* (${HOST}). ${result.error}`);
  return result;
}

/** DB bookkeeping must never stop a job; the table may also not exist yet (SQL 011 not run). */
let missingWarned = false;
async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err: any) {
    if (M.notInstalled(err)) {
      if (!missingWarned) {
        missingWarned = true;
        logger.warn("[jobs] seo_job_run missing (seo_agent SQL 011 not run): runs are not recorded");
      }
    } else {
      logger.warn(`[jobs] bookkeeping failed: ${err?.message}`);
    }
    return null;
  }
}

async function alertOnce(key: string, kind: "failed" | "missed", text: string) {
  const claimed = await safe(() => M.claimAlert(key, R.istDay(), kind));
  if (claimed === false) return; // already sent today (null = table missing: send anyway)
  await alert(text);
}

/** One pass of the missed-run check (exported for tests). */
export async function checkMissed(now = Date.now()): Promise<string[]> {
  const due = [...registry.values()].filter((d) => d.on && d.expected !== null && now - (d.expected as number) >= R.GRACE_MIN * 60_000);
  if (!due.length) return [];
  const last = await safe(() => M.lastStarts());
  if (!last) return [];
  const missed: string[] = [];
  for (const d of due) {
    const expected = d.expected as number;
    if (R.isMissed(expected, now, last.get(d.key) ?? null)) {
      missed.push(d.key);
      const at = new Date(expected + 330 * 60_000).toISOString().slice(0, 16).replace("T", " ");
      await alertOnce(d.key, "missed", `:hourglass: SEO job did not run: *${d.name}* was due ${at} IST and has not started (${HOST}).`);
    }
    d.expected = nextRun(d.task);
  }
  return missed;
}

let watchdog: NodeJS.Timeout | null = null;
export function startWatchdog(everyMs = 30 * 60_000) {
  if (watchdog || ![...registry.values()].some((d) => d.on)) return;
  watchdog = setInterval(() => void checkMissed().catch((e) => logger.warn(`[jobs] watchdog: ${e?.message}`)), everyMs);
  watchdog.unref();
}

/** The Jobs page: every defined job with its schedule state and latest run. */
export async function jobsOverview() {
  let latest: Awaited<ReturnType<typeof M.latestPerJob>> | null = null;
  let installed = true;
  try {
    latest = await M.latestPerJob();
  } catch (err) {
    if (!M.notInstalled(err)) throw err;
    installed = false;
  }
  return {
    installed,
    host: HOST,
    jobs: [...registry.values()].map((d) => ({
      key: d.key,
      name: d.name,
      cron: d.cron,
      on: d.on,
      off: d.off,
      running_here: running.has(d.key),
      next_run: d.on ? (nextRun(d.task) ? new Date(nextRun(d.task) as number).toISOString() : null) : null,
      last: latest?.last.get(d.key) ?? null,
      failed_7d: latest?.failed7d.get(d.key) ?? 0,
    })),
  };
}

export const jobKeys = () => [...registry.keys()];

/** Tests only. */
export function resetRegistry() {
  for (const d of registry.values()) d.task?.stop();
  registry.clear();
  running.clear();
  if (watchdog) clearInterval(watchdog);
  watchdog = null;
}
/** Tests only: set the expected time of a job. */
export function setExpected(key: string, at: number) {
  const d = registry.get(key);
  if (d) d.expected = at;
}
