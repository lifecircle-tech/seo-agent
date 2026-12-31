/**
 * Job runner + monthly caps (Step 0b) — seo_agent tables seo_job_run, seo_spend_month, seo_job_alert
 * (migrations/011_job_runner.sql). Every reader tolerates the SQL not being run yet.
 */
import { pool } from "../../db.js";
import type { Source } from "./jobs.rules.js";

type Db = { query: (sql: string, params?: unknown[]) => Promise<any>; getConnection?: () => Promise<any> };
let db: Db = pool as unknown as Db;
/** Tests swap in a fake. */
export function useDb(d: Db) {
  db = d;
}
export const currentDb = () => db;

export const notInstalled = (err: any) => err?.code === "ER_NO_SUCH_TABLE" || /doesn't exist/i.test(String(err?.message));

export async function installed(): Promise<boolean> {
  try {
    await db.query("SELECT 1 FROM seo_job_run LIMIT 1");
    return true;
  } catch (err) {
    if (notInstalled(err)) return false;
    throw err;
  }
}

// ── Runs ────────────────────────────────────────────────────────────

export async function startRun(key: string, name: string, host: string): Promise<number | null> {
  const [r] = await db.query(
    "INSERT INTO seo_job_run (job_key, job_name, started_at, status, host) VALUES (?, ?, UTC_TIMESTAMP(3), 'running', ?)",
    [key, name.slice(0, 120), host.slice(0, 80)],
  );
  return r?.insertId ?? null;
}

export async function finishRun(id: number, status: "ok" | "partial" | "failed", durationMs: number, error: string | null, errorCount: number) {
  await db.query(
    "UPDATE seo_job_run SET finished_at = UTC_TIMESTAMP(3), status = ?, duration_ms = ?, error = ?, error_count = ? WHERE id = ?",
    [status, Math.round(durationMs), error, errorCount, id],
  );
}

export async function finishSkipped(id: number, durationMs: number, reason: string) {
  await db.query(
    "UPDATE seo_job_run SET finished_at = UTC_TIMESTAMP(3), status = 'skipped', skip_reason = ?, duration_ms = ? WHERE id = ?",
    [reason.slice(0, 160), Math.round(durationMs), id],
  );
}

export async function skippedRun(key: string, name: string, host: string, reason: string) {
  await db.query(
    `INSERT INTO seo_job_run (job_key, job_name, started_at, finished_at, status, skip_reason, duration_ms, host)
     VALUES (?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 'skipped', ?, 0, ?)`,
    [key, name.slice(0, 120), reason.slice(0, 160), host.slice(0, 80)],
  );
}

/** Newest started_at (ms) per job, for the missed-run check. */
export async function lastStarts(): Promise<Map<string, number>> {
  const [rows] = await db.query("SELECT job_key, MAX(started_at) AS last FROM seo_job_run GROUP BY job_key");
  const out = new Map<string, number>();
  for (const r of rows as Array<{ job_key: string; last: Date | string | null }>) {
    if (r.last) out.set(r.job_key, new Date(r.last instanceof Date ? r.last : `${String(r.last).replace(" ", "T")}Z`).getTime());
  }
  return out;
}

export interface RunRow {
  id: number;
  job_key: string;
  job_name: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  skip_reason: string | null;
  error: string | null;
  error_count: number;
  duration_ms: number | null;
  host: string | null;
}

/** The latest run per job plus counts of failures in the last 7 days. */
export async function latestPerJob(): Promise<{ last: Map<string, RunRow>; failed7d: Map<string, number> }> {
  const [rows] = await db.query(
    `SELECT r.* FROM seo_job_run r
       JOIN (SELECT job_key, MAX(id) AS id FROM seo_job_run GROUP BY job_key) x ON x.id = r.id`,
  );
  const [fails] = await db.query(
    `SELECT job_key, COUNT(*) AS n FROM seo_job_run
      WHERE status IN ('failed','partial') AND started_at >= UTC_TIMESTAMP() - INTERVAL 7 DAY GROUP BY job_key`,
  );
  const last = new Map<string, RunRow>();
  for (const r of rows as RunRow[]) last.set(r.job_key, r);
  const failed7d = new Map<string, number>();
  for (const f of fails as Array<{ job_key: string; n: number }>) failed7d.set(f.job_key, Number(f.n));
  return { last, failed7d };
}

export async function listRuns(opts: { jobKey?: string; status?: string; limit?: number }): Promise<RunRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.jobKey) {
    where.push("job_key = ?");
    params.push(opts.jobKey);
  }
  if (opts.status) {
    where.push("status = ?");
    params.push(opts.status);
  }
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
  const [rows] = await db.query(
    `SELECT * FROM seo_job_run ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${limit}`,
    params,
  );
  return rows as RunRow[];
}

// ── Alerts (one per job per IST day per kind) ──────────────────────

/** true when this alert was not sent yet today (and is now recorded). */
export async function claimAlert(key: string, day: string, kind: "failed" | "missed"): Promise<boolean> {
  const [r] = await db.query("INSERT IGNORE INTO seo_job_alert (job_key, alert_day, kind) VALUES (?, ?, ?)", [key, day, kind]);
  return Number(r?.affectedRows) === 1;
}

// ── Spend ───────────────────────────────────────────────────────────

export interface SpendRow {
  month: string;
  source: Source;
  usd: number;
  inr: number;
  calls: number;
  warned_80: boolean;
  warned_100: boolean;
}

export async function addSpend(month: string, source: Source, usd: number, inr: number) {
  await db.query(
    `INSERT INTO seo_spend_month (month, source, usd, inr, calls) VALUES (?, ?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE usd = usd + VALUES(usd), inr = inr + VALUES(inr), calls = calls + 1`,
    [month, source, usd, inr],
  );
}

export async function spendFor(month: string): Promise<SpendRow[]> {
  const [rows] = await db.query("SELECT * FROM seo_spend_month WHERE month = ?", [month]);
  return (rows as any[]).map((r) => ({
    month: r.month,
    source: r.source,
    usd: Number(r.usd) || 0,
    inr: Number(r.inr) || 0,
    calls: Number(r.calls) || 0,
    warned_80: Boolean(Number(r.warned_80)),
    warned_100: Boolean(Number(r.warned_100)),
  }));
}

/** Marks a warning as sent; true only for the caller that flipped it (so two instances warn once). */
export async function claimWarning(month: string, source: Source, level: 80 | 100): Promise<boolean> {
  const col = level === 80 ? "warned_80" : "warned_100";
  const [r] = await db.query(`UPDATE seo_spend_month SET ${col} = 1 WHERE month = ? AND source = ? AND ${col} = 0`, [month, source]);
  return Number(r?.affectedRows) === 1;
}
