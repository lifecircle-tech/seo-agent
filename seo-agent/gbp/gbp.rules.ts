/**
 * Google Business Profile engine (organic lead engine L5, decisions 29-Dec-2026): the pure rules.
 * No database, no network: every decision the jobs and the approve flow make is here, with a test
 * beside it (gbp.rules.test.ts).
 *
 *  - review asks: who is asked (gating kept, user's decision; see askDecision), when, reminders
 *  - health watch: stuffed names and the proposed clean name, other profile flags
 *  - posts: the topic calendar and the health-claims lint
 *  - replies: the privacy lint (never confirm someone is a client or name a condition, G-R3)
 *  - insights: Performance API series → one row per day with each action kept separate
 */

export const DAY_MS = 86_400_000;

/** IST wall-clock "YYYY-MM-DD HH:MM:SS" — what every DATETIME in lifecirclefamily holds. */
export function istNow(ms = Date.now()): string {
  return new Date(ms + 330 * 60_000).toISOString().slice(0, 19).replace("T", " ");
}
export function istDay(ms = Date.now()): string {
  return istNow(ms).slice(0, 10);
}
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}
/** An IST wall-clock string → epoch ms (for differences only). */
export function istMs(s: string): number {
  const v = String(s).trim();
  return Date.parse(v.length === 10 ? `${v}T00:00:00Z` : `${v.slice(0, 19).replace(" ", "T")}Z`);
}
/** Google's RFC 3339 time (UTC) → IST wall-clock string. */
export function googleTimeToIst(t: string | null | undefined): string | null {
  const ms = Date.parse(String(t || ""));
  return Number.isFinite(ms) ? istNow(ms) : null;
}

// ── Review asks ──────────────────────────────────────────────────────

export const ASK = {
  day15: 15, // day of service a placement gets its ask
  closureFromDays: 2, // closure ask window after term_date: 2..10 days
  closureToDays: 10,
  exitWaitDays: 7, // with no exit feedback yet, wait this long before using the older rating
  reminderAfterDays: 3,
  maxAsksPer90Days: 2,
  sendFromHour: 10, // quiet hours: send only 10:00-19:00 IST
  sendToHour: 19,
};

export type AskSkip =
  | "no_profile"
  | "no_contact"
  | "opted_out"
  | "recent_ask"
  | "open_action"
  | "low_rating";

export interface AskFacts {
  hasProfile: boolean;
  phone: string | null;
  email: string | null;
  optedOut: boolean;
  asksLast90Days: number;
  openAction: boolean;
  /** The rating that decides: latest welcome/app rating, or the exit rating for a closure. */
  score5: number | null;
  wouldRecommend: number | null;
}

/**
 * Review gating is KEPT (user's decision, 29-Dec-2026), so the new asks follow the existing flows:
 * asked only when the deciding rating is 4-5 (or, with no score, they would recommend us) and no
 * feedback action is open. A client with no rating at all is asked. Google's policy forbids asking
 * only happy customers; the risk is recorded in the plan (L5-2).
 */
export function askDecision(f: AskFacts): { send: true } | { send: false; reason: AskSkip } {
  if (!f.hasProfile) return { send: false, reason: "no_profile" };
  if (!f.phone && !f.email) return { send: false, reason: "no_contact" };
  if (f.optedOut && !f.email) return { send: false, reason: "opted_out" };
  if (f.asksLast90Days >= ASK.maxAsksPer90Days) return { send: false, reason: "recent_ask" };
  if (f.openAction) return { send: false, reason: "open_action" };
  if (f.score5 !== null && f.score5 !== undefined) {
    if (Number(f.score5) < 4) return { send: false, reason: "low_rating" };
  } else if (f.wouldRecommend !== null && f.wouldRecommend !== undefined && Number(f.wouldRecommend) !== 1) {
    return { send: false, reason: "low_rating" };
  }
  return { send: true };
}

/** Whether the 3-day reminder is due for a sent ask. */
export function reminderDue(
  ask: { status: string; sent_on: string | null; clicked_on: string | null; reminder_on: string | null },
  now: string,
): boolean {
  if (ask.status !== "sent" || !ask.sent_on || ask.clicked_on || ask.reminder_on) return false;
  return istMs(now) - istMs(ask.sent_on) >= ASK.reminderAfterDays * DAY_MS;
}

export function inSendHours(now: string): boolean {
  const h = Number(now.slice(11, 13));
  return h >= ASK.sendFromHour && h < ASK.sendToHour;
}

/** The review box for a profile: the hand-set link, else Google's write-review URL for its place id. */
export function reviewUrl(loc: { review_url?: string | null; place_id?: string | null }): string | null {
  const own = String(loc.review_url || "").trim();
  if (/^https:\/\//i.test(own)) return own;
  const pid = String(loc.place_id || "").trim();
  return pid ? `https://search.google.com/local/writereview?placeid=${encodeURIComponent(pid)}` : null;
}

/** A client's first name for a message: first word, letters only, at most 30 chars; else "there". */
export function firstName(name: string | null | undefined): string {
  const w = String(name || "").trim().split(/\s+/)[0] || "";
  const clean = w.replace(/[^\p{L}'-]/gu, "").slice(0, 30);
  return clean ? clean[0].toUpperCase() + clean.slice(1).toLowerCase() : "there";
}

/** 10-digit Indian mobile → "91XXXXXXXXXX"; anything else → null. */
export function waNumber(phone: string | null | undefined): string | null {
  const d = String(phone || "").replace(/\D/g, "");
  const ten = d.length === 12 && d.startsWith("91") ? d.slice(2) : d.length === 11 && d.startsWith("0") ? d.slice(1) : d;
  return /^[6-9]\d{9}$/.test(ten) ? `91${ten}` : null;
}

export function validEmail(e: string | null | undefined): string | null {
  const s = String(e || "").trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

// ── Health watch ─────────────────────────────────────────────────────

const BRAND = /^life\s*circle\b/i;
const SERVICE_WORDS = /\b(home\s*care|nursing|nurses?|caregivers?|attendants?|elder(ly)?\s*care|homecare|in\s+[a-z]+)\b/i;

/**
 * A name Google may treat as keyword stuffing: separators ("|"), a city in the name, a name that
 * doesn't start with the brand, or service words after a separator. Google's guideline: the name
 * must be the real-world business name.
 */
export function isStuffedName(title: string, cityWords: string[] = []): boolean {
  const t = String(title || "").trim();
  if (!t) return false;
  if (/[|]/.test(t)) return true;
  if (!BRAND.test(t)) return true;
  const lower = t.toLowerCase();
  if (cityWords.some((c) => c && new RegExp(`\\b${c.toLowerCase()}\\b`).test(lower))) return true;
  return t.length > 50 && SERVICE_WORDS.test(t);
}

/** The proposed clean name: the brand part before any separator, tidied; else the company name. */
export function cleanName(title: string, cityWords: string[] = []): string {
  const first = String(title || "").split(/[|,]/)[0].trim();
  let name = BRAND.test(first) ? first : "Life Circle Health Services";
  for (const c of cityWords) if (c) name = name.replace(new RegExp(`\\s*\\b(in\\s+)?${c}\\b`, "ig"), "");
  name = name.replace(/\s{2,}/g, " ").trim();
  // Title Case each word ("Health services" → "Health Services"), keep "Life Circle" as is.
  name = name.replace(/\b([a-z])([a-z]*)\b/g, (_m, a: string, b: string) => a.toUpperCase() + b);
  return name.length >= 11 ? name : "Life Circle Health Services";
}

export interface HealthFlag {
  code: "stuffed_name" | "google_updates" | "pending_edits" | "not_verified" | "phone_differs" | "no_phone" | "no_website";
  message: string;
}

export function healthFlags(
  loc: {
    title: string;
    phone: string | null;
    website: string | null;
    has_google_updated?: boolean;
    has_pending_edits?: boolean;
    has_voice_of_merchant?: boolean | null;
  },
  ctx: { siteCallNumber: string | null; cityWords: string[] },
): HealthFlag[] {
  const out: HealthFlag[] = [];
  if (isStuffedName(loc.title, ctx.cityWords)) {
    out.push({ code: "stuffed_name", message: `Name looks keyword-stuffed; suggested: "${cleanName(loc.title, ctx.cityWords)}"` });
  }
  if (loc.has_google_updated) out.push({ code: "google_updates", message: "Google or a user suggested edits to this profile; review them in Google" });
  if (loc.has_pending_edits) out.push({ code: "pending_edits", message: "Edits are pending Google's review" });
  if (loc.has_voice_of_merchant === false) out.push({ code: "not_verified", message: "Profile is not verified or is suspended: we can't control what it shows" });
  const tail = (p: string | null) => String(p || "").replace(/\D/g, "").slice(-10);
  if (!loc.phone) out.push({ code: "no_phone", message: "No phone number on the profile" });
  else if (ctx.siteCallNumber && tail(loc.phone) !== tail(ctx.siteCallNumber)) {
    out.push({ code: "phone_differs", message: "Profile phone differs from the website's call number" });
  }
  if (!loc.website) out.push({ code: "no_website", message: "No website link on the profile" });
  return out;
}

// ── Posts ────────────────────────────────────────────────────────────

export const TOPICS = [
  { key: "care_tip", brief: "a practical home care tip for families looking after an elderly parent" },
  { key: "now_serving", brief: "that we serve families across the city's neighbourhoods with trained caregivers and nurses at home" },
  { key: "training", brief: "how our caregivers are trained (CareVidya training and on-the-job supervision)" },
  { key: "families_ask", brief: "one question families often ask before starting home care, answered simply" },
  { key: "city_guide", brief: "an invitation to read our home care guide for the city, with the link" },
] as const;

/** Awareness days a post can be planned around (month-day). */
export const AWARENESS_DAYS: Array<{ md: string; name: string }> = [
  { md: "04-07", name: "World Health Day" },
  { md: "04-11", name: "World Parkinson's Day" },
  { md: "06-15", name: "World Elder Abuse Awareness Day" },
  { md: "09-21", name: "World Alzheimer's Day" },
  { md: "10-01", name: "International Day of Older Persons" },
  { md: "10-29", name: "World Stroke Day" },
  { md: "11-14", name: "World Diabetes Day" },
];

/** The two topics for a profile this week: rotate by week and profile; an awareness day in the next 14 days takes slot 2. */
export function weekTopics(weekStart: string, slot: number): Array<{ key: string; brief: string }> {
  const weekNo = Math.floor(istMs(weekStart) / (7 * DAY_MS));
  const a = TOPICS[(weekNo + slot) % TOPICS.length];
  const b = TOPICS[(weekNo + slot + 2) % TOPICS.length];
  const soon = AWARENESS_DAYS.find((d) => {
    for (let i = 0; i < 14; i++) if (addDays(weekStart, i).slice(5) === d.md) return true;
    return false;
  });
  return soon
    ? [a, { key: "awareness_day", brief: `${soon.name}: a short, caring note on what it means for families at home (no medical claims)` }]
    : [a, b];
}

const CLAIMS: Array<[RegExp, string]> = [
  [/\b\d+(\.\d+)?\s?(mg|mcg|ml|iu|units?)\b/i, "a dose"],
  [/\bcur(e|es|ed|ing)\b/i, "a cure claim"],
  [/\bdiagnos/i, "a diagnosis"],
  [/\bguarantee/i, "a guarantee"],
  [/\b100\s?%/i, "an absolute claim"],
  [/\b(best|no\.?\s?1|number one)\b/i, "a superlative"],
  [/\bsalar(y|ies)\b/i, "'salary' (caregivers are paid for work done)"],
];

/** The health-claims check (R5): what a post or reply must not say. Empty = clean. */
export function claimsLint(text: string): string[] {
  return CLAIMS.filter(([re]) => re.test(String(text || ""))).map(([, what]) => `Contains ${what}`);
}

// ── Replies ──────────────────────────────────────────────────────────

const CONDITIONS =
  /\b(dementia|alzheimer'?s?|parkinson'?s?|stroke|cancer|diabet(es|ic)|bed-?ridden|paralys(is|ed)|surgery|fracture|kidney|dialysis|heart|tumou?r|depression|palliative|icu|bedsore)\b/i;
const CLIENT_CONFIRM = /\b(your (father|mother|dad|mom|mum|parent|husband|wife|patient|booking|caregiver)|our client)\b/i;

/** G-R3: a public reply never confirms someone is a client or names a condition. Empty = clean. */
export function replyPrivacyLint(text: string): string[] {
  const out: string[] = [];
  if (CONDITIONS.test(text)) out.push("Names a health condition");
  if (CLIENT_CONFIRM.test(text)) out.push("Confirms the reviewer is a client");
  if (/\+?\d[\d\s-]{9,}\d/.test(text)) out.push("Contains a phone number");
  return out;
}

export const STAR_TO_INT: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

/** A 1-2 star review: CM alert, and the reply waits for the CM's note. */
export const isLowRating = (rating: number) => rating >= 1 && rating <= 2;

// ── Insights ─────────────────────────────────────────────────────────

export const DAILY_METRICS = {
  BUSINESS_IMPRESSIONS_DESKTOP_SEARCH: "impressions_search",
  BUSINESS_IMPRESSIONS_MOBILE_SEARCH: "impressions_search",
  BUSINESS_IMPRESSIONS_DESKTOP_MAPS: "impressions_maps",
  BUSINESS_IMPRESSIONS_MOBILE_MAPS: "impressions_maps",
  CALL_CLICKS: "calls",
  WEBSITE_CLICKS: "website_clicks",
  BUSINESS_DIRECTION_REQUESTS: "directions",
  BUSINESS_CONVERSATIONS: "conversations",
} as const;

export type DailyRow = {
  day: string;
  impressions_search: number;
  impressions_maps: number;
  calls: number;
  website_clicks: number;
  directions: number;
  conversations: number;
};

/** Performance API fetchMultiDailyMetricsTimeSeries → one row per day, each action separate. */
export function splitDaily(resp: any): DailyRow[] {
  const byDay = new Map<string, DailyRow>();
  for (const multi of resp?.multiDailyMetricTimeSeries ?? []) {
    for (const s of multi?.dailyMetricTimeSeries ?? []) {
      const col = (DAILY_METRICS as Record<string, keyof DailyRow>)[s?.dailyMetric];
      if (!col) continue;
      for (const v of s?.timeSeries?.datedValues ?? []) {
        const d = v?.date;
        if (!d?.year || !d?.month || !d?.day) continue;
        const day = `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
        const row =
          byDay.get(day) ??
          { day, impressions_search: 0, impressions_maps: 0, calls: 0, website_clicks: 0, directions: 0, conversations: 0 };
        (row[col] as number) += Number(v.value) || 0;
        byDay.set(day, row);
      }
    }
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}
