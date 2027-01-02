/**
 * Trend watch (L7t) — pure rules, no I/O (tested in trends.rules.test.ts).
 *
 *   weekOf / upcomingDays    Monday of the IST week; awareness days in the next 14 days
 *   TREND_LOCATIONS          Google Trends location per city group: the city where Trends has data
 *                            (Hyderabad, Bengaluru, Mumbai, Delhi, Chennai, Pune), else the state, else India
 *   parseRss                 headlines + links from an RSS feed (Google News, PIB); no article text
 *   parseTrends / parseSerp  DataForSEO responses → items
 *   cityKeyOf                which city group an item belongs to (by city words)
 *   validateTopics           S9: a topic survives only if it cites real item ids (source links)
 *   Budget                   monthly cap (Rs): stop before a call that would cross it
 */

export const BRIEF_TOPICS = 5;
export const PLAN_AHEAD_DAYS = 14;
export const FORMATS = ["poster", "reel", "quora", "gbp", "page"] as const;
export type Format = (typeof FORMATS)[number];
export type Source = "trends" | "news" | "pib" | "community" | "calendar";

const DAY = 86_400_000;
const IST = 330 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Monday (IST) of the week holding `ms`, as YYYY-MM-DD. */
export function weekOf(ms = Date.now()): string {
  const d = new Date(ms + IST);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  return iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - dow * DAY);
}
export const monthOf = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 7);
export function isMonday(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(`${day}T00:00:00Z`).getUTCDay() === 1;
}

export interface CalendarRow {
  id: number;
  name: string;
  month_day: string | null;
  on_date: string | null;
  theme: string | null;
  active: number | boolean;
}
/** Awareness days falling in [from, from + days], with the date each falls on this time. */
export function upcomingDays(rows: CalendarRow[], from: string, days = PLAN_AHEAD_DAYS) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = start + days * DAY;
  const out: Array<{ id: number; name: string; theme: string | null; date: string }> = [];
  for (const r of rows) {
    if (!Number(r.active)) continue;
    const candidates: string[] = [];
    if (r.on_date) candidates.push(String(r.on_date).slice(0, 10));
    if (r.month_day && /^\d{2}-\d{2}$/.test(r.month_day)) {
      const y = new Date(start).getUTCFullYear();
      candidates.push(`${y}-${r.month_day}`, `${y + 1}-${r.month_day}`);
    }
    const hit = candidates.find((c) => {
      const t = Date.parse(`${c}T00:00:00Z`);
      return t >= start && t <= end;
    });
    if (hit) out.push({ id: r.id, name: r.name, theme: r.theme, date: hit });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// ── Cities and Trends locations ──────────────────────────────────────

export interface TrendLocation {
  /** DataForSEO google_trends location_name, most specific first; India is always the last fallback. */
  names: string[];
  code: string;
}
/**
 * Per lead-target group key (lead-gap DEFAULT_GROUPS keys, or the open city's slug).
 * Override with TREND_LOCATIONS (JSON, same shape) if DataForSEO rejects a name.
 */
export const TREND_LOCATIONS: Record<string, TrendLocation> = {
  hyderabad: { names: ["Hyderabad,Telangana,India", "Telangana,India"], code: "HYD" },
  bengaluru: { names: ["Bengaluru,Karnataka,India", "Karnataka,India"], code: "BLR" },
  mumbai: { names: ["Mumbai,Maharashtra,India", "Maharashtra,India"], code: "MUM" },
  "delhi-ncr": { names: ["Delhi,India"], code: "NCR" },
  chennai: { names: ["Chennai,Tamil Nadu,India", "Tamil Nadu,India"], code: "CHE" },
  pune: { names: ["Pune,Maharashtra,India", "Maharashtra,India"], code: "PUN" },
  vizag: { names: ["Andhra Pradesh,India"], code: "VIZ" },
  vijayawada: { names: ["Andhra Pradesh,India"], code: "VJA" },
  mysore: { names: ["Karnataka,India"], code: "MYS" },
  chandigarh: { names: ["Chandigarh,India"], code: "CHD" },
};
export const INDIA = "India";

export function locationFor(key: string, override?: Record<string, TrendLocation> | null): TrendLocation {
  const hit = override?.[key] ?? TREND_LOCATIONS[key];
  if (hit) return { names: [...hit.names.filter((n) => n !== INDIA), INDIA], code: hit.code };
  return { names: [INDIA], code: key.replace(/[^a-z]/gi, "").slice(0, 3).toUpperCase() || "IND" };
}

/** Channel code for prefilled WhatsApp links, e.g. channelCode("FB", "pune") = "[FB-PUN]". */
export function channelCode(channel: string, key: string): string {
  return `[${channel}-${locationFor(key).code}]`;
}
export function withUtm(url: string, channel: string, key: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("utm_source", channel);
    u.searchParams.set("utm_medium", "organic");
    u.searchParams.set("utm_campaign", key);
    return u.toString();
  } catch {
    return url;
  }
}

export interface CityGroup {
  key: string;
  label: string;
  cities: string[];
}
const norm = (s: string) => ` ${s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()} `;
const CITY_WORDS: Record<string, string[]> = {
  Bengaluru: ["bangalore", "bengaluru"],
  Mysore: ["mysore", "mysuru"],
  Vizag: ["vizag", "visakhapatnam"],
  Delhi: ["delhi", "new delhi", "ncr"],
  Gurugram: ["gurugram", "gurgaon"],
  Mumbai: ["mumbai", "bombay", "navi mumbai"],
  Chennai: ["chennai", "madras"],
};
/** Every spelling of a group's cities (Bengaluru → bangalore, bengaluru; …). */
export function cityWords(cities: string[]): string[] {
  return [...new Set(cities.flatMap((c) => CITY_WORDS[c] ?? [c.toLowerCase()]))];
}
/** Which group an item's text names first, or null (national). */
export function cityKeyOf(text: string, groups: CityGroup[]): string | null {
  const t = norm(text);
  let best: { key: string; at: number } | null = null;
  for (const g of groups) {
    for (const c of g.cities) {
      for (const w of CITY_WORDS[c] ?? [c.toLowerCase()]) {
        const at = t.indexOf(` ${w} `);
        if (at >= 0 && (!best || at < best.at)) best = { key: g.key, at };
      }
    }
  }
  return best?.key ?? null;
}

// ── Parsing ──────────────────────────────────────────────────────────

export interface Item {
  source: Source;
  lang: string;
  term: string | null;
  title: string;
  url: string | null;
  snippet: string | null;
  score: number | null;
  published: string | null;
  city_key: string;
}

const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decode(m[1]) : "";
};
const toSql = (d: string) => {
  const t = Date.parse(d);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 19).replace("T", " ") : null;
};

/** RSS 2.0 items: title + link (+ date). Article bodies are never kept. */
export function parseRss(xml: string, max = 30): Array<{ title: string; url: string; published: string | null }> {
  const out: Array<{ title: string; url: string; published: string | null }> = [];
  for (const m of String(xml ?? "").matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    const title = tag(m[1], "title").slice(0, 500);
    const url = tag(m[1], "link");
    if (!title || !/^https?:\/\//i.test(url)) continue;
    out.push({ title, url: url.slice(0, 1000), published: toSql(tag(m[1], "pubDate")) });
    if (out.length >= max) break;
  }
  return out;
}

export function googleNewsUrl(term: string, lang: string): string {
  const ed = lang === "hi" ? { hl: "hi", ceid: "IN:hi" } : lang === "te" ? { hl: "te", ceid: "IN:te" } : { hl: "en-IN", ceid: "IN:en" };
  const q = encodeURIComponent(`${term} when:7d`);
  return `https://news.google.com/rss/search?q=${q}&hl=${ed.hl}&gl=IN&ceid=${ed.ceid}`;
}

/** Words that make a PIB release relevant even when no watch term matches. */
// The PIB feed serves Hindi titles, so Hindi words are matched too.
const PIB_WORDS = [
  "senior citizen", "elderly", "older person", "old age", "vay vandana", "geriatric", "palliative", "dementia", "caregiver",
  "वरिष्ठ नागरिक", "बुजुर्ग", "वृद्ध", "वय वंदना", "वयोश्री", "देखभाल", "डिमेंशिया",
];
export function pibRelevant(title: string, terms: string[]): boolean {
  const t = norm(title);
  return [...PIB_WORDS, ...terms].some((w) => t.includes(norm(w).trimEnd()));
}

/** Rising (and top) related queries from a DataForSEO google_trends/explore response. */
export function parseTrends(json: any): { rising: Array<{ query: string; value: number }>; top: Array<{ query: string; value: number }>; cost: number } {
  const task = json?.tasks?.[0];
  const items: any[] = task?.result?.[0]?.items ?? [];
  const list = items.find((i) => i?.type === "google_trends_queries_list")?.data ?? {};
  const pick = (a: any[]) =>
    (Array.isArray(a) ? a : [])
      .map((x) => ({ query: String(x?.query ?? "").trim(), value: Number(x?.value) || 0 }))
      .filter((x) => x.query);
  return { rising: pick(list.rising), top: pick(list.top), cost: Number(task?.cost ?? json?.cost) || 0 };
}

/** Why DataForSEO refused the task ("40501 Invalid Field: ..."), or null when it answered. 40102 = nothing found. */
export function taskProblem(json: any): string | null {
  const task = json?.tasks?.[0];
  const code = Number(task?.status_code ?? json?.status_code) || 0;
  if (code === 20000 || code === 40102) return null;
  return `${code || "no status"} ${String(task?.status_message ?? json?.status_message ?? "").slice(0, 200)}`.trim();
}
/** What a search answer held, for the log: status and how many items of each type. */
export function serpSummary(json: any): string {
  const task = json?.tasks?.[0];
  const counts: Record<string, number> = {};
  for (const i of task?.result?.[0]?.items ?? []) counts[String(i?.type)] = (counts[String(i?.type)] ?? 0) + 1;
  return `${task?.status_code ?? "no status"} ${task?.status_message ?? ""}, items ${JSON.stringify(counts)}`;
}

/** Organic results from a DataForSEO SERP response (community search). */
export function parseSerp(json: any): { results: Array<{ title: string; url: string; snippet: string; published: string | null }>; cost: number } {
  const task = json?.tasks?.[0];
  const items: any[] = task?.result?.[0]?.items ?? [];
  const results = items
    .filter((i) => i?.type === "organic" && /^https?:\/\//i.test(String(i?.url ?? "")))
    .map((i) => ({
      title: decode(String(i.title ?? "")).slice(0, 500),
      url: String(i.url).slice(0, 1000),
      snippet: decode(String(i.description ?? "")).slice(0, 400),
      published: i.timestamp ? toSql(String(i.timestamp)) : null,
    }));
  return { results, cost: Number(task?.cost ?? json?.cost) || 0 };
}
export const COMMUNITY_SITES = ["quora.com", "reddit.com", "youtube.com"];
export function communityQuery(term: string, city: string): string {
  return `${term} ${city} ${COMMUNITY_SITES.map((s) => `site:${s}`).join(" OR ")}`;
}

// ── Brief topics (S9) ────────────────────────────────────────────────

export interface Topic {
  title: string;
  why: string;
  sources: Array<{ id: number; title: string; url: string | null; source: Source }>;
  formats: Format[];
  keyword: string | null;
}
/**
 * Keeps only topics whose cited ids exist in this brief's items; a topic with no valid source is
 * dropped (S9: trends are ideas, every topic keeps its source link). Max BRIEF_TOPICS.
 */
export function validateTopics(raw: unknown, items: Array<{ id: number; title: string; url: string | null; source: Source }>): Topic[] {
  const byId = new Map(items.map((i) => [Number(i.id), i]));
  const list: any[] = Array.isArray((raw as any)?.topics) ? (raw as any).topics : Array.isArray(raw) ? (raw as any[]) : [];
  const out: Topic[] = [];
  for (const t of list) {
    const title = String(t?.title ?? "").trim().slice(0, 160);
    const why = String(t?.why ?? "").trim().slice(0, 600);
    const ids: number[] = (Array.isArray(t?.source_ids) ? t.source_ids : []).map(Number);
    const sources = [...new Set(ids)].map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => !!x);
    if (!title || !why || !sources.length) continue;
    const formats = (Array.isArray(t?.formats) ? t.formats : [])
      .map((f: unknown) => String(f).toLowerCase())
      .filter((f: string): f is Format => (FORMATS as readonly string[]).includes(f));
    const keyword = String(t?.keyword ?? "").trim().toLowerCase().slice(0, 120) || null;
    out.push({ title, why, sources: sources.map((s) => ({ id: s.id, title: s.title, url: s.url, source: s.source })), formats: [...new Set(formats)] as Format[], keyword });
    if (out.length >= BRIEF_TOPICS) break;
  }
  return out;
}

/** First JSON object in a model reply (tolerates ``` fences and chatter). */
export function firstJson(text: string): unknown {
  const s = String(text ?? "").replace(/```json|```/g, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}

/** Rising queries worth offering for "Add to keywords": deduped, care-related, top N. */
const CARE_WORDS = /\b(care|caregiv\w*|caretak\w*|nurs\w*|attendant|elder\w*|senior|old age|dementia|alzheimer\w*|parkinson\w*|stroke|palliative|bedridden|physio\w*|patient|home health|ayushman|vay vandana)\b/i;
export function risingToOffer(list: Array<{ query: string; value: number }>, max = 15) {
  const seen = new Set<string>();
  return list
    .filter((r) => CARE_WORDS.test(r.query))
    .filter((r) => {
      const k = r.query.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => b.value - a.value)
    .slice(0, max);
}

// ── Budget ───────────────────────────────────────────────────────────

export class CapReached extends Error {
  constructor(public spent: number, public cap: number) {
    super(`Monthly trend-watch cap reached (Rs ${spent.toFixed(0)} of Rs ${cap})`);
  }
}
/** In-memory guard for one run; the model persists spend. Estimate first, record the real cost after. */
export class Budget {
  constructor(public spent: number, public cap: number) {}
  ensure(estimateInr: number) {
    if (this.spent + estimateInr > this.cap) throw new CapReached(this.spent, this.cap);
  }
  add(inr: number) {
    this.spent += Math.max(0, inr);
  }
}
export const usdToInr = (usd: number, rate = 85) => Math.round(usd * rate * 100) / 100;

export function slug(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 70)
    .replace(/-+$/g, "");
}
