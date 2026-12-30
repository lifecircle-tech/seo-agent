/**
 * Social queue (L7a) — pure rules (social.rules.test.ts). Posting is always by hand (S1, S2).
 *
 *   CHANNELS        per channel: WhatsApp code, length and hashtag norms, URL domains for "mark posted"
 *   WEEKLY_PLAN     the Monday batch per city: FB Mon/Wed/Fri, IG Tue/Thu/Sat, WA Channel Mon
 *   postLink        site link with utm_source=<channel>, utm_campaign=<city>, utm_content=sp<id>
 *   checkPost       blocks (health claims, 'salary', hard platform limits) and notes (soft norms)
 *   postedUrlOk     the pasted URL is on the channel's own site
 *   dueState        due today / overdue / upcoming
 */
import { claimsCheck } from "../lead-gap/lead-gap.rules.js";
import { locationFor } from "../trends/trends.rules.js";

export type Channel = "facebook" | "instagram" | "x" | "youtube" | "linkedin" | "wa_channel";
export interface ChannelRule {
  label: string;
  code: string; // WhatsApp channel code, server pca/lib/attribution.js CHANNEL_CODES
  minWords?: number;
  maxWords?: number;
  maxChars?: number;
  maxHashtags: number;
  titleMax?: number;
  domains: string[]; // posted URL must be on one of these; [] = no URL (tick instead)
}
export const CHANNELS: Record<Channel, ChannelRule> = {
  facebook: { label: "Facebook", code: "FB", minWords: 40, maxWords: 100, maxHashtags: 2, domains: ["facebook.com", "fb.com", "fb.watch"] },
  instagram: { label: "Instagram", code: "IG", maxWords: 150, maxHashtags: 5, domains: ["instagram.com"] },
  x: { label: "X (Twitter)", code: "X", maxChars: 270, maxHashtags: 1, domains: ["x.com", "twitter.com"] },
  youtube: { label: "YouTube", code: "YT", maxWords: 200, maxHashtags: 3, titleMax: 70, domains: ["youtube.com", "youtu.be"] },
  linkedin: { label: "LinkedIn", code: "LI", minWords: 80, maxWords: 150, maxHashtags: 3, domains: ["linkedin.com"] },
  wa_channel: { label: "WhatsApp Channel", code: "WC", minWords: 40, maxWords: 80, maxHashtags: 0, domains: [] },
};
export const CHANNEL_KEYS = Object.keys(CHANNELS) as Channel[];

/** Monday batch per city: [channel, slot, day offset from Monday]. */
export const WEEKLY_PLAN: Array<[Channel, number, number]> = [
  ["facebook", 1, 0],
  ["facebook", 2, 2],
  ["facebook", 3, 4],
  ["instagram", 1, 1],
  ["instagram", 2, 3],
  ["instagram", 3, 5],
  ["wa_channel", 1, 0],
];

/** City codes the WhatsApp intake knows (server attribution.js CITY_CODES). */
export const KNOWN_CITY_CODES = ["HYD", "SEC", "BLR", "DEL", "NCR", "GGN", "NOI", "MUM", "PUN", "CHE", "VIZ", "MYS", "VJA", "CHD"];
export function waCode(channel: Channel, cityKey: string): { code: string; known: boolean } {
  const city = locationFor(cityKey).code;
  return { code: `[${CHANNELS[channel].code}-${city}]`, known: KNOWN_CITY_CODES.includes(city) };
}

export function postLink(base: string | null, channel: Channel, cityKey: string, postId: number | string): string | null {
  if (!base) return null;
  try {
    const u = new URL(base);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.searchParams.set("utm_source", channel);
    u.searchParams.set("utm_medium", "social");
    u.searchParams.set("utm_campaign", cityKey);
    u.searchParams.set("utm_content", `sp${postId}`);
    return u.toString();
  } catch {
    return null;
  }
}
/** utm_content value → post id (sp123 → 123). */
export const postIdOf = (utmContent: unknown): number | null => {
  const m = /^sp(\d+)$/.exec(String(utmContent ?? ""));
  return m ? Number(m[1]) : null;
};

export interface Body {
  text: string;
  title?: string;
  hashtags: string[];
}
const words = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);

/** Cleans a body: text trimmed, hashtags as #word (no spaces), title only for YouTube. */
export function cleanBody(channel: Channel, raw: any): Body {
  const text = String(raw?.text ?? "").replace(/\r/g, "").trim().slice(0, 3000);
  const tags = (Array.isArray(raw?.hashtags) ? raw.hashtags : String(raw?.hashtags ?? "").split(/[\s,]+/))
    .map((h: unknown) => String(h ?? "").trim().replace(/^#*/, ""))
    .filter((h: string) => /^[\p{L}\p{N}_]{2,40}$/u.test(h))
    .map((h: string) => `#${h}`);
  const out: Body = { text, hashtags: [...new Set<string>(tags)].slice(0, 10) };
  if (CHANNELS[channel].titleMax) out.title = String(raw?.title ?? "").trim().slice(0, 120);
  return out;
}

/** The full text as it will be posted (text + hashtags line). */
export function fullText(b: Body): string {
  return [b.text, b.hashtags.join(" ")].filter(Boolean).join("\n\n");
}

/** First superlative claim in the text ('the best', 'No. 1', '100%'), or null. */
export function superlativeHit(text: string): string | null {
  const m = /\b(the best|no\.?\s?1|number one|100\s?%)/i.exec(text);
  return m ? m[1] : null;
}

export function checkPost(channel: Channel, b: Body, waCodeText: string): { blocks: string[]; notes: string[] } {
  const r = CHANNELS[channel];
  const blocks: string[] = [];
  const notes: string[] = [];
  if (!b.text) blocks.push("The post has no text");
  for (const f of claimsCheck(b.title ?? "", b.text, b.hashtags.join(" "))) blocks.push(`"${f.sentence}": ${f.reason.toLowerCase()}`);
  const sup = superlativeHit(`${b.title ?? ""} ${b.text}`);
  if (sup) blocks.push(`"${sup}": no superlative claims ('the best', 'No. 1', '100%')`);
  if (/#\w/.test(b.text)) notes.push("Hashtags inside the text: move them to the hashtag list");
  if (b.hashtags.length > r.maxHashtags) blocks.push(`${r.label} allows at most ${r.maxHashtags} hashtag${r.maxHashtags === 1 ? "" : "s"} (${b.hashtags.length} given)`);
  const full = fullText(b);
  if (r.maxChars && full.length > r.maxChars) blocks.push(`${r.label} posts must stay under ${r.maxChars} characters (${full.length} now)`);
  const n = words(b.text);
  if (r.maxWords && n > r.maxWords) notes.push(`Long for ${r.label}: ${n} words (aim for at most ${r.maxWords})`);
  if (r.minWords && n < r.minWords) notes.push(`Short for ${r.label}: ${n} words (aim for at least ${r.minWords})`);
  if (r.titleMax) {
    if (!b.title) blocks.push("YouTube needs a title");
    else if (b.title.length > r.titleMax) blocks.push(`YouTube titles must be at most ${r.titleMax} characters (${b.title.length} now)`);
  }
  if (!b.text.includes(waCodeText)) notes.push(`Add the WhatsApp code ${waCodeText} so leads are credited to ${r.label}`);
  if (/\+?\d[\d\s-]{9,}\d/.test(b.text)) notes.push("Contains a phone number: use the WhatsApp code and link instead");
  return { blocks, notes };
}

export function postedUrlOk(channel: Channel, url: string): boolean {
  const r = CHANNELS[channel];
  if (!r.domains.length) return true;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase().replace(/^www\.|^m\.|^mobile\./, "");
    return r.domains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export function dueState(postOn: string, today: string, status: string): "posted" | "skipped" | "overdue" | "due" | "upcoming" {
  if (status === "posted") return "posted";
  if (status === "skipped") return "skipped";
  if (postOn < today) return "overdue";
  if (postOn === today) return "due";
  return "upcoming";
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
