/**
 * Step 10 (F12) — pure helpers for the SEO dashboard: keyword filters, server-side totals,
 * "change went live" chart markers and per-part load status. No DB, no network.
 */

/** Position bands for the Site Keywords filter. Position 0 / NULL = not ranking. */
export const POSITION_BANDS = ["1-3", "4-10", "11-20", "21+", "none"] as const;
export type PositionBand = (typeof POSITION_BANDS)[number];

export function bandCondition(band: string | undefined): string | null {
  switch (band) {
    case "1-3": return "k.position BETWEEN 1 AND 3";
    case "4-10": return "k.position BETWEEN 4 AND 10";
    case "11-20": return "k.position BETWEEN 11 AND 20";
    case "21+": return "k.position > 20";
    case "none": return "(k.position IS NULL OR k.position = 0)";
    default: return null;
  }
}

/** "Has page": an intended page is set, or a page on the site is linked to the keyword. */
export function hasPageCondition(v: string | undefined): string | null {
  const has = "(k.intended_page_url IS NOT NULL OR EXISTS (SELECT 1 FROM page_keywords pkx WHERE pkx.keyword_id = k.id))";
  if (v === "yes") return has;
  if (v === "no") return `NOT ${has}`;
  return null;
}

export function sumClicks(points: Array<{ clicks?: number | null }> = []): number {
  return points.reduce((s, p) => s + (Number(p.clicks) || 0), 0);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** yyyy-mm-dd of a moment in IST. */
export function istDate(d: Date | string): string {
  const t = new Date(new Date(d).getTime() + 330 * 60_000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** The sparkline category format used by google.service (dd-mm-yyyy). */
export const toSparkDate = (iso: string) => iso.split("-").reverse().join("-");

const TYPE_LABEL: Record<string, string> = {
  meta_rewrite: "meta rewrite",
  canonical: "canonical",
  page_created: "new page",
  page_updated: "page rewrite",
  merge: "merge (301)",
};
export function changeLabel(type: string): string {
  return TYPE_LABEL[type] ?? type.replace(/^opportunity:/, "").replace(/_/g, " ");
}

export interface ChangeMarker {
  /** dd-mm-yyyy, same as the sparkline x categories */
  date: string;
  iso: string;
  count: number;
  label: string;
}

/** One marker per IST day with live changes inside [start, end] (yyyy-mm-dd, inclusive). */
export function changeMarkers(rows: Array<{ changed_at: Date | string; change_type: string }>, start: string, end: string): ChangeMarker[] {
  const days = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (!r?.changed_at) continue;
    const iso = istDate(r.changed_at);
    if (iso < start || iso > end) continue;
    const m = days.get(iso) ?? new Map<string, number>();
    const label = changeLabel(String(r.change_type ?? ""));
    m.set(label, (m.get(label) ?? 0) + 1);
    days.set(iso, m);
  }
  return [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([iso, m]) => {
      const count = [...m.values()].reduce((s, n) => s + n, 0);
      const parts = [...m.entries()].map(([l, n]) => `${n} ${l}${n === 1 ? "" : "s"}`);
      return { date: toSparkDate(iso), iso, count, label: `${count} change${count === 1 ? "" : "s"} live: ${parts.join(", ")}` };
    });
}

export type Part<T> = { status: "ok"; data: T } | { status: "failed"; error: string };

/** Runs one part of the overview; a failure is reported as "failed", never as empty data. */
export async function settle<T>(fn: () => Promise<T>): Promise<Part<T>> {
  try {
    return { status: "ok", data: await fn() };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "failed", error: msg.slice(0, 200) };
  }
}

const DAY = 86_400_000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Date range for Search Console: default = last 30 days ending 3 days ago (GSC lag), IST. */
export function overviewRange(q: { start_date?: string; end_date?: string }, now = new Date()): { start: string; end: string; days: number } {
  const end = q.end_date && ISO.test(q.end_date) ? q.end_date : istDate(new Date(now.getTime() - 3 * DAY));
  let start = q.start_date && ISO.test(q.start_date) ? q.start_date : istDate(new Date(Date.parse(end) - 30 * DAY));
  if (start > end) start = end;
  const days = Math.min(Math.max(Math.round((Date.parse(end) - Date.parse(start)) / DAY) + 1, 1), 500);
  return { start, end, days };
}

const slugify = (s: string) =>
  s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 70).replace(/-+$/, "");

/**
 * Step 10: "Plan page" on a missing service × city from the missing-pages report.
 * Builds a new_content opportunity; the daily agent drafts it (or turns it into a refresh
 * when a page already ranks). Returns null when the input is unusable.
 */
export function missingPagePlan(domain: string | null | undefined, city: unknown, service: unknown) {
  const c = String(city ?? "").trim().slice(0, 60);
  const s = String(service ?? "").trim().slice(0, 80);
  const d = String(domain ?? "").trim().replace(/\/+$/, "");
  if (!d || c.length < 2 || s.length < 2) return null;
  const keyword = `${s} in ${c}`.toLowerCase();
  return {
    url: `${d}/${slugify(`${s} ${c}`)}/`,
    keyword,
    topic: `${s} in ${c}`,
    city: c,
    service: s,
  };
}
