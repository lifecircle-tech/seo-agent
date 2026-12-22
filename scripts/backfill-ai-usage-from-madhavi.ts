/**
 * One-off: copy Madhavi's token history (madhavi DB) into lifecirclefamily.n_ai_usage_log, so the
 * AI Cost dashboard has history from before the live logging (ai-usage.ts) was deployed.
 *
 *   npx tsx scripts/backfill-ai-usage-from-madhavi.ts            dry run: counts per action, nothing written
 *   npx tsx scripts/backfill-ai-usage-from-madhavi.ts --apply    write
 *
 * Run it AFTER the live logging is deployed and has written at least one madhavi row: only source
 * rows older than the first live madhavi row are copied, so live and backfilled rows never overlap.
 * Re-runnable: a source row already copied (ref_type bf_<table>, ref_id = its id) is skipped.
 *
 * SOURCES (madhavi DB, MADHAVI_DATABASE_URL)
 *   life_digital_agent_run      one row per WhatsApp agent run (lc-orchestrator) and per support-triage
 *                               item (agent_key 'support_triage'). Tokens = the whole run, summed.
 *   tenant_agent_tokens_usage   one row per run of the Slack agent and the tenant agents. The main
 *                               WhatsApp agent ALSO writes here (tenant 1, agent 1), duplicating its
 *                               life_digital_agent_run row, so tenant 1 / agent 1 rows are skipped.
 *
 * ASSUMPTIONS (the source rows do not store them)
 *   - model: the one the code path used on 2026-12-19. welfare_manager → claude-sonnet-5, other
 *     WhatsApp agents → claude-haiku-4-5, support triage → claude-opus-5-5 (TRIAGE_MODEL default),
 *     Slack agent and tenant agents → claude-sonnet-5. A run's tokens also include its Haiku audit
 *     classification, priced here at the run's model.
 *   - tokens: only uncached input and output were stored. Cache reads/writes were not, so history
 *     is approximate; live rows carry every token kind.
 *   - time: started_at / created_at are DEFAULT CURRENT_TIMESTAMP on the database server, which runs
 *     in UTC. They are moved to IST wall-clock (what n_ai_usage_log holds). Override with
 *     --source-utc-offset-minutes=330 if the madhavi server turns out to run in IST.
 *   - requests: a run is stored as ONE row with requests = 1, although an agent loop makes several
 *     API calls. The dashboard's request counts for backfilled days are therefore runs, not calls.
 */

import "dotenv/config";
import type { RowDataPacket } from "mysql2/promise";
import { lc_pool, madhavi_pool } from "../db.js";

const APPLY = process.argv.includes("--apply");
const offsetArg = process.argv.find((a) => a.startsWith("--source-utc-offset-minutes="));
const SOURCE_OFFSET_MIN = offsetArg ? Number(offsetArg.split("=")[1]) : 0;
const IST_OFFSET_MIN = 330;
const SHIFT_MS = (IST_OFFSET_MIN - SOURCE_OFFSET_MIN) * 60 * 1000;
const PAGE = 1000;

interface Out {
  action: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  created_at: string;
  ref_type: string;
  ref_id: string;
  duration_ms: number | null;
}

/** "2026-12-19 10:00:00" (source zone) → IST wall-clock string. mysql2 with dateStrings off gives Date. */
function toIst(v: unknown): string | null {
  if (!v) return null;
  // Pools use timezone "Z": a DATETIME comes back as a Date whose UTC fields ARE the stored wall-clock.
  const d = v instanceof Date ? v : new Date(String(v).replace(" ", "T") + "Z");
  if (isNaN(d.getTime())) return null;
  return new Date(d.getTime() + SHIFT_MS).toISOString().slice(0, 19).replace("T", " ");
}

function durationMs(a: unknown, b: unknown): number | null {
  if (!a || !b) return null;
  const x = (a instanceof Date ? a : new Date(String(a))).getTime();
  const y = (b instanceof Date ? b : new Date(String(b))).getTime();
  return Number.isFinite(x) && Number.isFinite(y) && y >= x ? y - x : null;
}

function agentRunAction(agentKey: string): { action: string; model: string } {
  if (agentKey === "support_triage") return { action: "madhavi.triage", model: "claude-opus-5-5" };
  const action = `madhavi.agent_${agentKey}`.slice(0, 64);
  return { action, model: agentKey === "welfare_manager" ? "claude-sonnet-5" : "claude-haiku-4-5" };
}

async function liveCutoff(): Promise<string> {
  const [rows] = await lc_pool.query<RowDataPacket[]>(
    `SELECT DATE_FORMAT(MIN(created_at), '%Y-%m-%d %H:%i:%s') AS first_live
       FROM n_ai_usage_log
      WHERE app = 'seo-agent' AND feature = 'madhavi' AND (ref_type IS NULL OR ref_type NOT LIKE 'bf\\_%')`
  );
  return rows[0]?.first_live || "";
}

async function lastCopiedId(refType: string): Promise<number> {
  const [rows] = await lc_pool.query<RowDataPacket[]>(
    `SELECT COALESCE(MAX(CAST(ref_id AS UNSIGNED)), 0) AS last_id FROM n_ai_usage_log WHERE ref_type = ?`,
    [refType]
  );
  return Number(rows[0]?.last_id) || 0;
}

async function insertBatch(rows: Out[]): Promise<void> {
  if (!rows.length) return;
  const values = rows.map((r) => [
    "seo-agent", "madhavi", r.action, "anthropic", r.model, "ANTHROPIC_API_KEY",
    r.input_tokens, r.output_tokens, 0, 0, 0, 0, 1, r.duration_ms, "ok", r.ref_type, r.ref_id, r.created_at,
  ]);
  await lc_pool.query(
    `INSERT INTO n_ai_usage_log
       (app, feature, action, provider, model, key_env, input_tokens, output_tokens, cache_read_tokens,
        cache_write_5m_tokens, cache_write_1h_tokens, web_search_requests, requests, duration_ms, status,
        ref_type, ref_id, created_at)
     VALUES ?`,
    [values]
  );
}

type Tally = Map<string, { rows: number; input: number; output: number; first: string; last: string }>;

function tally(t: Tally, r: Out) {
  const x = t.get(r.action) || { rows: 0, input: 0, output: 0, first: r.created_at, last: r.created_at };
  x.rows += 1;
  x.input += r.input_tokens;
  x.output += r.output_tokens;
  if (r.created_at < x.first) x.first = r.created_at;
  if (r.created_at > x.last) x.last = r.created_at;
  t.set(r.action, x);
}

async function copyAgentRuns(cutoff: string, t: Tally): Promise<number> {
  const refType = "bf_life_digital_agent_run";
  let after = await lastCopiedId(refType);
  let copied = 0;
  for (;;) {
    const [src] = await madhavi_pool.query<RowDataPacket[]>(
      `SELECT id, agent_key, input_tokens, output_tokens, started_at, completed_at
         FROM life_digital_agent_run
        WHERE id > ? AND (input_tokens > 0 OR output_tokens > 0)
        ORDER BY id LIMIT ${PAGE}`,
      [after]
    );
    if (!src.length) break;
    const out: Out[] = [];
    for (const s of src) {
      after = Number(s.id);
      const created = toIst(s.started_at);
      if (!created || (cutoff && created >= cutoff)) continue;
      const { action, model } = agentRunAction(String(s.agent_key || "unknown"));
      const row: Out = {
        action, model, created_at: created, ref_type: refType, ref_id: String(s.id),
        input_tokens: Number(s.input_tokens) || 0, output_tokens: Number(s.output_tokens) || 0,
        duration_ms: durationMs(s.started_at, s.completed_at),
      };
      out.push(row);
      tally(t, row);
    }
    if (APPLY) await insertBatch(out);
    copied += out.length;
  }
  return copied;
}

async function copyTenantTokens(cutoff: string, t: Tally): Promise<number> {
  const refType = "bf_tenant_agent_tokens_usage";
  let after = await lastCopiedId(refType);
  let copied = 0;
  for (;;) {
    // tenant 1 / agent 1 = the main WhatsApp agent, already counted from life_digital_agent_run.
    const [src] = await madhavi_pool.query<RowDataPacket[]>(
      `SELECT usage_id, tenant_id, agent_id, input_tokens, output_tokens, created_at,
              request_started_at, request_completed_at
         FROM tenant_agent_tokens_usage
        WHERE usage_id > ? AND NOT (tenant_id = 1 AND agent_id = 1) AND (input_tokens > 0 OR output_tokens > 0)
        ORDER BY usage_id LIMIT ${PAGE}`,
      [after]
    );
    if (!src.length) break;
    const out: Out[] = [];
    for (const s of src) {
      after = Number(s.usage_id);
      const created = toIst(s.created_at);
      if (!created || (cutoff && created >= cutoff)) continue;
      const action = Number(s.tenant_id) === 1 ? "madhavi.slack_agent" : "madhavi.tenant_agent";
      const row: Out = {
        action, model: "claude-sonnet-5", created_at: created, ref_type: refType, ref_id: String(s.usage_id),
        input_tokens: Number(s.input_tokens) || 0, output_tokens: Number(s.output_tokens) || 0,
        duration_ms: durationMs(s.request_started_at, s.request_completed_at),
      };
      out.push(row);
      tally(t, row);
    }
    if (APPLY) await insertBatch(out);
    copied += out.length;
  }
  return copied;
}

async function main() {
  const cutoff = await liveCutoff();
  console.log(APPLY ? "APPLY: writing rows" : "DRY RUN: nothing is written (add --apply to write)");
  console.log(`source timestamps assumed UTC${SOURCE_OFFSET_MIN ? `+${SOURCE_OFFSET_MIN}min` : ""}, written as IST`);
  console.log(cutoff ? `copying source rows before the first live madhavi row: ${cutoff} IST` :
    "WARNING: no live madhavi row yet. Everything up to now is copied; calls made between now and the deploy will be missing.");
  const t: Tally = new Map();
  const runs = await copyAgentRuns(cutoff, t);
  const tenant = await copyTenantTokens(cutoff, t);
  console.table([...t.entries()].map(([action, x]) => ({ action, ...x })));
  console.log(`life_digital_agent_run: ${runs} row(s), tenant_agent_tokens_usage: ${tenant} row(s) ${APPLY ? "written" : "would be written"}`);
}

main()
  .catch((err) => {
    console.error("backfill failed:", err && err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([lc_pool.end(), madhavi_pool.end()]);
  });
