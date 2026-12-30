/**
 * Job runner + monthly caps (Step 0b) — pure rules, no DB, no clock unless passed in.
 *
 *   Claude price     USD per million tokens by model (Anthropic list prices, Dec 2026); cache read
 *                    = 0.1 × input, cache write 5 min = 1.25 × input, 1 h = 2 × input; web search
 *                    $10 per 1,000. An unknown model is priced like Opus 5 ($5 / $25), on purpose high.
 *   Rupees           USD × SEO_USD_INR (default 86).
 *   Caps             SEO_CAP_CLAUDE_INR (15,000) and SEO_CAP_DFS_INR (10,000) a month (IST month).
 *                    At the cap every paid call refuses; Slack warns once at 80 % and once at 100 %.
 *   Missed run       a scheduled time passed 60+ min ago and no run row started since then.
 */

export type Source = "claude" | "dataforseo";
export const SOURCES: Source[] = ["claude", "dataforseo"];
export const SOURCE_LABEL: Record<Source, string> = { claude: "Claude", dataforseo: "DataForSEO" };

/** [input, output] USD per million tokens. Longest matching prefix wins. */
const PRICES: Array<[string, number, number]> = [
  ["claude-fable-5-2", 8, 40],
  ["claude-mythos-5-2", 8, 40],
  ["claude-fable-5", 10, 50],
  ["claude-mythos-5", 10, 50],
  ["claude-opus-5-6", 4, 20],
  ["claude-opus-5-5", 4, 20],
  ["claude-opus-5", 5, 25],
  ["claude-opus-4", 5, 25],
  ["claude-sonnet-5", 2, 10],
  ["claude-sonnet-4", 3, 15],
  ["claude-haiku-5-5", 0.1, 0.5],
  ["claude-haiku-4-5", 1, 5],
  ["claude-haiku", 1, 5],
];
const UNKNOWN_PRICE: [number, number] = [5, 25];
const WEB_SEARCH_USD = 10 / 1000;

export function priceFor(model: string | null | undefined): [number, number] {
  const m = String(model || "").toLowerCase();
  let best: [string, number, number] | null = null;
  for (const p of PRICES) if (m.startsWith(p[0]) && (!best || p[0].length > best[0].length)) best = p;
  return best ? [best[1], best[2]] : UNKNOWN_PRICE;
}

export interface TokenCols {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  web_search_requests: number;
}

/** USD for one Claude call from its token columns (ai-usage.usageColumns). */
export function claudeUsd(model: string | null | undefined, t: TokenCols): number {
  const [inp, out] = priceFor(model);
  const perTok = (usdPerM: number) => usdPerM / 1_000_000;
  return (
    t.input_tokens * perTok(inp) +
    t.output_tokens * perTok(out) +
    t.cache_read_tokens * perTok(inp * 0.1) +
    t.cache_write_5m_tokens * perTok(inp * 1.25) +
    t.cache_write_1h_tokens * perTok(inp * 2) +
    t.web_search_requests * WEB_SEARCH_USD
  );
}

/** DataForSEO answers with a top-level `cost` in USD. Anything else counts as 0. */
export function dfsUsd(json: unknown): number {
  const c = Number((json as { cost?: unknown } | null)?.cost);
  return Number.isFinite(c) && c > 0 ? c : 0;
}

const envNum = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};
export const usdInr = (env: NodeJS.ProcessEnv = process.env) => envNum(env.SEO_USD_INR, 86);
export function capInr(source: Source, env: NodeJS.ProcessEnv = process.env): number {
  return source === "claude" ? envNum(env.SEO_CAP_CLAUDE_INR, 15000) : envNum(env.SEO_CAP_DFS_INR, 10000);
}

export interface CapState {
  spent: number;
  cap: number;
  pct: number;
  level: "ok" | "warn" | "over";
}
export function capState(spentInr: number, cap: number): CapState {
  const spent = Math.max(0, Number(spentInr) || 0);
  const pct = cap > 0 ? Math.floor((spent / cap) * 1000) / 10 : 0; // floor: 79.99 % is not yet 80 %
  return { spent: Math.round(spent * 100) / 100, cap, pct, level: spent >= cap ? "over" : pct >= 80 ? "warn" : "ok" };
}

/** Which Slack warnings are due now, given what was already sent this month. */
export function warningsDue(state: CapState, sent: { warned_80: boolean; warned_100: boolean }): Array<80 | 100> {
  const due: Array<80 | 100> = [];
  if (state.pct >= 80 && !sent.warned_80) due.push(80);
  if (state.level === "over" && !sent.warned_100) due.push(100);
  return due;
}

const IST_MS = 330 * 60 * 1000;
/** IST month "YYYY-MM". */
export const monthKey = (at: number = Date.now()) => new Date(at + IST_MS).toISOString().slice(0, 7);
/** IST day "YYYY-MM-DD". */
export const istDay = (at: number = Date.now()) => new Date(at + IST_MS).toISOString().slice(0, 10);

export const GRACE_MIN = 60;
/**
 * A scheduled time counts as missed when it is GRACE_MIN or more in the past and no run started after it
 * (2 minutes of clock slack). `lastStartedAt` is the newest seo_job_run.started_at for the job.
 */
export function isMissed(expectedAt: number, now: number, lastStartedAt: number | null, graceMin = GRACE_MIN): boolean {
  if (now - expectedAt < graceMin * 60_000) return false;
  return !(lastStartedAt !== null && lastStartedAt >= expectedAt - 120_000);
}

/** Short, single-line error text for the table and Slack. */
export function errText(err: unknown, max = 1500): string {
  const e = err as { message?: unknown } | null;
  const s = typeof err === "string" ? err : e && typeof e.message === "string" ? e.message : String(err);
  return s.replace(/\s+/g, " ").trim().slice(0, max);
}

export const rupees = (n: number) => `Rs ${Math.round(n).toLocaleString("en-IN")}`;

export class BudgetError extends Error {
  constructor(public source: Source, public spent: number, public cap: number) {
    super(`Monthly SEO budget reached (${SOURCE_LABEL[source]}: ${rupees(spent)} of ${rupees(cap)})`);
    this.name = "BudgetError";
  }
}
