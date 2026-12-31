/**
 * SEO pointed at lead gaps (organic lead engine L6, decisions 29-Dec-2026): the pure rules.
 * No database, no network. Tests: lead-gap.rules.test.ts.
 *
 *  - keyword tags: city (from the words), intent (rules), intended page (proposal)
 *  - city weight: score × (gap ÷ target over the last 28 days), floor 0.2; no city × 0.5
 *  - one 60-day cooldown per URL across meta, refresh, canonical and merge
 *  - health-claims check for page content (blocks "Mark published"; only editing clears it)
 *  - brand facts: prefill from our data and the text block every prompt gets
 */

export const DAY_MS = 86_400_000;

// ── Cities ───────────────────────────────────────────────────────────

/** Words a search uses for a city → the city's name in n_master_cities. Longest phrases first. */
export const CITY_ALIASES: Array<[string, string]> = [
  ["greater noida", "Noida"],
  ["navi mumbai", "Mumbai"],
  ["new delhi", "Delhi"],
  ["delhi ncr", "Delhi"],
  ["visakhapatnam", "Vizag"],
  ["secunderabad", "Secunderabad"],
  ["hyderabad", "Hyderabad"],
  ["bangalore", "Bengaluru"],
  ["bengaluru", "Bengaluru"],
  ["vijayawada", "Vijayawada"],
  ["chandigarh", "Chandigarh"],
  ["gurugram", "Gurugram"],
  ["gurgaon", "Gurugram"],
  ["mumbai", "Mumbai"],
  ["bombay", "Mumbai"],
  ["chennai", "Chennai"],
  ["madras", "Chennai"],
  ["mysuru", "Mysore"],
  ["mysore", "Mysore"],
  ["noida", "Noida"],
  ["delhi", "Delhi"],
  ["vizag", "Vizag"],
  ["pune", "Pune"],
  ["ncr", "Delhi"],
];

const norm = (s: string | null | undefined) =>
  String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * The city a keyword names, as an n_master_cities name, or null. `openCities` (names) limits the
 * answer to cities we serve; a city outside it is still returned when listed in CITY_ALIASES, so
 * "home care chennai" is tagged even before Chennai has a page.
 */
export function tagCity(keyword: string, openCities: string[] = []): string | null {
  const kw = ` ${norm(keyword)} `;
  for (const [alias, city] of CITY_ALIASES) {
    if (kw.includes(` ${alias} `)) return city;
  }
  for (const c of openCities) {
    const n = norm(c);
    if (n && kw.includes(` ${n} `)) return c;
  }
  return null;
}

/** Every word a URL may use for this city (for "page names the city"). */
export function cityUrlWords(city: string): string[] {
  const words = new Set<string>([norm(city).replace(/ /g, "-")]);
  for (const [alias, c] of CITY_ALIASES) if (c === city && alias !== "ncr") words.add(alias.replace(/ /g, "-"));
  return [...words].filter(Boolean);
}

export function urlNamesCity(url: string, city: string): boolean {
  let path = String(url || "").toLowerCase();
  try {
    path = new URL(path).pathname;
  } catch {
    /* already a path */
  }
  const parts = path.split(/[^a-z0-9]+/).filter(Boolean).join("-");
  const padded = `-${parts}-`;
  return cityUrlWords(city).some((w) => padded.includes(`-${w}-`));
}

// ── Intent ───────────────────────────────────────────────────────────

export type Intent = "service" | "info" | "brand" | "jobs";
export const INTENTS: Intent[] = ["service", "info", "brand", "jobs"];

const JOBS = /\b(jobs?|vacanc(y|ies)|salar(y|ies)|hiring|recruit\w*|careers?|openings?|part time|full time|work from home)\b/;
const BRAND = /\b(life ?circle|lifecircle)\b/;
const QUESTION = /^(how|what|why|when|which|is|can|does|do|should|tips?)\b/;
const SERVICE =
  /\b(care|caring|carers?|caregiv\w*|caretak\w*|nurse|nurses|nursing|attendants?|ayah|aaya|maid|physio\w*|home ?health\w*|healthcare|elder\w*|old age|seniors?|bedridden|patient care|baby ?sitter|nanny|icu at home|services?)\b/;

/**
 * Rules (decision 29-Dec-2026): jobs / vacancy / salary words → jobs; "life circle" → brand;
 * care / nurse / attendant words → service; else info. A question ("how to care for…") is info,
 * even with a care word: the searcher wants to learn, not to book.
 */
export function tagIntent(keyword: string): Intent {
  const kw = norm(keyword);
  if (JOBS.test(kw)) return "jobs";
  if (BRAND.test(kw)) return "brand";
  if (QUESTION.test(kw)) return "info";
  if (SERVICE.test(kw)) return "service";
  return "info";
}

/** The proposed intended page: most impressions among our pages whose URL names the keyword's city. */
export function proposeIntendedPage(
  city: string | null,
  pages: Array<{ url: string; impressions: number | null }>,
): string | null {
  if (!city) return null;
  const named = pages
    .filter((p) => p.url && urlNamesCity(p.url, city))
    .sort((a, b) => (Number(b.impressions) || 0) - (Number(a.impressions) || 0));
  return named[0]?.url ?? null;
}

export interface KeywordTags {
  city: string | null;
  intent: Intent;
  intended_page_url: string | null;
}

/**
 * New automatic tags for one keyword. A value a person set (*_manual) is kept as it is; the
 * intended page proposal uses the manual city when there is one.
 */
export function autoTags(
  k: {
    keyword: string;
    city?: string | null;
    intent?: string | null;
    intended_page_url?: string | null;
    city_manual?: number | boolean;
    intent_manual?: number | boolean;
    page_manual?: number | boolean;
  },
  rankingPages: Array<{ url: string; impressions: number | null }>,
  openCities: string[] = [],
): KeywordTags {
  const city = k.city_manual ? k.city ?? null : tagCity(k.keyword, openCities);
  const intent = k.intent_manual && INTENTS.includes(k.intent as Intent) ? (k.intent as Intent) : tagIntent(k.keyword);
  const intended_page_url = k.page_manual ? k.intended_page_url ?? null : proposeIntendedPage(city, rankingPages);
  return { city, intent, intended_page_url };
}

// ── City weight (R15) ────────────────────────────────────────────────

export const WEIGHT_FLOOR = 0.2;
export const NO_CITY_WEIGHT = 0.5;
export const GAP_WINDOW_DAYS = 28;

export interface LeadGroup {
  key: string;
  label: string;
  cities: string[];
  target: number;
}

/** Same defaults as the City Lead Target board (lifecircle-hp-backend app/lead-targets/config.js). */
export const DEFAULT_GROUPS: LeadGroup[] = [
  { key: "hyderabad", label: "Hyderabad + Secunderabad", cities: ["Hyderabad", "Secunderabad"], target: 10 },
  { key: "delhi-ncr", label: "Delhi NCR", cities: ["Delhi", "Gurugram", "Noida"], target: 5 },
  { key: "bengaluru", label: "Bengaluru", cities: ["Bengaluru"], target: 5 },
  { key: "mumbai", label: "Mumbai", cities: ["Mumbai"], target: 5 },
  { key: "pune", label: "Pune", cities: ["Pune"], target: 5 },
];
export const DEFAULT_TARGET = 5;

export interface CityGap {
  key: string;
  label: string;
  cities: string[];
  target: number;
  per_day: number;
  gap: number;
  weight: number;
}

/** weight = gap ÷ target, never below the floor. */
export function weightOf(target: number, perDay: number): number {
  if (!(target > 0)) return 1;
  const gap = Math.max(0, target - (Number(perDay) || 0));
  return Math.max(WEIGHT_FLOOR, Math.round((gap / target) * 100) / 100);
}

/**
 * Qualified leads per city over the window → one row per lead group. A city not in a group is its
 * own group with the default target (as on the board).
 */
export function buildGaps(
  openCities: string[],
  qualifiedByCity: Record<string, number>,
  groups: LeadGroup[] = DEFAULT_GROUPS,
  defaultTarget = DEFAULT_TARGET,
  days = GAP_WINDOW_DAYS,
): CityGap[] {
  const lower = (s: string) => s.toLowerCase();
  const grouped = new Set(groups.flatMap((g) => g.cities.map(lower)));
  const all: LeadGroup[] = [
    ...groups,
    ...openCities
      .filter((c) => !grouped.has(lower(c)))
      .map((c) => ({ key: lower(c).replace(/\s+/g, "-"), label: c, cities: [c], target: defaultTarget })),
  ];
  const countOf = (c: string) =>
    Object.entries(qualifiedByCity).reduce((s, [name, n]) => (lower(name) === lower(c) ? s + (Number(n) || 0) : s), 0);
  return all.map((g) => {
    const total = g.cities.reduce((s, c) => s + countOf(c), 0);
    const perDay = Math.round((total / days) * 10) / 10;
    return {
      key: g.key,
      label: g.label,
      cities: g.cities,
      target: g.target,
      per_day: perDay,
      gap: Math.max(0, Math.round((g.target - perDay) * 10) / 10),
      weight: weightOf(g.target, perDay),
    };
  });
}

/**
 * The multiplier for a keyword or opportunity in this city. No gaps known (lead data unreachable)
 * → 1 for everything, so ranking is unchanged rather than skewed.
 */
export function cityWeight(city: string | null | undefined, gaps: CityGap[] | null): number {
  if (!gaps || !gaps.length) return 1;
  if (!city) return NO_CITY_WEIGHT;
  const g = gaps.find((x) => x.cities.some((c) => c.toLowerCase() === city.toLowerCase()));
  return g ? g.weight : NO_CITY_WEIGHT;
}

/** Order of planned opportunities: (4 − priority) × city weight, higher first. */
export function opportunityRank(priority: number | string | null | undefined, weight: number): number {
  const p = Math.min(3, Math.max(1, Number(priority) || 3));
  return Math.round((4 - p) * weight * 1000) / 1000;
}

// ── Cooldown (one per URL) ───────────────────────────────────────────

export const COOLDOWN_DAYS = 60;

export function normalizeUrl(url: string | null | undefined): string {
  return String(url ?? "").trim().toLowerCase().replace(/\/+$/, "");
}

export interface UrlEvent {
  url: string;
  kind: string; // meta_rewrite | canonical | page_updated | merge | …
  state: "pending" | "done";
  at: string | Date; // when it went live (done) or was queued (pending)
}

const LABEL: Record<string, string> = {
  meta_rewrite: "a meta rewrite",
  canonical: "a canonical change",
  page_updated: "a content refresh",
  page_created: "a new page",
  refresh: "a content refresh",
  merge: "a merge (301)",
};
const label = (kind: string) => LABEL[kind] ?? (kind.startsWith("opportunity:") ? "a completed task" : `a ${kind} change`);

/** URL (normalised) → why it must not get another change now. */
export function cooldownBlocks(events: UrlEvent[], nowMs = Date.now(), days = COOLDOWN_DAYS): Map<string, string> {
  const out = new Map<string, string>();
  const sorted = [...events].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  for (const e of sorted.filter((x) => x.state === "pending")) {
    const key = normalizeUrl(e.url);
    if (key && !out.has(key)) out.set(key, `${label(e.kind)} is already waiting`);
  }
  for (const e of sorted.filter((x) => x.state === "done")) {
    const key = normalizeUrl(e.url);
    if (!key || out.has(key)) continue;
    const at = new Date(e.at).getTime();
    if (!Number.isFinite(at)) continue;
    const until = at + days * DAY_MS;
    if (until > nowMs) {
      out.set(
        key,
        `${label(e.kind)} went live on ${new Date(at).toISOString().slice(0, 10)}; cooldown until ${new Date(until).toISOString().slice(0, 10)}`,
      );
    }
  }
  return out;
}

// ── Health-claims check (R5, L6-7) ───────────────────────────────────

const PAGE_CLAIMS: Array<[RegExp, string]> = [
  [/\b\d+(\.\d+)?\s?(mg|mcg|ml|iu|units?|tablets?|drops)\b/i, "a medicine dose"],
  [/\b(cure|cures|cured|curing|curable)\b/i, "a cure claim"],
  [/\b(heal|heals|healed)\s+(your|the|his|her|their)?\s*(disease|condition|illness|dementia|alzheimer'?s|parkinson'?s|diabetes|cancer|stroke|arthritis)/i, "a healing claim"],
  [/\brevers(e|es|ed|ing)\s+(the\s+)?(dementia|alzheimer'?s|parkinson'?s|diabetes|ageing|aging|disease|condition)/i, "a reversal claim"],
  [/\b(we|our\s+\w+|caregivers?|caretakers?|attendants?|nurses?)\s+(can\s+|will\s+|also\s+)?diagnos/i, "a diagnosis by our staff"],
  [/\b(diagnose|diagnosing)\s+(your|the|a|any)\b/i, "a diagnosis"],
  [/\bguarantee[sd]?\s+(\w+\s+)?(recovery|results?|cure|healing|improvement|health)/i, "a guaranteed health outcome"],
  [/\b100\s?%\s+(recovery|cure|safe|results?|healing)/i, "an absolute health claim"],
  [/\b(prescribe|prescribes|prescribing)\b/i, "prescribing"],
  [/\b(stop|change|increase|reduce)\s+(your|their|his|her)\s+(medicine|medication|dose|dosage|tablets?)/i, "medicine advice"],
  [/\bsalar(y|ies)\b/i, "'salary' (caregivers are paid for work done)"],
];

export interface ClaimFlag {
  sentence: string;
  reason: string;
}

/** Splits Markdown / HTML into sentences, without markup. */
export function sentences(text: string): string[] {
  return String(text || "")
    .replace(/\\n/g, "\n") // content saved as a JSON string keeps literal \n
    .replace(/<[^>]+>/g, " ")
    .replace(/[#*_`>|]/g, " ")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 2);
}

/** Each sentence that makes a health claim, once, with the first reason found. Empty = clean. */
export function claimsCheck(...texts: Array<string | null | undefined>): ClaimFlag[] {
  const out: ClaimFlag[] = [];
  const seen = new Set<string>();
  for (const s of texts.flatMap((t) => sentences(t ?? ""))) {
    const hit = PAGE_CLAIMS.find(([re]) => re.test(s));
    if (!hit || seen.has(s)) continue;
    seen.add(s);
    out.push({ sentence: s.length > 300 ? `${s.slice(0, 297)}...` : s, reason: `Contains ${hit[1]}` });
  }
  return out;
}

// ── Brand facts (R4, L6-6) ───────────────────────────────────────────

export interface PriceBand {
  service: string;
  from: number;
  to: number;
  unit: string;
}

export interface BrandFacts {
  brand_name: string;
  founded_year: string | null;
  caregivers_trained: string | null;
  cities: Array<{ name: string; prices: PriceBand[] }>;
  services: string[];
  other_facts: string[];
}

/** Services the price bands show (same list as the website bar, server pca/intake/site.service.js). */
export const PRICE_SERVICES = ["Caregiving", "Caregiving (Premium)", "Nursing"];

/** Prefill from our data: open cities, active services, price bands after base discount. */
export function prefillFacts(input: {
  brand_name: string;
  cities: Array<{ id: number; name: string }>;
  rates: Array<{ city_id: number; service: string; unit: string | null; final: number | string }>;
  services: string[];
}): BrandFacts {
  const bands = new Map<string, PriceBand>();
  for (const r of input.rates) {
    const price = Math.round(Number(r.final));
    if (!Number.isFinite(price) || price <= 0) continue;
    const key = `${r.city_id}|${r.service}`;
    const b = bands.get(key) ?? { service: r.service, from: price, to: price, unit: String(r.unit || "PERDAY").toUpperCase() };
    b.from = Math.min(b.from, price);
    b.to = Math.max(b.to, price);
    bands.set(key, b);
  }
  return {
    brand_name: input.brand_name,
    founded_year: null,
    caregivers_trained: null,
    cities: input.cities.map((c) => ({
      name: c.name,
      prices: PRICE_SERVICES.map((s) => bands.get(`${c.id}|${s}`)).filter((b): b is PriceBand => !!b),
    })),
    services: [...new Set(input.services.map((s) => s.trim()).filter(Boolean))],
    other_facts: [],
  };
}

/** Validates a saved facts object; returns an error message or null. */
export function factsProblem(f: any): string | null {
  if (!f || typeof f !== "object") return "Facts are missing";
  if (!String(f.brand_name ?? "").trim()) return "Brand name is required";
  if (!Array.isArray(f.cities) || !f.cities.length) return "At least one city is required";
  if (!Array.isArray(f.services)) return "Services must be a list";
  for (const c of f.cities) {
    if (!String(c?.name ?? "").trim()) return "Every city needs a name";
    for (const p of c.prices ?? []) {
      if (!(Number(p.from) > 0) || !(Number(p.to) >= Number(p.from))) return `Price band for ${c.name} is not valid`;
    }
  }
  if (f.other_facts && !Array.isArray(f.other_facts)) return "Other facts must be a list";
  const text = [...(f.other_facts ?? []), ...(f.services ?? [])].join("\n");
  const claims = claimsCheck(text);
  if (claims.length) return `A fact makes a health claim: "${claims[0].sentence}"`;
  return null;
}

const UNIT: Record<string, string> = { PERDAY: "per day", PERHOUR: "per hour", PERMONTH: "per month", PERVISIT: "per visit" };
const rupees = (n: number) => `Rs ${Math.round(n).toLocaleString("en-IN")}`;

/** The block every content prompt gets. Missing facts say "not given" so the model never invents them. */
export function factsText(f: BrandFacts | null, city?: string | null): string {
  if (!f) {
    return [
      "No brand facts are configured yet.",
      "Do not state any price, year, count, award, testimonial or other fact about the brand.",
    ].join("\n");
  }
  const cities = city ? f.cities.filter((c) => c.name.toLowerCase() === city.toLowerCase()) : f.cities;
  const lines = [
    `- Brand: ${f.brand_name}`,
    `- Cities served: ${f.cities.map((c) => c.name).join(", ") || "not given"}`,
    `- Services: ${f.services.join(", ") || "not given"}`,
    `- Founded: ${f.founded_year || "not given (do not state a year)"}`,
    `- Caregivers trained: ${f.caregivers_trained || "not given (do not state a number)"}`,
  ];
  const priced = cities.filter((c) => c.prices.length);
  if (priced.length) {
    lines.push("- Price bands (state only these, as a range, with 'starting from' wording):");
    for (const c of priced) {
      lines.push(
        `  - ${c.name}: ${c.prices.map((p) => `${p.service} ${rupees(p.from)}${p.to > p.from ? `-${rupees(p.to)}` : ""} ${UNIT[p.unit] ?? p.unit.toLowerCase()}`).join("; ")}`,
      );
    }
  } else {
    lines.push("- Price bands: not given for this city (do not state any price)");
  }
  for (const o of f.other_facts) if (String(o).trim()) lines.push(`- ${String(o).trim()}`);
  return lines.join("\n");
}
