/**
 * Learn weekly (L8) — pure rules, no I/O. Decisions of 29-Dec-2026:
 *
 *  - Page changes are judged by leads from that page, qualified first: PCA-qualified leads when the two
 *    windows hold 3 or more, else website forms + Call / WhatsApp taps, else (under 3 of either) the
 *    Search Console clicks verdict, marked "clicks only".
 *  - A move counts only past BOTH 2 leads and 30 % of the before number.
 *  - Keyword group = city × topic. A group whose last two lead-judged page changes failed is parked 90 days.
 *  - Channels per city (S7) are scored on qualified leads per item posted. After 8 weeks with 8+ items
 *    and 0 qualified leads the channel is flagged "minimum effort" in that city.
 *  - Change types that worked in a city lift opportunity priority there (and failed ones lower it).
 */

export const LEAD_MIN_DELTA = 2;
export const LEAD_MIN_PCT = 0.3;
export const MIN_SIGNAL = 3;
export const PARK_DAYS = 90;
export const PARK_AFTER_FAILS = 2;
export const MIN_EFFORT_WEEKS = 8;
export const MIN_EFFORT_ITEMS = 8;
export const PAST_RESULTS_MAX = 3;
const DAY = 86_400_000;
const IST = 330 * 60_000;

export type LeadVerdict = "improved" | "declined" | "unchanged";
export type LeadBasis = "qualified" | "leads" | "clicks";

// ── Dates ────────────────────────────────────────────────────────────

export const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}
/** Monday (IST) of the week holding `ms`. */
export function weekOf(ms = Date.now()): string {
  const day = istDay(ms);
  const dow = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(day, -dow);
}
export const isMonday = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).getUTCDay() === 1;
export const dayOf = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "").slice(0, 10));

// ── Pages ────────────────────────────────────────────────────────────

/** A page URL or path as n_site_page_stat stores it: lower-case path with a trailing slash (hp lead-targets/pages.js). */
export function pathOf(url: unknown): string | null {
  let s = String(url ?? "").trim();
  if (!s) return null;
  try {
    if (/^https?:\/\//i.test(s)) s = new URL(s).pathname;
  } catch {
    return null;
  }
  s = s.split(/[?#]/)[0].toLowerCase();
  if (!s.startsWith("/")) return null;
  return s.endsWith("/") ? s : `${s}/`;
}

// ── Keyword groups (city × topic) ────────────────────────────────────

/** First match wins: specific conditions before the general service words. */
export const TOPICS: Array<[string, RegExp]> = [
  ["dementia", /\b(dementia|alzheimer'?s?)\b/],
  ["parkinsons", /\bparkinson'?s?\b/],
  ["stroke", /\b(stroke|paralysis|paralytic)\b/],
  ["palliative", /\b(palliative|cancer|end of life|hospice)\b/],
  ["bedridden", /\b(bed ?ridden|bed bound)\b/],
  ["post_surgery", /\b(surgery|surgical|post operative|post op|fracture|hospital discharge|knee replacement|hip replacement)\b/],
  ["baby", /\b(baby|newborn|new born|japa|mother care|postnatal)\b/],
  ["physio", /\b(physio|physiotherapy|physiotherapist)\b/],
  ["jobs", /\b(jobs?|career|hiring|vacancy|vacancies)\b/],
  ["nursing", /\b(nurse|nurses|nursing|icu)\b/],
  ["attendant", /\b(attendant|caretaker|care taker|caregiver|care giver|aaya|ayah|helper)\b/],
  ["elder", /\b(elder|elderly|senior|seniors|old age|geriatric|aged)\b/],
];
export const TOPIC_KEYS = [...TOPICS.map((t) => t[0]), "general"];

export function topicOf(texts: Array<string | null | undefined>): string {
  const text = ` ${texts.map((t) => String(t ?? "")).join(" ").toLowerCase().replace(/[/_\-.?=&]+/g, " ")} `;
  return TOPICS.find(([, re]) => re.test(text))?.[0] ?? "general";
}
export const groupKey = (city: string | null | undefined, topic: string) => `${(city ?? "").toLowerCase()}|${topic}`;
export const groupLabel = (city: string | null | undefined, topic: string) => `${city || "No city"} · ${topic.replace(/_/g, " ")}`;

// ── Lead verdict ─────────────────────────────────────────────────────

export interface LeadNumbers {
  before_leads: number;
  after_leads: number;
  before_qualified: number;
  after_qualified: number;
  before_taps: number;
  after_taps: number;
}

export function moved(before: number, after: number): LeadVerdict {
  const delta = after - before;
  const need = Math.max(LEAD_MIN_DELTA, before * LEAD_MIN_PCT);
  if (delta >= need) return "improved";
  if (delta <= -need) return "declined";
  return "unchanged";
}

/** The lead verdict and its basis. `clicksVerdict` is change-impact's verdict, used under 3 leads. */
export function leadVerdict(n: LeadNumbers, clicksVerdict: string | null): { verdict: LeadVerdict | null; basis: LeadBasis } {
  const q = n.before_qualified + n.after_qualified;
  if (q >= MIN_SIGNAL) return { verdict: moved(n.before_qualified, n.after_qualified), basis: "qualified" };
  const b = n.before_leads + n.before_taps;
  const a = n.after_leads + n.after_taps;
  if (a + b >= MIN_SIGNAL) return { verdict: moved(b, a), basis: "leads" };
  const cv = clicksVerdict === "improved" || clicksVerdict === "declined" || clicksVerdict === "unchanged" ? clicksVerdict : null;
  return { verdict: cv, basis: "clicks" };
}

/**
 * A failed change: no lift although we had lead data, or a fall in clicks when there wasn't.
 * "Unchanged" on clicks only (too few leads either way) is not a failure; it says nothing.
 */
export function isFailure(verdict: string | null, basis: string | null): boolean {
  if (verdict === "declined") return true;
  return verdict === "unchanged" && (basis === "qualified" || basis === "leads");
}

// ── Park rule ────────────────────────────────────────────────────────

export interface JudgedChange {
  id: string;
  city: string | null;
  topic: string;
  changed_at: string; // ISO or day
  lead_verdict: string | null;
  lead_basis: string | null;
}
export interface ParkRow {
  city: string;
  topic: string;
  parked_at: string;
  status: string;
}

/**
 * Groups to park now: the last two judged changes both failed, and the newer one came after the
 * group's last park (so an unparked or expired group is not parked again on the same two changes).
 */
export function groupsToPark(changes: JudgedChange[], parks: ParkRow[]): Array<{ city: string; topic: string; ids: string[] }> {
  const byGroup = new Map<string, JudgedChange[]>();
  for (const c of changes) {
    if (!c.lead_verdict) continue;
    const k = groupKey(c.city, c.topic);
    byGroup.set(k, [...(byGroup.get(k) ?? []), c]);
  }
  const out: Array<{ city: string; topic: string; ids: string[] }> = [];
  for (const list of byGroup.values()) {
    const last = [...list].sort((a, b) => String(b.changed_at).localeCompare(String(a.changed_at))).slice(0, PARK_AFTER_FAILS);
    if (last.length < PARK_AFTER_FAILS || !last.every((c) => isFailure(c.lead_verdict, c.lead_basis))) continue;
    const city = last[0].city ?? "";
    const topic = last[0].topic;
    const lastPark = parks
      .filter((p) => p.city.toLowerCase() === city.toLowerCase() && p.topic === topic)
      .sort((a, b) => String(b.parked_at).localeCompare(String(a.parked_at)))[0];
    if (lastPark && (lastPark.status === "parked" || String(lastPark.parked_at) >= String(last[0].changed_at))) continue;
    out.push({ city, topic, ids: last.map((c) => c.id) });
  }
  return out;
}

export function isParked(parks: Array<ParkRow & { park_until: string }>, city: string | null, topic: string, today: string): boolean {
  return parks.some(
    (p) => p.status === "parked" && dayOf(p.park_until) >= today && p.city.toLowerCase() === (city ?? "").toLowerCase() && p.topic === topic,
  );
}

// ── Priority from past results ───────────────────────────────────────

/** The change_impact change types an opportunity type produces. */
export function changeTypesFor(opportunityType: string): string[] {
  const t = String(opportunityType || "");
  if (t === "new_content") return ["page_created", "opportunity:new_content"];
  if (t === "refresh_content") return ["page_updated", "opportunity:refresh_content"];
  if (t === "meta_rewrite" || t === "low_ctr") return ["meta_rewrite", `opportunity:${t}`];
  return [`opportunity:${t}`, t];
}

/**
 * Priority factor for a change type in a city: 1 + 0.25 × (worked − failed) ÷ judged, clipped to
 * 0.75 – 1.25. Fewer than 2 judged changes → 1 (no evidence).
 */
export function priorityFactor(results: Array<{ lead_verdict: string | null; lead_basis: string | null }>): number {
  const judged = results.filter((r) => r.lead_verdict);
  if (judged.length < 2) return 1;
  const worked = judged.filter((r) => r.lead_verdict === "improved").length;
  const failed = judged.filter((r) => isFailure(r.lead_verdict, r.lead_basis)).length;
  const f = 1 + (0.25 * (worked - failed)) / judged.length;
  return Math.round(Math.min(1.25, Math.max(0.75, f)) * 100) / 100;
}

// ── PAST RESULTS prompt block ────────────────────────────────────────

export interface PastChange {
  changed_at: string;
  change_type: string;
  url: string;
  before_leads: number | null;
  after_leads: number | null;
  before_qualified: number | null;
  after_qualified: number | null;
  before_taps: number | null;
  after_taps: number | null;
  before_clicks: number | null;
  after_clicks: number | null;
  lead_verdict: string | null;
  lead_basis: string | null;
  same_page: boolean;
}
export interface PastReason {
  at: string;
  kind: "rejected" | "dismissed";
  reason: string;
}

export const NO_PAST = "No past results for this page or its keyword group yet.";

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const clean = (s: unknown) => String(s ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();

export function resultLine(c: PastChange): string {
  const day = dayOf(c.changed_at);
  const what = c.same_page ? "this page" : pathOf(c.url) ?? c.url;
  let numbers: string;
  if (c.lead_basis === "qualified") numbers = `qualified leads ${c.before_qualified ?? 0} → ${c.after_qualified ?? 0}`;
  else if (c.lead_basis === "leads")
    numbers = `leads + taps ${(c.before_leads ?? 0) + (c.before_taps ?? 0)} → ${(c.after_leads ?? 0) + (c.after_taps ?? 0)}`;
  else numbers = `clicks only ${c.before_clicks ?? 0} → ${c.after_clicks ?? 0}`;
  const v = c.lead_verdict ?? "not measured yet";
  return `- ${day} · ${c.change_type.replace(/^opportunity:/, "")} on ${what} · ${numbers} (${v})`;
}

/** The block for {{past_results}}: last 3 changes on the URL and its keyword group, plus recent reject / dismiss reasons. */
export function pastResultsText(changes: PastChange[], reasons: PastReason[]): string {
  const lines: string[] = [];
  const list = [...changes].sort((a, b) => String(b.changed_at).localeCompare(String(a.changed_at))).slice(0, PAST_RESULTS_MAX);
  for (const c of list) lines.push(resultLine(c));
  const rs = [...reasons]
    .filter((r) => clean(r.reason))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, PAST_RESULTS_MAX);
  if (!lines.length && !rs.length) return NO_PAST;
  if (rs.length) {
    lines.push("Recent drafts people turned down, and why:");
    for (const r of rs) lines.push(`- ${dayOf(r.at)} · ${r.kind}: "${short(clean(r.reason), 160)}"`);
  }
  lines.push("Repeat what brought leads; do not repeat an approach that failed or was turned down.");
  return lines.join("\n");
}

// ── Channels per city (S7) ───────────────────────────────────────────

/** n_master_user_source names → channel key (after the L2 SQL, with older names). */
export const CHANNEL_SOURCES: Record<string, string[]> = {
  gbp: ["google maps / business profile", "google maps", "gbp"],
  facebook: ["facebook"],
  instagram: ["instagram"],
  youtube: ["youtube"],
  quora: ["quora"],
  x: ["x (twitter)", "twitter"],
  linkedin: ["linkedin"],
  reddit: ["reddit"],
  wa_channel: ["whatsapp channel"],
};
export const CHANNEL_LABELS: Record<string, string> = {
  gbp: "Google Business Profile",
  facebook: "Facebook",
  instagram: "Instagram",
  youtube: "YouTube",
  quora: "Quora",
  x: "X (Twitter)",
  linkedin: "LinkedIn",
  reddit: "Reddit",
  wa_channel: "WhatsApp Channel",
};
export function channelOfSource(name: unknown): string | null {
  const n = String(name ?? "").trim().toLowerCase();
  if (!n) return null;
  return Object.keys(CHANNEL_SOURCES).find((k) => CHANNEL_SOURCES[k].includes(n)) ?? null;
}

export interface ChannelCell {
  city_key: string;
  channel: string;
  items: number;
  qualified: number;
  leads: number;
  first_item_day: string | null;
}
export function channelScore(c: ChannelCell, today: string) {
  const perItem = c.items > 0 ? Math.round((c.qualified / c.items) * 100) / 100 : null;
  const weeks = c.first_item_day ? Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${c.first_item_day}T00:00:00Z`)) / (7 * DAY)) : 0;
  const minEffort = weeks >= MIN_EFFORT_WEEKS && c.items >= MIN_EFFORT_ITEMS && c.qualified === 0;
  return { ...c, qualified_per_item: perItem, weeks, min_effort: minEffort };
}

// ── Top / bottom ─────────────────────────────────────────────────────

export interface ScoredItem {
  kind: "page" | "social" | "community" | "gbp";
  id: string;
  label: string;
  city: string | null;
  channel: string | null;
  qualified: number; // gained (page change: after − before) or brought (posts)
  leads: number;
  basis: string;
  detail: string;
}
const score = (i: ScoredItem) => i.qualified * 1000 + i.leads;
export function topBottom(items: ScoredItem[], n: number): { top: ScoredItem[]; bottom: ScoredItem[] } {
  const sorted = [...items].sort((a, b) => score(b) - score(a) || a.label.localeCompare(b.label));
  const top = sorted.filter((i) => score(i) > 0).slice(0, n);
  const topIds = new Set(top.map((i) => `${i.kind}:${i.id}`));
  const bottom = [...sorted].reverse().filter((i) => !topIds.has(`${i.kind}:${i.id}`)).slice(0, n);
  return { top, bottom };
}

// ── GBP week after vs before ─────────────────────────────────────────

export function gbpWindows(firstPostDay: string) {
  return { before_from: addDays(firstPostDay, -7), before_to: addDays(firstPostDay, -1), after_from: firstPostDay, after_to: addDays(firstPostDay, 6) };
}

// ── Mail ─────────────────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

export function mailHtml(r: { week_of: string; top: ScoredItem[]; bottom: ScoredItem[]; parked_new: number; min_effort: Array<{ city_label: string; channel: string }>; link: string | null }): string {
  const rows = (list: ScoredItem[]) =>
    list.length
      ? list
          .map(
            (i) =>
              `<tr><td style="padding:4px 8px">${esc(i.kind)}</td><td style="padding:4px 8px">${esc(i.label)}</td><td style="padding:4px 8px">${esc(i.city ?? "")}</td><td style="padding:4px 8px;text-align:right">${i.qualified}</td><td style="padding:4px 8px;text-align:right">${i.leads}</td><td style="padding:4px 8px">${esc(i.detail)}</td></tr>`,
          )
          .join("")
      : `<tr><td colspan="6" style="padding:4px 8px;color:#666">Nothing measured yet.</td></tr>`;
  const head = `<tr style="background:#f3f4f6"><th style="padding:4px 8px;text-align:left">Kind</th><th style="padding:4px 8px;text-align:left">What</th><th style="padding:4px 8px;text-align:left">City</th><th style="padding:4px 8px">Qualified</th><th style="padding:4px 8px">Leads</th><th style="padding:4px 8px;text-align:left">Detail</th></tr>`;
  const minEffort = r.min_effort.length
    ? `<p><b>Minimum effort</b> (8 weeks, 8+ items, no qualified lead): ${r.min_effort.map((m) => `${esc(m.channel)} in ${esc(m.city_label)}`).join(", ")}.</p>`
    : "";
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111">
<p>What worked — week of ${esc(r.week_of)}</p>
<p><b>Top 5 by leads</b></p><table style="border-collapse:collapse">${head}${rows(r.top)}</table>
<p><b>Bottom 5</b></p><table style="border-collapse:collapse">${head}${rows(r.bottom)}</table>
${minEffort}
${r.parked_new ? `<p>${r.parked_new} keyword group(s) parked for 90 days this week (two failed changes in a row).</p>` : ""}
${r.link ? `<p><a href="${esc(r.link)}">Open What worked</a></p>` : ""}
<p style="color:#666">Life Circle</p></div>`;
}
