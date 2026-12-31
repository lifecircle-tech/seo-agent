/**
 * Monthly caps for paid SEO calls (Step 0b).
 *
 *   assertBudget("claude" | "dataforseo")   call right before a paid call; throws BudgetError at the cap.
 *                                           Buttons and jobs alike. Madhavi and other apps are not affected.
 *   recordSpend(source, usd)                adds a call's cost; Slack warns once at 80 % and once at 100 %.
 *
 * Claude cost comes from ai-usage (every feature "seo" call), DataForSEO cost from each answer's `cost`.
 * The month total is read from seo_spend_month at most once a minute and kept up to date in memory
 * between reads. Until migrations/011 runs, nothing is counted and nothing is stopped (one warning).
 */
import { setAiUsageListener } from "../../ai-usage.js";
import { logger } from "../utils/logger.js";
import * as R from "./jobs.rules.js";
import * as M from "./jobs.model.js";
import { alert } from "./jobs.slack.js";

export { BudgetError } from "./jobs.rules.js";

const RELOAD_MS = 60_000;
type Cached = { month: string; inr: number; loadedAt: number; warned: Set<80 | 100> };
const cache = new Map<R.Source, Cached>();
let missingWarned = false;

function onMissing(err: unknown): boolean {
  if (!M.notInstalled(err)) return false;
  if (!missingWarned) {
    missingWarned = true;
    logger.warn("[budget] seo_spend_month missing (seo_agent SQL 011 not run): spend is not counted and caps do not apply");
  }
  return true;
}

async function current(source: R.Source, now = Date.now()): Promise<Cached | null> {
  const month = R.monthKey(now);
  const c = cache.get(source);
  if (c && c.month === month && now - c.loadedAt < RELOAD_MS) return c;
  try {
    const rows = await M.spendFor(month);
    const row = rows.find((r) => r.source === source);
    const warned = new Set<80 | 100>();
    if (row?.warned_80) warned.add(80);
    if (row?.warned_100) warned.add(100);
    // Keep spend added in memory since the last read if the DB is behind (writes are async).
    const inr = Math.max(row?.inr ?? 0, c && c.month === month ? c.inr : 0);
    const next = { month, inr, loadedAt: now, warned };
    cache.set(source, next);
    return next;
  } catch (err) {
    if (onMissing(err)) return null;
    logger.warn(`[budget] could not read spend (${(err as Error)?.message}); allowing the call`);
    return c && c.month === month ? c : null;
  }
}

/** Throws BudgetError when this month's spend for the source has reached its cap. */
export async function assertBudget(source: R.Source): Promise<void> {
  const c = await current(source);
  if (!c) return;
  const cap = R.capInr(source);
  if (c.inr >= cap) throw new R.BudgetError(source, c.inr, cap);
}

/** Month state for the Jobs page. */
export async function spendState(now = Date.now()) {
  const month = R.monthKey(now);
  let rows: M.SpendRow[] = [];
  let installed = true;
  try {
    rows = await M.spendFor(month);
  } catch (err) {
    if (!M.notInstalled(err)) throw err;
    installed = false;
  }
  return {
    installed,
    month,
    usd_inr: R.usdInr(),
    sources: R.SOURCES.map((s) => {
      const row = rows.find((r) => r.source === s);
      return { source: s, label: R.SOURCE_LABEL[s], usd: row?.usd ?? 0, calls: row?.calls ?? 0, ...R.capState(row?.inr ?? 0, R.capInr(s)) };
    }),
  };
}

export async function recordSpend(source: R.Source, usd: number, now = Date.now()): Promise<void> {
  if (!(usd > 0)) return;
  const inr = usd * R.usdInr();
  const month = R.monthKey(now);
  try {
    await M.addSpend(month, source, usd, inr);
  } catch (err) {
    if (onMissing(err)) return;
    logger.warn(`[budget] could not add ${source} spend (${(err as Error)?.message})`);
  }
  const c = cache.get(source);
  if (c && c.month === month) c.inr += inr;
  const fresh = await current(source, now);
  if (!fresh) return;
  const cap = R.capInr(source);
  const state = R.capState(fresh.inr, cap);
  for (const level of R.warningsDue(state, { warned_80: fresh.warned.has(80), warned_100: fresh.warned.has(100) })) {
    fresh.warned.add(level);
    let mine = false;
    try {
      mine = await M.claimWarning(month, source, level);
    } catch (err) {
      if (!onMissing(err)) logger.warn(`[budget] could not mark the ${level}% warning (${(err as Error)?.message})`);
    }
    if (!mine) continue;
    const label = R.SOURCE_LABEL[source];
    await alert(
      level === 100
        ? `:no_entry: SEO agent: monthly ${label} budget reached (${R.rupees(state.spent)} of ${R.rupees(cap)}, ${month}). Every ${label} call now stops until next month or until the cap is raised.`
        : `:warning: SEO agent: ${label} spend is at ${state.pct}% of the monthly budget (${R.rupees(state.spent)} of ${R.rupees(cap)}, ${month}).`,
    );
  }
}

// Claude spend: every feature "seo" call that ai-usage sees (whether or not AI_USAGE_LOG is off).
setAiUsageListener((feature, model, cols) => {
  if (feature !== "seo") return;
  void recordSpend("claude", R.claudeUsd(model, cols)).catch(() => undefined);
});

/** Tests: forget cached totals. */
export function resetBudgetCache() {
  cache.clear();
  missingWarned = false;
}
