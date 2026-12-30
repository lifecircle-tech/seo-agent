/**
 * Community finder (L7b) — pure rules (community.rules.test.ts). Posting is always by hand, by a named
 * staff profile that says it works at Life Circle (S1). Helpful first, at most one link (S2).
 *
 *   SITES            per site: WhatsApp code, URL domains, answer length norms
 *   threadOf         a search result URL → { site, url (normalised) } or null (profiles, spaces, non-threads)
 *   scoreThread      city named + care words + a question + freshness; older than MAX_AGE_DAYS → null
 *   pickTop          best N per city, new threads only, one per URL
 *   answerLink       site link with utm_source=<site>&utm_medium=community&utm_campaign=<city>&utm_content=cf<id>
 *   checkAnswer      blocks: health claims, 'salary', superlatives, >1 link, no affiliation; notes: length, code
 *   postedUrlOk      the pasted URL is on the site's own domain
 *   weekProgress     answers (Quora + Reddit) and group replies posted this week vs target
 */
import { createHash } from "node:crypto";
import { claimsCheck } from "../lead-gap/lead-gap.rules.js";
import { locationFor } from "../trends/trends.rules.js";
import { KNOWN_CITY_CODES, superlativeHit } from "../social/social.rules.js";

export type Site = "quora" | "reddit" | "facebook";
export interface SiteRule {
  label: string;
  code: string; // WhatsApp channel code (server pca/lib/attribution.js CHANNEL_CODES)
  domains: string[];
  minWords: number;
  maxWords: number;
}
export const SITES: Record<Site, SiteRule> = {
  quora: { label: "Quora", code: "QU", domains: ["quora.com"], minWords: 120, maxWords: 320 },
  reddit: { label: "Reddit", code: "RD", domains: ["reddit.com", "redd.it"], minWords: 60, maxWords: 220 },
  facebook: { label: "Facebook group", code: "FB", domains: ["facebook.com", "fb.com"], minWords: 30, maxWords: 110 },
};
export const SITE_KEYS = Object.keys(SITES) as Site[];

export const MAX_AGE_DAYS = 7; // found threads older than this are ignored
export const TOP_PER_CITY = 5; // new threads shown per city per day
export const AUTO_DRAFT_PER_CITY = 2; // of those, drafted every morning
export const EXPIRE_DAYS = 14; // unanswered threads drop off after this
/** Weekly targets per city (plan L7b): Quora + Reddit answers, and Facebook group replies. */
export const WEEK_TARGET = { answers: 5, groups: 3 };

const host = (u: URL) => u.hostname.toLowerCase().replace(/^(www|m|mobile|old|new|np)\./, "");
const onDomain = (h: string, domains: string[]) => domains.some((d) => h === d || h.endsWith(`.${d}`));

/** Search query: the term in the city, Quora and Reddit only (Google's past-week filter is set on the call). */
export function finderQuery(term: string, city: string): string {
  return `${term} ${city} (site:quora.com OR site:reddit.com)`;
}

/**
 * A result URL → its thread. Quora: the question page (answer / profile / space pages are dropped or cut
 * back to the question). Reddit: /r/<sub>/comments/<id> only. Facebook: group post links (pasted).
 */
export function threadOf(raw: string): { site: Site; url: string } | null {
  let u: URL;
  try {
    u = new URL(String(raw).trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const h = host(u);
  const parts = u.pathname.split("/").filter(Boolean);
  if (onDomain(h, SITES.quora.domains)) {
    if (h !== "quora.com") return null; // spaces (x.quora.com) and other languages
    if (!parts.length || ["profile", "topic", "q", "search", "spaces", "unanswered"].includes(parts[0].toLowerCase())) return null;
    return { site: "quora", url: `https://www.quora.com/${parts[0]}` };
  }
  if (onDomain(h, SITES.reddit.domains)) {
    const i = parts.findIndex((p) => p === "comments");
    if (parts[0] !== "r" || i !== 2 || !parts[3]) return null;
    return { site: "reddit", url: `https://www.reddit.com/r/${parts[1]}/comments/${parts[3]}/` };
  }
  if (onDomain(h, SITES.facebook.domains)) {
    if (parts[0] !== "groups" || parts.length < 2) return null;
    const keep = new URLSearchParams();
    for (const k of ["multi_permalinks", "story_fbid", "id"]) if (u.searchParams.get(k)) keep.set(k, u.searchParams.get(k)!);
    const q = keep.toString();
    return { site: "facebook", url: `https://www.facebook.com/${parts.join("/")}${q ? `?${q}` : ""}` };
  }
  return null;
}
export const urlHash = (url: string) => createHash("sha1").update(url).digest("hex");

const norm = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
const CARE_WORDS = [
  "caregiver", "care giver", "caretaker", "attendant", "nurse", "nursing", "home care", "elder", "elderly", "old age", "senior",
  "parents", "father", "mother", "bedridden", "dementia", "alzheimer", "parkinson", "stroke", "paralysis", "palliative",
  "post surgery", "physiotherapy", "ayah", "maid for old", "patient care",
];
const ASKING = /\?|\b(how|where|which|what|who|any|need|looking for|suggest|recommend|recommendation|help)\b/i;

/**
 * Relevance score, or null when the thread is too old (published known and > MAX_AGE_DAYS).
 * City named: +3. Each care word: +1 (max 4). Reads like a question / request: +2. Fresh: up to +2.
 */
export function scoreThread(t: { title: string; snippet?: string | null; published?: string | null }, cityWords: string[], today: string): number | null {
  let ageDays: number | null = null;
  if (t.published) {
    const ms = Date.parse(`${t.published.slice(0, 10)}T00:00:00Z`);
    if (Number.isFinite(ms)) ageDays = Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - ms) / 86_400_000));
    if (ageDays != null && ageDays > MAX_AGE_DAYS) return null;
  }
  const text = norm(`${t.title} ${t.snippet ?? ""}`);
  let s = 0;
  if (cityWords.some((w) => text.includes(` ${w.toLowerCase()} `))) s += 3;
  s += Math.min(4, CARE_WORDS.filter((w) => text.includes(` ${w} `)).length);
  if (ASKING.test(t.title)) s += 2;
  if (ageDays != null) s += Math.max(0, 2 - ageDays / 3.5);
  return Math.round(s * 100) / 100;
}

export interface Candidate {
  site: Site;
  url: string;
  hash: string;
  title: string;
  snippet: string | null;
  published: string | null;
  term: string;
  score: number;
}
/** Best `n` candidates not already known, one per URL, highest score first (ties: newer first). Score < 3 dropped. */
export function pickTop(cands: Candidate[], known: Set<string>, n = TOP_PER_CITY): Candidate[] {
  const best = new Map<string, Candidate>();
  for (const c of cands) {
    if (known.has(c.hash) || c.score < 3) continue;
    const had = best.get(c.hash);
    if (!had || c.score > had.score) best.set(c.hash, c);
  }
  return [...best.values()].sort((a, b) => b.score - a.score || String(b.published ?? "").localeCompare(String(a.published ?? ""))).slice(0, n);
}

export function waCode(site: Site, cityKey: string): { code: string; known: boolean } {
  const city = locationFor(cityKey).code;
  return { code: `[${SITES[site].code}-${city}]`, known: KNOWN_CITY_CODES.includes(city) };
}

export function answerLink(base: string | null, site: Site, cityKey: string, threadId: number | string): string | null {
  if (!base) return null;
  try {
    const u = new URL(base);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.searchParams.set("utm_source", site);
    u.searchParams.set("utm_medium", "community");
    u.searchParams.set("utm_campaign", cityKey);
    u.searchParams.set("utm_content", `cf${threadId}`);
    return u.toString();
  } catch {
    return null;
  }
}

const words = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);
const LINK_RE = /\bhttps?:\/\/\S+|\bwww\.\S+|\b[\w-]+\.(?:in|com|org)\/\S*/gi;

export function checkAnswer(site: Site, text: string, waCodeText: string): { blocks: string[]; notes: string[] } {
  const r = SITES[site];
  const blocks: string[] = [];
  const notes: string[] = [];
  const t = String(text ?? "").trim();
  if (!t) return { blocks: ["The answer is empty"], notes };
  for (const f of claimsCheck(t)) blocks.push(`"${f.sentence}": ${f.reason.toLowerCase()}`);
  const sup = superlativeHit(t);
  if (sup) blocks.push(`"${sup}": no superlative claims ('the best', 'No. 1', '100%')`);
  const links = t.match(LINK_RE) ?? [];
  if (links.length > 1) blocks.push(`At most one link per answer (${links.length} found)`);
  if (!/life\s?circle/i.test(t)) blocks.push("Say that you work at Life Circle (affiliation must be disclosed)");
  if (/#\w/.test(t)) notes.push("Hashtags look out of place in a community answer");
  const n = words(t);
  if (n > r.maxWords) notes.push(`Long for ${r.label}: ${n} words (aim for at most ${r.maxWords})`);
  if (n < r.minWords) notes.push(`Short for ${r.label}: ${n} words (aim for at least ${r.minWords})`);
  if (site === "facebook" && !t.includes(waCodeText)) notes.push(`Add the WhatsApp code ${waCodeText} so the lead is credited`);
  if (/\+?\d[\d\s-]{9,}\d/.test(t)) notes.push("Contains a phone number: groups and Reddit often remove these; use the WhatsApp code instead");
  return { blocks, notes };
}

export function postedUrlOk(site: Site, url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && onDomain(host(u), SITES[site].domains);
  } catch {
    return false;
  }
}

/** Answers (Quora + Reddit) and group replies posted this week vs target, per city. */
export function weekProgress(posted: Array<{ city_key: string; site: Site; n: number }>, cityKeys: string[]) {
  return cityKeys.map((key) => {
    const answers = posted.filter((p) => p.city_key === key && p.site !== "facebook").reduce((s, p) => s + p.n, 0);
    const groups = posted.filter((p) => p.city_key === key && p.site === "facebook").reduce((s, p) => s + p.n, 0);
    return { city_key: key, answers, groups, answers_ok: answers >= WEEK_TARGET.answers, groups_ok: groups >= WEEK_TARGET.groups };
  });
}

/** Which watch-list terms a city searches today: `perDay` terms, rotating by day. */
export function termsForDay(terms: string[], day: string, perDay: number): string[] {
  if (!terms.length) return [];
  const n = Math.min(perDay, terms.length);
  const start = (Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000) * n) % terms.length;
  return Array.from({ length: n }, (_, i) => terms[(start + i) % terms.length]);
}
