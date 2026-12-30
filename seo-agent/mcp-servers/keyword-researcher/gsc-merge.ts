/**
 * Step 3 (F4, F5) — pure helpers for monthly keyword discovery.
 *
 *   bestPagePerQuery   Search Console rows (query × page) → one entry per query: clicks and impressions
 *                      summed over its pages, impression-weighted position, the page with the most clicks
 *                      (then impressions, then best position) and how many pages showed (F4: it kept
 *                      whichever page came last).
 *   gscOnlyQueries     real Search Console queries that keyword Planner did not suggest (F5: they were
 *                      dropped): at least GSC_ONLY_MIN_IMPRESSIONS (10) impressions, top GSC_ONLY_MAX (50)
 *                      by impressions. Their volume is unknown (0) and difficulty null.
 */
export interface GscRow { keys?: (string | null | undefined)[] | null; clicks?: number | null; impressions?: number | null; position?: number | null; ctr?: number | null }
export interface QueryRank { page: string | undefined; position: number; clicks: number; impressions: number; ctr: number; pages: number }

export function bestPagePerQuery(rows: GscRow[]): Map<string, QueryRank> {
  const acc = new Map<string, { pages: Array<{ page: string | undefined; clicks: number; impressions: number; position: number }> }>();
  for (const r of rows) {
    const q = r.keys?.[0];
    if (!q) continue;
    const key = q.toLowerCase();
    const e = acc.get(key) ?? { pages: [] };
    e.pages.push({ page: r.keys?.[1] ?? undefined, clicks: r.clicks ?? 0, impressions: r.impressions ?? 0, position: r.position ?? 100 });
    acc.set(key, e);
  }
  const out = new Map<string, QueryRank>();
  for (const [q, e] of acc) {
    const clicks = e.pages.reduce((s, p) => s + p.clicks, 0);
    const impressions = e.pages.reduce((s, p) => s + p.impressions, 0);
    const position = impressions > 0 ? e.pages.reduce((s, p) => s + p.position * p.impressions, 0) / impressions : Math.min(...e.pages.map((p) => p.position));
    const best = [...e.pages].sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || a.position - b.position)[0];
    out.set(q, { page: best.page, position: Math.round(position * 10) / 10, clicks, impressions, ctr: impressions ? clicks / impressions : 0, pages: e.pages.length });
  }
  return out;
}

export function gscOnlyQueries(
  ranks: Map<string, QueryRank>,
  known: Set<string>,
  minImpressions = Number(process.env.GSC_ONLY_MIN_IMPRESSIONS) || 10,
  max = Number(process.env.GSC_ONLY_MAX) || 50,
) {
  return [...ranks.entries()]
    .filter(([q, r]) => !known.has(q) && r.impressions >= minImpressions)
    .sort((a, b) => b[1].impressions - a[1].impressions)
    .slice(0, max)
    .map(([q]) => ({ keyword: q, volume: 0, difficulty: null as number | null, cpc: null, competition: 0, competition_level: null, monthly_searches: null }));
}
