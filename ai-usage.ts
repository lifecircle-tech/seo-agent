/**
 * AI Cost dashboard — logs every Claude API call this app makes into lifecirclefamily.n_ai_usage_log,
 * so ops web (Platform → AI Agents → AI Cost & Usage) can show which ACTION costs how much.
 * The table, the price list and the dashboard live in the `server` repo (app/modules/ai-cost);
 * hp-backend has the same helper in app/services/aiUsage.service.js. Keep the three in step.
 *
 * Contract (same in all three apps):
 *   - one row per API call (inside an agent loop: one per messages.create), written right after the
 *     response arrives — refusals and max_tokens stops are billed too, so they are logged too;
 *   - tokens only, never cost: the server prices rows from n_ai_model_price when it reads them;
 *   - `model` is the id the API answered with, minus any date suffix;
 *   - created_at is IST wall-clock, written here (this app's pools run in UTC);
 *   - NEVER throws and is never awaited on the hot path: a logging failure must not fail a reply.
 *
 * Usage:
 *   const started = Date.now();
 *   const response = await client.messages.create({...});
 *   recordAiUsage({ feature: "madhavi", action: "madhavi.agent_turn", response, startedAt: started,
 *                   refType: "wa_chat", refId: chatId });
 *
 * Off switch: AI_USAGE_LOG=off.
 */

import { lc_pool } from "./db.js";

const APP = "seo-agent";

/** What a shared wrapper's caller passes so the wrapper can log under the right action. */
export interface AiUsageTag {
  action?: string;
  refType?: string | null;
  refId?: string | number | null;
}

export interface AiUsageEntry {
  /** Group shown on the dashboard: madhavi | malti | seo | mcp. */
  feature: string;
  /** "<feature>.<step>", e.g. madhavi.triage_classify. Stable: the dashboard groups by it. */
  action: string;
  /** The SDK response (Message). Its `model` and `usage` are read. */
  response?: { model?: string | null; usage?: unknown; stop_reason?: string | null } | null;
  /** Used when there is no response.model (e.g. a summed loop). */
  model?: string | null;
  /** A usage object when there is no response (e.g. summed). Same shape as Message.usage. */
  usage?: unknown;
  /** Date.now() taken just before the call, for duration_ms. */
  startedAt?: number;
  /** ok | refusal | max_tokens | error. Defaults from response.stop_reason. */
  status?: string;
  /** What the call was about, e.g. wa_chat / tenant / slack_thread / site. Short, no personal data. */
  refType?: string | null;
  refId?: string | number | null;
  /** The env var the API key came from. Default ANTHROPIC_API_KEY. */
  keyEnv?: string;
  requests?: number;
}

/** "claude-sonnet-4-20250514" → "claude-sonnet-4"; "anthropic.claude-opus-5-5" → "claude-opus-5-5". */
export function normaliseModel(model: unknown): string | null {
  if (!model) return null;
  let m = String(model).trim().toLowerCase();
  m = m.replace(/^(global\.|us\.|eu\.|apac\.)?anthropic\./, "");
  m = m.replace(/[@-]\d{8}$/, "");
  m = m.replace(/-v\d+(:\d+)?$/, "");
  return m.slice(0, 64) || null;
}

/** IST wall-clock "YYYY-MM-DD HH:MM:SS" — what every created_at in lifecirclefamily holds. */
export function istNow(at: number = Date.now()): string {
  return new Date(at + 330 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
}

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? Math.round(x) : 0;
};

/** Message.usage → the table's token columns. */
export function usageColumns(usage: any) {
  const u = usage || {};
  const cc = u.cache_creation || null;
  const write5m = cc ? n(cc.ephemeral_5m_input_tokens) : n(u.cache_creation_input_tokens);
  const write1h = cc ? n(cc.ephemeral_1h_input_tokens) : 0;
  return {
    input_tokens: n(u.input_tokens),
    output_tokens: n(u.output_tokens),
    cache_read_tokens: n(u.cache_read_input_tokens),
    cache_write_5m_tokens: write5m,
    cache_write_1h_tokens: write1h,
    web_search_requests: n(u.server_tool_use && u.server_tool_use.web_search_requests),
  };
}

function statusFrom(stopReason: unknown): string {
  if (stopReason === "refusal") return "refusal";
  if (stopReason === "max_tokens") return "max_tokens";
  return "ok";
}

let lastWarnAt = 0;

/** Step 0b monthly caps: told about every call (any feature) before the AI_USAGE_LOG switch is read. */
type UsageListener = (feature: string, model: string | null, cols: ReturnType<typeof usageColumns>) => void;
let listener: UsageListener | null = null;
export function setAiUsageListener(fn: UsageListener | null) {
  listener = fn;
}

/** Fire-and-forget. Resolves true when the row went in; never rejects. */
export function recordAiUsage(entry: AiUsageEntry): Promise<boolean> {
  return write(entry).catch((err) => {
    const now = Date.now();
    if (now - lastWarnAt > 10 * 60 * 1000) {
      lastWarnAt = now;
      console.warn(`[ai-usage] could not log ${entry && entry.action}: ${err && err.message}`);
    }
    return false;
  });
}

async function write(entry: AiUsageEntry): Promise<boolean> {
  if (listener && entry && entry.feature) {
    try {
      const r = entry.response || null;
      listener(String(entry.feature), normaliseModel((r && r.model) || entry.model), usageColumns(r ? r.usage : entry.usage));
    } catch {
      /* the listener must never stop logging */
    }
  }
  if (String(process.env.AI_USAGE_LOG || "").toLowerCase() === "off") return false;
  if (!entry || !entry.action || !entry.feature) return false;
  const res = entry.response || null;
  const cols = usageColumns(res ? res.usage : entry.usage);
  const model = normaliseModel((res && res.model) || entry.model);
  const duration = entry.startedAt ? Math.max(0, Date.now() - entry.startedAt) : null;
  await lc_pool.query(
    `INSERT INTO n_ai_usage_log
       (app, feature, action, provider, model, key_env, input_tokens, output_tokens, cache_read_tokens,
        cache_write_5m_tokens, cache_write_1h_tokens, web_search_requests, requests, duration_ms, status,
        ref_type, ref_id, created_at)
     VALUES (?, ?, ?, 'anthropic', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      APP,
      String(entry.feature).slice(0, 40),
      String(entry.action).slice(0, 64),
      model,
      (entry.keyEnv || "ANTHROPIC_API_KEY").slice(0, 40),
      cols.input_tokens,
      cols.output_tokens,
      cols.cache_read_tokens,
      cols.cache_write_5m_tokens,
      cols.cache_write_1h_tokens,
      cols.web_search_requests,
      Math.max(1, n(entry.requests) || 1),
      duration,
      (entry.status || statusFrom(res && res.stop_reason)).slice(0, 16),
      entry.refType ? String(entry.refType).slice(0, 32) : null,
      entry.refId === undefined || entry.refId === null ? null : String(entry.refId).slice(0, 64),
      istNow(),
    ]
  );
  return true;
}
