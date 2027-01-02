// Support triage: code rules the model cannot override.
// Pure functions only (no DB, no network) so they are unit-tested in
// triage.rules.test.ts. Policy agreed 2026-12-10:
//   - thanks / ok / 👍 → close quietly, no reply
//   - health & safety, complaints / cancellation, money disputes → always a person
//   - client groups: short non-sensitive replies only, never money or medical
//   - generic acknowledgement for hand-offs, at most once per 4h per topic in a conversation ("other": every time)
//   - a client's 1:1 hand-off on cancel / complaint / money dispute also raises their support ticket (2026-12-15)

export const TRIAGE_CHANNELS = ["wa_business", "app_chat", "wa_group", "madhavi_cg"] as const;
export type TriageChannel = (typeof TRIAGE_CHANNELS)[number];

export const TRIAGE_TOPICS = [
  // human-only by policy
  "health_safety",
  "complaint",
  "service_cancel",
  "money_dispute",
  // client routine
  "caregiver_today",
  "replacement_status",
  "cg_leave",
  "invoice_balance",
  "payment_status",
  "receipt_request",
  "booking_status",
  "cm_contact",
  "plan_details",
  "new_enquiry",
  "new_booking",
  // client app chat actions: answered with a card that opens the app's own screen (actions.rules.ts)
  "extra_service",
  "attendance",
  "care_plan",
  "extend_booking",
  "rate_caregiver",
  "raise_request",
  "refund_status",
  // caregiver routine
  "salary_payment",
  "payment_breakup",
  "advance_request",
  "leave_request",
  "duty_booking",
  "documents_info",
  "training_status",
  "profile_status",
  "my_attendance",
  "reward_status",
  "bank_account",
  "tds_status",
  "increment_review",
  // rest
  "app_support",
  "other",
] as const;
export type TriageTopic = (typeof TRIAGE_TOPICS)[number];

export type Severity = "low" | "medium" | "high" | "critical";
export type Route = "AUTO_ANSWER" | "HUMAN" | "CLOSE";
export type SenderType = "client" | "patient" | "caregiver" | "staff" | "unknown" | "ambiguous";

/** Never auto-answered, whatever the topic config or the model says. */
export const HUMAN_ONLY_TOPICS: ReadonlySet<TriageTopic> = new Set([
  "health_safety",
  "complaint",
  "service_cancel",
  "money_dispute",
]);

/** The only topics Madhavi may answer inside a client WhatsApp group. */
export const GROUP_SAFE_TOPICS: ReadonlySet<TriageTopic> = new Set([
  "caregiver_today",
  "replacement_status",
  "cg_leave",
  "cm_contact",
]);

/** Topics that need a known client (data lookups on their booking / money). */
const CLIENT_TOPICS: ReadonlySet<TriageTopic> = new Set([
  "caregiver_today",
  "replacement_status",
  "cg_leave",
  "invoice_balance",
  "payment_status",
  "receipt_request",
  "booking_status",
  "cm_contact",
  "plan_details",
  "new_booking",
  "extra_service",
  "attendance",
  "care_plan",
  "extend_booking",
  "rate_caregiver",
  "raise_request",
  "refund_status",
]);

/** Topics that need a known caregiver. */
export const CAREGIVER_TOPICS: ReadonlySet<TriageTopic> = new Set([
  "salary_payment",
  "payment_breakup",
  "advance_request",
  "leave_request",
  "duty_booking",
  "documents_info",
  "training_status",
  "profile_status",
  "my_attendance",
  "reward_status",
  "bank_account",
  "tds_status",
  "increment_review",
]);

/**
 * Client topics a caregiver may also ask, answered from the caregiver's own records (hp-backend):
 * "who is my Care Manager?" gives a caregiver the CM of the duty they are on (2026-12-16).
 */
const CAREGIVER_TOO: ReadonlySet<TriageTopic> = new Set(["cm_contact"]);

/** Whose records answer this topic for this sender: hp-backend (caregiver) or the server (client). */
export function lookupAudience(topic: string, senderType: SenderType): "caregiver" | "client" {
  if (CAREGIVER_TOPICS.has(topic as TriageTopic)) return "caregiver";
  if (CAREGIVER_TOO.has(topic as TriageTopic) && senderType === "caregiver") return "caregiver";
  return "client";
}

/**
 * What the answer is written from. Plain records when that is all there is; with a team notice, or when a person
 * will also look at it, an object that says so (ANSWER_SYSTEM explains both keys).
 */
export function answerFacts(records: unknown, notice: string | null, needsPerson: string | null): unknown {
  if (!notice && !needsPerson) return records;
  return { records, ...(notice ? { team_notice: notice } : {}), ...(needsPerson ? { our_team_will_also_look: true } : {}) };
}

export const MIN_AUTO_CONFIDENCE = 0.7;
export const ACK_COOLDOWN_MS = 4 * 60 * 60 * 1000;

// ─── 1. closing messages ────────────────────────────────────────────────────

// Whole-message match only: "thanks, but when is the salary coming?" is NOT closing.
const CLOSING_WORDS = [
  "ok", "okay", "okk", "okkk", "k", "kk", "okie", "oki", "okey", "fine", "alright", "all right",
  "thanks", "thank", "thank you", "thankyou", "thank u", "thanku", "thx", "thnx", "thnks", "tq", "ty", "tnx",
  "thanks a lot", "thank you so much", "thanks so much", "many thanks", "thank you very much",
  "noted", "got it", "sure", "done", "received", "great", "good", "nice", "perfect", "cool", "welcome",
  "ok thanks", "ok thank you", "okay thanks", "okay thank you", "ok thanku", "ok noted", "ok sir",
  "ok madam", "ok mam", "ok maam", "ok ji", "thank you sir", "thank you madam", "thank you mam",
  "thanks sir", "thanks madam", "thanks mam", "ji", "haan", "ha", "han", "hmm", "hm", "accha",
  "acha", "achha", "theek hai", "thik hai", "theek h", "thik h", "dhanyavad", "dhanyawad",
  "shukriya", "bahut dhanyavad", "sari", "sare", "alage", "dhanyavadalu", "thanks ji", "ok ji thanks",
  "no problem", "no prob", "np", "no issue", "no issues", "ok no problem", "okay no problem", "its ok", "it's ok",
  "it is ok", "thats ok", "that's ok", "thats fine", "that's fine", "koi baat nahi", "koi nahi",
  "ధన్యవాదాలు", "సరే", "ఓకే", "धन्यवाद", "ठीक है", "शुक्रिया", "ओके", "जी",
];
const CLOSING_SET = new Set(CLOSING_WORDS);
// Allowed around a closing word ("noted sir", "thank you so much didi"), never on their own.
const POLITE_FILLER = new Set([
  "sir", "madam", "mam", "maam", "ma'am", "mem", "medam", "madem", "ji", "bhai", "bhaiya", "didi", "sister", "anna", "akka", "garu",
  "you", "u", "so", "very", "much", "a", "lot", "all", "team", "dear", "sar", "sirji",
]);

// Emoji-only messages that only acknowledge. A 😢 or 😡 is not closing.
const CLOSING_EMOJI = /^(?:\p{Emoji_Modifier}|‍|️|👍|🙏|👌|✅|😊|🙂|😀|😃|😄|❤️|❤|♥️|💐|🌹|🤝|👏|☺️|☺)+$/u;

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s ]+/g, " ")
    .replace(/[.!,;:~\-_*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripEmoji(text: string): string {
  return text.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}‍️]/gu, "").trim();
}

/**
 * A tap on a template button ("Continue chat") or an interactive reply answers one of OUR automated
 * messages, and that message's own flow replies (the PCA recap, report Yes/No). Triage leaves it alone:
 * no reply, no hand-off, and the conversation stays open in the inbox for whoever sent the template.
 */
export function isTemplateButtonTap(mediaType?: string | null): boolean {
  return mediaType === "button" || mediaType === "interactive";
}

/**
 * True for messages that only say thanks / ok / 👍 and need no reply.
 * A reaction is closing. A media message (photo, voice note, document) is not.
 */
export function isClosingMessage(text: string | null | undefined, mediaType?: string | null): boolean {
  if (mediaType === "reaction") return true;
  if (mediaType && mediaType !== "text") return false;
  const raw = (text || "").trim();
  if (!raw) return false;
  if (raw.length > 60) return false;
  if (raw.includes("?")) return false;
  if (CLOSING_EMOJI.test(raw.replace(/\s+/g, ""))) return true;
  const words = normalise(stripEmoji(raw));
  if (!words) return false;
  if (CLOSING_SET.has(words)) return true;
  // "ok 👍 thanks" / "ok thanks sir 🙏" → try every split at a space
  const parts = words.split(" ");
  // a phrase with polite words around it: "no problem sir", "thats fine mam"
  const core = parts.filter((p) => !POLITE_FILLER.has(p)).join(" ");
  if (parts.length <= 6 && core && CLOSING_SET.has(core)) return true;
  if (
    parts.length <= 6 &&
    parts.some((p) => CLOSING_SET.has(p)) &&
    parts.every((p) => CLOSING_SET.has(p) || POLITE_FILLER.has(p))
  )
    return true;
  return false;
}

// ─── 2. routing ─────────────────────────────────────────────────────────────

export interface TopicConfig {
  topic: string;
  mode: "auto" | "human" | "off";
  sla_minutes: number;
  allowed_in_group: boolean;
  locked_human: boolean;
  /** Ops' one-line notice for this topic ("November payments will be credited by 18 Dec"). */
  notice?: string | null;
  /** The notice stops being used at this time; null = until ops clear it. */
  notice_until?: Date | null;
}

/**
 * The topic's notice while it is live, else null. Ops write it in the topic config table, so it is
 * trusted text: Madhavi may quote it word for word, dates included (the digit guard is for model text).
 */
export function activeNotice(cfg: Pick<TopicConfig, "notice" | "notice_until"> | null | undefined, now: Date): string | null {
  const text = String(cfg?.notice ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const until = cfg?.notice_until ? new Date(cfg.notice_until) : null;
  if (until && Number.isFinite(until.getTime()) && until.getTime() <= now.getTime()) return null;
  return text.slice(0, 500);
}

/** Every live notice, for the classifier: [{ topic, text }]. */
export function activeNotices(config: Map<string, TopicConfig>, now: Date): { topic: string; text: string }[] {
  const out: { topic: string; text: string }[] = [];
  for (const [topic, cfg] of config) {
    const text = activeNotice(cfg, now);
    if (text) out.push({ topic, text });
  }
  return out;
}

export interface Classification {
  topic: TriageTopic;
  severity: Severity;
  route: Route; // what the model suggested
  confidence: number;
  language?: string;
  /** Asks for information this sender may not see (others' details, company figures, our systems). */
  restricted?: boolean;
  /** Madhavi's own words if a person takes over, or the polite refusal when restricted. */
  handoff_reply?: string;
  /** What the person clearly asks us to DO about the service: decides the support ticket type. */
  service_request?: ServiceRequest;
  /** What a caregiver's advance or leave request says, so the ticket carries it. null = not said. */
  details?: { amount: number | null; from_date: string | null; to_date: string | null };
}

export const SERVICE_REQUESTS = ["cancel", "hold", "replacement", "none"] as const;
export type ServiceRequest = (typeof SERVICE_REQUESTS)[number];

export interface RouteInput {
  channel: TriageChannel;
  senderType: SenderType;
  classification: Classification;
  topicConfig?: TopicConfig | null;
}

export interface RouteDecision {
  route: Route;
  reason: string;
  /** Send the person a generic acknowledgement (subject to the 4h cooldown). */
  ack: boolean;
  /** Emergency: alert CM + urgent Slack channel. */
  urgent: boolean;
  /** Topic switched off: nothing is sent, staff only. */
  silent: boolean;
}

/**
 * Final route. The model's suggestion is only followed when every code rule allows it.
 * Order matters: the safety rules come first.
 */
export function decideRoute(input: RouteInput): RouteDecision {
  const { channel, senderType, classification: c, topicConfig } = input;
  const human = (reason: string, extra: Partial<RouteDecision> = {}): RouteDecision => ({
    route: "HUMAN",
    reason,
    ack: true,
    urgent: false,
    silent: false,
    ...extra,
  });

  const urgent = c.topic === "health_safety" || c.severity === "critical";
  if (urgent) return human("emergency: health/safety or critical severity", { urgent: true });

  if (HUMAN_ONLY_TOPICS.has(c.topic) || topicConfig?.locked_human)
    return human(`human-only topic: ${c.topic}`);

  if (c.severity === "high") return human("high severity");

  if (topicConfig?.mode === "off")
    return { route: "HUMAN", reason: `topic ${c.topic} switched off`, ack: false, urgent: false, silent: true };

  // The model may suggest CLOSE for a pure "thank you" the regex missed.
  if (c.route === "CLOSE" && c.confidence >= MIN_AUTO_CONFIDENCE && c.severity === "low")
    return { route: "CLOSE", reason: "model: closing message", ack: false, urgent: false, silent: false };

  if (topicConfig?.mode === "human") return human(`topic ${c.topic} set to human`);
  if (!topicConfig && c.topic !== "new_enquiry") return human(`no config for topic ${c.topic}`);

  if (c.route !== "AUTO_ANSWER") return human("model asked for a person");
  if (!(c.confidence >= MIN_AUTO_CONFIDENCE)) return human(`low confidence ${c.confidence}`);

  if (senderType === "staff") return human("sender is staff");
  if (senderType === "ambiguous") return human("number matches more than one person");

  if (channel === "wa_group") {
    if (!GROUP_SAFE_TOPICS.has(c.topic) || topicConfig?.allowed_in_group === false)
      return human(`topic ${c.topic} not answered in groups`);
  }

  const caregiverAsksToo = CAREGIVER_TOO.has(c.topic) && senderType === "caregiver";
  if (CLIENT_TOPICS.has(c.topic) && !["client", "patient"].includes(senderType) && !caregiverAsksToo)
    return human(`client topic but sender is ${senderType}`);
  if (CAREGIVER_TOPICS.has(c.topic) && senderType !== "caregiver")
    return human(`caregiver topic but sender is ${senderType}`);

  return { route: "AUTO_ANSWER", reason: "routine", ack: false, urgent: false, silent: false };
}

// ─── 3. acknowledgement ─────────────────────────────────────────────────────

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export const OFFICE_START_HOUR = 9;
export const OFFICE_END_HOUR = 21;

/** Office hours: Mon–Sat 09:00–21:00 IST. */
export function isAfterHours(now: Date): boolean {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const day = ist.getUTCDay(); // 0 = Sunday
  const hour = ist.getUTCHours();
  return day === 0 || hour < OFFICE_START_HOUR || hour >= OFFICE_END_HOUR;
}

/**
 * Does the 4h "already acknowledged" rule apply to this topic? Not for "other" (or no topic): it is the
 * catch-all, so two "other" messages are usually two different questions, and each hand-off gets its
 * own acknowledgement (user decision 2026-12-15). Named topics keep the rule: a second message on the
 * same topic within 4h is usually the same issue.
 */
export function ackCooldownApplies(topic: string | null | undefined): boolean {
  return !!topic && topic !== "other";
}

/**
 * The classifier's handoff_reply, if it is safe to send instead of the fixed line (user decision
 * 2026-12-15: a reply written for the message, like a person would). It must carry no facts the model
 * could have invented: anything with a digit, ₹, a link or an @ falls back to the fixed line. "9 am"
 * (when the office opens) is the one number allowed.
 */
export function safeHandoffReply(text: string | null | undefined): string | null {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length < 10 || t.length > 350) return null;
  const withoutOpening = t.replace(/\b9\s?(?:am|a\.m\.)/gi, "");
  if (/[\p{Nd}₹$]/u.test(withoutOpening)) return null;
  if (/https?:|www\.|@/i.test(t)) return null;
  if (MADHAVI_PROMISE.test(t)) return null;
  return t;
}

/** Madhavi cannot check, follow up or change how future replies come: only the team can (prod 2026-12-15/16:
 *  "I'm picking this up personally now", "I'm checking the best possible quote", "we will reply in English
 *  from now on"). Such a reply falls back to the fixed acknowledgement. */
const MADHAVI_PROMISE = new RegExp(
  "\\b(?:i['’]?m|i am|i['’]?ll|i will|i shall)\\s+(?:personally\\s+|now\\s+|also\\s+)?" +
  "(?:check|checking|look|looking|pick|picking|follow|following|get|getting|share|sharing|update|updating|" +
  "find|finding|arrange|arranging|confirm|confirming|send|sending|take|taking|handle|handling|work|working)\\b" +
  "|\\bpersonally\\b|\\bfrom now on\\b|\\bgoing forward\\b",
  "i",
);

/**
 * Refuse politely instead of handing off: the model says the message asks for information this sender may
 * not see, and is sure enough. Never for an emergency, a silenced topic, a closing message, staff, or a
 * group chat (groups keep their own rules). The team still sees it in Slack, as an FYI with no deadline.
 */
export function shouldDecline(x: {
  channel: TriageChannel; senderType: SenderType; restricted?: boolean; confidence: number; decision: RouteDecision;
}): boolean {
  return !!x.restricted && x.confidence >= MIN_AUTO_CONFIDENCE && !x.decision.urgent && !x.decision.silent
    && x.decision.route !== "CLOSE" && x.channel !== "wa_group" && x.senderType !== "staff";
}

export function shouldAck(lastAckAt: Date | null | undefined, now: Date): boolean {
  if (!lastAckAt) return true;
  return now.getTime() - lastAckAt.getTime() >= ACK_COOLDOWN_MS;
}

const ACK_TEXT: Record<string, { day: string; night: string }> = {
  en: {
    day: "Thanks for your message. Our team will get back to you shortly.",
    night: "Thanks for your message. Our team will get back to you after 9 am.",
  },
  hi: {
    day: "आपके संदेश के लिए धन्यवाद। हमारी टीम जल्द ही आपसे संपर्क करेगी।",
    night: "आपके संदेश के लिए धन्यवाद। हमारी टीम सुबह 9 बजे के बाद आपसे संपर्क करेगी।",
  },
  hinglish: {
    day: "Aapke message ke liye dhanyavaad. Hamari team jald hi aapse sampark karegi.",
    night: "Aapke message ke liye dhanyavaad. Hamari team subah 9 baje ke baad aapse sampark karegi.",
  },
  te: {
    day: "మీ సందేశానికి ధన్యవాదాలు. మా బృందం త్వరలో మిమ్మల్ని సంప్రదిస్తుంది.",
    night: "మీ సందేశానికి ధన్యవాదాలు. మా బృందం ఉదయం 9 గంటల తర్వాత మిమ్మల్ని సంప్రదిస్తుంది.",
  },
};

const URGENT_ACK_TEXT: Record<string, string> = {
  // Acknowledge and escalate only: no emergency-number advice (user decision 2026-12-10).
  en: "We have received your message and informed your Care Manager right away. They will contact you shortly.",
  hi: "हमें आपका संदेश मिल गया है और आपके केयर मैनेजर को तुरंत सूचित कर दिया गया है। वे जल्द ही आपसे संपर्क करेंगे।",
  hinglish: "Humein aapka message mil gaya hai aur aapke Care Manager ko turant bata diya gaya hai. Woh jald hi aapse sampark karenge.",
  te: "మీ సందేశం అందింది, మీ కేర్ మేనేజర్‌కు వెంటనే తెలియజేశాము. వారు త్వరలో మిమ్మల్ని సంప్రదిస్తారు.",
};

// Emergency when the Care Manager could NOT be messaged directly (no CM on record, no Slack account, send
// failed, dry run): the urgent Slack channel still has it, so Madhavi promises the care team, not the CM
// (user decision 2026-12-26: the words must match what the code did).
const URGENT_TEAM_ACK_TEXT: Record<string, string> = {
  en: "We have received your message and alerted our care team right away. They will contact you shortly.",
  hi: "हमें आपका संदेश मिल गया है और हमारी केयर टीम को तुरंत सूचित कर दिया गया है। वे जल्द ही आपसे संपर्क करेंगे।",
  hinglish: "Humein aapka message mil gaya hai aur humari care team ko turant bata diya gaya hai. Woh jald hi aapse sampark karenge.",
  te: "మీ సందేశం అందింది, మా కేర్ టీమ్‌కు వెంటనే తెలియజేశాము. వారు త్వరలో మిమ్మల్ని సంప్రదిస్తారు.",
};

function langKey(language?: string): string {
  const l = (language || "en").toLowerCase();
  // "te-latn" etc.: the person types in English letters, so the fixed lines go in English, not Telugu script.
  if (l.endsWith("-latn") && l !== "hi-latn") return "en";
  if (l.startsWith("te")) return "te";
  if (l.includes("hinglish") || l === "hi-latn") return "hinglish";
  if (l.startsWith("hi")) return "hi";
  return "en";
}

/** Generic acknowledgement. Languages outside the table fall back to English. */
/** cmReached: the emergency DM really went to their Care Manager (urgent only). Default false: never
 *  promise the CM unless the caller knows. */
export function ackText(language: string | undefined, now: Date, urgent = false, cmReached = false): string {
  const key = langKey(language);
  if (urgent) return cmReached ? URGENT_ACK_TEXT[key] : URGENT_TEAM_ACK_TEXT[key];
  // Emergencies are alerted round the clock; others wait for office hours.
  return isAfterHours(now) ? ACK_TEXT[key].night : ACK_TEXT[key].day;
}

/** The fixed acknowledgement with the topic's live notice under it (ops' words, quoted as written). */
export function withNotice(text: string, notice: string | null): string {
  return notice ? `${text}\n\n${notice}` : text;
}

// ─── 3b. still waiting: the nudge (2026-12-16) ──────────────────────────────
// Within the 4 h cooldown a second message on the same topic got no reply at all, so people wrote
// "Enti malli reply ledu" and gave up. Now Madhavi says once more that the team has it, and the
// hand-off is chased sooner (NUDGE_SLA_MINUTES): "marked urgent" is what the code really does.

/** Nudge when Madhavi's last message is this old… */
export const NUDGE_AFTER_MS = 60 * 60 * 1000;
/** …or when this many messages came in since it… */
export const NUDGE_AFTER_MESSAGES = 3;
/** …but never sooner than this after her last message. */
export const NUDGE_MIN_GAP_MS = 15 * 60 * 1000;
/** A nudged hand-off is due this soon, so the deadline chaser reminds the team quickly. */
export const NUDGE_SLA_MINUTES = 30;

const isMadhavi = (sender: string | null) => !!sender && /^madhavi\b/i.test(sender.trim());

/**
 * What the chat shows since Madhavi last wrote: how many messages came in, and whether a person from
 * the team replied after her. Messages are oldest first, as getChatState gives them. If her last message
 * has scrolled out of the window, every message in the window counts.
 */
export function waitingSince(chat: ChatState): { incoming: number; staffReplied: boolean } {
  let from = -1;
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i];
    if (m.direction === "out" && isMadhavi(m.sender)) { from = i; break; }
  }
  const after = chat.messages.slice(from + 1);
  return {
    incoming: after.filter((m) => m.direction === "in").length,
    staffReplied: after.some((m) => m.direction === "out" && isStaff(m.sender)),
  };
}

/**
 * Send the "still with our team" nudge? Only when the usual acknowledgement was held back by the
 * cooldown, Madhavi has written in this chat before, nobody from the team replied since, and the
 * person has waited an hour or written 3 times since (never within 15 minutes of her last message).
 */
export function shouldNudge(x: {
  lastMadhaviAt: Date | null | undefined; now: Date; incoming: number; staffReplied: boolean; open: boolean;
}): boolean {
  if (!x.open || x.staffReplied || !x.lastMadhaviAt) return false;
  const waited = x.now.getTime() - new Date(x.lastMadhaviAt).getTime();
  if (waited < NUDGE_MIN_GAP_MS) return false;
  return waited >= NUDGE_AFTER_MS || x.incoming >= NUDGE_AFTER_MESSAGES;
}

const NUDGE_TEXT: Record<string, { day: string; night: string }> = {
  en: {
    day: "Sorry for the wait. Your messages are with our team and we have marked them urgent. Someone will reply here as soon as possible.",
    night: "Sorry for the wait. Your messages are with our team and we have marked them urgent. Our team will reply here after 9 am.",
  },
  hi: {
    day: "इंतज़ार के लिए क्षमा करें। आपके संदेश हमारी टीम के पास हैं और हमने उन्हें ज़रूरी चिह्नित कर दिया है। जल्द से जल्द कोई यहाँ जवाब देगा।",
    night: "इंतज़ार के लिए क्षमा करें। आपके संदेश हमारी टीम के पास हैं और हमने उन्हें ज़रूरी चिह्नित कर दिया है। हमारी टीम सुबह 9 बजे के बाद यहाँ जवाब देगी।",
  },
  hinglish: {
    day: "Intezaar ke liye maafi. Aapke messages hamari team ke paas hain aur humne unhe urgent mark kar diya hai. Jald se jald koi yahan jawab dega.",
    night: "Intezaar ke liye maafi. Aapke messages hamari team ke paas hain aur humne unhe urgent mark kar diya hai. Hamari team subah 9 baje ke baad yahan jawab degi.",
  },
  te: {
    day: "వేచి ఉంచినందుకు క్షమించండి. మీ సందేశాలు మా బృందానికి చేరాయి, వాటిని అత్యవసరంగా గుర్తించాము. వీలైనంత త్వరగా ఇక్కడ సమాధానం ఇస్తారు.",
    night: "వేచి ఉంచినందుకు క్షమించండి. మీ సందేశాలు మా బృందానికి చేరాయి, వాటిని అత్యవసరంగా గుర్తించాము. ఉదయం 9 గంటల తర్వాత మా బృందం ఇక్కడ సమాధానం ఇస్తుంది.",
  },
};

/** The nudge in the person's language (fixed text: it promises only what the code does). */
export function nudgeText(language: string | undefined, now: Date): string {
  const key = langKey(language);
  return isAfterHours(now) ? NUDGE_TEXT[key].night : NUDGE_TEXT[key].day;
}

/** "1h 25m" / "40m": how long the person has waited since Madhavi's last message, for Slack. */
export function waitedFor(since: Date, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() - new Date(since).getTime()) / 60_000));
  const h = Math.floor(mins / 60);
  return h ? `${h}h ${mins % 60}m` : `${mins}m`;
}

/** When the hand-off must be answered by: SLA counted from the next office opening. */
export function slaDueAt(now: Date, slaMinutes: number, urgent = false): Date {
  if (urgent || !isAfterHours(now)) return new Date(now.getTime() + slaMinutes * 60_000);
  // Move to the next office opening (09:00 IST, Mon–Sat), then add the SLA.
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const open = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), OFFICE_START_HOUR));
  if (ist.getUTCHours() >= OFFICE_START_HOUR) open.setUTCDate(open.getUTCDate() + 1);
  if (open.getUTCDay() === 0) open.setUTCDate(open.getUTCDate() + 1);
  return new Date(open.getTime() - IST_OFFSET_MS + slaMinutes * 60_000);
}

// ─── 4. switches, hand-off destination ──────────────────────────────────────

/** Madhavi sends only when TRIAGE_SEND is explicitly on: unset, "off" or a typo is a dry run. */
export function sendIsOn(value: string | undefined): boolean {
  return ["on", "true", "1", "live"].includes(String(value ?? "").trim().toLowerCase());
}

export const CHANNEL_LABEL: Record<string, string> = {
  wa_business: "WhatsApp", app_chat: "App chat", wa_group: "Client WA group", madhavi_cg: "Madhavi chat",
};

/** Caregiver hand-offs are picked up in Support → Chat Support (user decision 2026-12-15). */
export const CHAT_SUPPORT_OWNER = "Chat Support";

// ─── 4b. support ticket on a client hand-off (user decision 2026-12-15) ─────

/** Hand-off topics that also raise the client's support ticket, so the CM gets it in the CM app. */
export const TICKET_TOPICS: ReadonlySet<string> = new Set(["service_cancel", "complaint", "money_dispute"]);
/** A cancel / hold / replacement ticket starts the CM's booking workflow, so it needs a clear request. */
export const MIN_TICKET_CONFIDENCE = 0.8;
export type TicketKind = "cancel" | "hold" | "replacement" | "payment" | "other";

/**
 * Which ticket a hand-off raises, or null for none. Money disputes → payment. A clear cancel / pause /
 * change-of-caregiver request (sure enough) → that booking ticket. Any other complaint or cancel-topic
 * message → "other", so the CM still gets it without Madhavi starting a booking change on a guess.
 */
export function ticketKind(c: Pick<Classification, "topic" | "confidence" | "service_request">): TicketKind | null {
  if (!TICKET_TOPICS.has(c.topic)) return null;
  if (c.topic === "money_dispute") return "payment";
  const req = c.service_request;
  if (c.confidence >= MIN_TICKET_CONFIDENCE && (req === "cancel" || req === "hold" || req === "replacement")) return req;
  return "other";
}

/**
 * Raise a ticket only for a known client (or patient) writing 1:1, on a hand-off that reaches a person.
 * Not for groups (the CM is in the group), caregivers (they go to Chat Support), emergencies (urgent
 * alert instead) or a silenced topic.
 */
export function shouldRaiseTicket(x: {
  channel: TriageChannel; senderType: SenderType; clientUserId: number | null; decision: RouteDecision;
}): boolean {
  return (x.channel === "wa_business" || x.channel === "app_chat")
    && (x.senderType === "client" || x.senderType === "patient") && !!x.clientUserId
    && x.decision.route === "HUMAN" && !x.decision.urgent && !x.decision.silent;
}

export interface TicketResult {
  id: number;
  status: "created" | "existing";
  type_name: string;
  booking_id: number | null;
  note: string | null;
}

/** The hand-off's Slack line about the ticket. */
/** [switchedOff]: Madhavi sends for real but TRIAGE_TICKETS is not on, so staff see what she would raise. */
export function ticketSlackLine(t: {
  kind: TicketKind; dryRun: boolean; switchedOff?: boolean; result?: TicketResult | null; error?: string | null;
}): string {
  const label = t.kind === "cancel" ? "cancel booking" : t.kind === "hold" ? "hold booking" : t.kind;
  if (t.dryRun) return `*Ticket:* would raise a ${label} ticket (dry run)`;
  if (t.switchedOff) return `*Ticket:* would raise a ${label} ticket (tickets not switched on yet)`;
  if (!t.result) return `*Ticket:* could not be raised (${t.error || "server not reachable"}): please raise it by hand`;
  const r = t.result;
  const on = r.booking_id ? ` on booking ${r.booking_id}` : "";
  const line = r.status === "existing"
    ? `*Ticket:* #${r.id} (${r.type_name}${on}) is already open, no new ticket`
    : `*Ticket:* #${r.id} raised (${r.type_name}${on}), sent to the CM app`;
  return r.note ? `${line}\n_${r.note}_` : line;
}

// ─── 4b2. a caregiver's ticket, and the date everyone is told (plan Part D) ─────

/** What hp-backend's ticket for a chat looks like (app/cg-cases). due_at is ISO with +05:30. */
export interface CaseTicket { ticket_id: number; type_name: string; owner_queue: string | null; owner_name?: string | null; due_at: string | null;
  /** 1 = emergency, 2 = high priority */
  urgent?: number | null;
  /** RRR team only: which of their Slack channels */
  slack_group?: "a" | "b" | null }

/**
 * A caregiver's hand-off becomes a ticket on 1:1 chats; hp-backend decides which matters need one. Not when the
 * caregiver agent answers the same message (quiet): it raises its own.
 */
export function shouldOpenCaregiverTicket(x: {
  channel: TriageChannel; senderType: SenderType; hpUniqueId: number | null; decision: RouteDecision; quiet: boolean;
}): boolean {
  return (x.channel === "wa_business" || x.channel === "app_chat") && x.senderType === "caregiver" && !!x.hpUniqueId
    && x.decision.route === "HUMAN" && !x.decision.silent && (!x.quiet || x.decision.urgent);
}

const OWNER_WORDS: Record<string, Record<string, string>> = {
  accounts: { en: "Our Accounts team", hi: "हमारी अकाउंट्स टीम", hinglish: "Hamari Accounts team", te: "మా అకౌంట్స్ టీమ్" },
  cm: { en: "Your Care Manager", hi: "आपके केयर मैनेजर", hinglish: "Aapke Care Manager", te: "మీ కేర్ మేనేజర్" },
  rrr: { en: "Our Replacement team", hi: "हमारी रिप्लेसमेंट टीम", hinglish: "Hamari Replacement team", te: "మా రీప్లేస్‌మెంట్ టీమ్" },
  team: { en: "Our team", hi: "हमारी टीम", hinglish: "Hamari team", te: "మా బృందం" },
};
/** Said before the date when the matter is high priority. */
const HIGH_WORDS: Record<string, string> = {
  en: "I have marked this as high priority.", hi: "मैंने इसे हाई प्रायोरिटी में रखा है।",
  hinglish: "Maine ise high priority mein rakha hai.", te: "దీన్ని హై ప్రయారిటీగా గుర్తించాను.",
};
const DUE_WORDS: Record<string, (who: string, day: string) => string> = {
  en: (who, day) => `${who} will reply by ${day}.`,
  hi: (who, day) => `${who} ${day} तक जवाब देंगे।`,
  hinglish: (who, day) => `${who} ${day} tak jawab denge.`,
  te: (who, day) => `${who} ${day} లోపు సమాధానం ఇస్తారు.`,
};

/**
 * "Our Accounts team will reply by Fri 2 Jan." Never for an emergency (its own words promise more), and nothing
 * without a real due date. Other languages get the English line.
 */
export function dueLine(language: string | undefined, t: CaseTicket | null, urgent = false): string | null {
  const due = t?.due_at ? new Date(t.due_at) : null;
  if (!t || urgent || !due || Number.isNaN(due.getTime())) return null;
  const lang = DUE_WORDS[String(language || "en")] ? String(language || "en") : "en";
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", weekday: lang === "en" ? "short" : undefined, day: "numeric", month: "short" })
    .format(due).replace(",", "");
  const who = OWNER_WORDS[["accounts", "cm", "rrr"].includes(String(t.owner_queue)) ? String(t.owner_queue) : "team"][lang];
  return [Number(t.urgent) === 2 ? HIGH_WORDS[lang] : null, DUE_WORDS[lang](who, day)].filter(Boolean).join(" ");
}

export type Priority = "urgent" | "high" | "normal";
/** Urgent: emergency. High: read as serious, or still waiting after we answered. Else normal. Shown on every hand-off. */
export const priorityOf = (x: { urgent: boolean; severity?: string; waiting?: boolean }): Priority =>
  x.urgent ? "urgent" : x.severity === "high" || x.waiting ? "high" : "normal";
export const PRIORITY_LINE: Record<Priority, string> = {
  urgent: ":red_circle: *Priority: URGENT.* Act now, within 30 minutes.",
  high: ":large_orange_circle: *Priority: HIGH.* Do this before normal ones.",
  normal: ":white_circle: *Priority: Normal.*",
};

/** The hand-off's Slack line about a caregiver's ticket. */
export function caseSlackLine(t: { result?: { ticket?: CaseTicket; existing?: boolean; skipped?: string } | null; dryRun?: boolean; switchedOff?: boolean }): string | null {
  if (t.dryRun) return "*Ticket:* would raise one if this needs work (dry run)";
  if (t.switchedOff) return null;
  if (!t.result) return "*Ticket:* could not be raised (hp-backend not reachable): please raise it by hand";
  if (!t.result.ticket) return null;
  const c = t.result.ticket;
  const due = dueLine("en", c);
  return `*Ticket:* #${c.ticket_id} (${c.type_name}) ${t.result.existing ? "was already open, this chat is added to it" : "raised"}${due ? `. ${due}` : ""}`;
}

// ─── 4c. what Madhavi can do, for the apps' chat chips (user decision 2026-12-16) ─────

export interface TopicSetting { topic: string; audience: string; mode: string; locked_human: boolean | number }
export interface Capabilities {
  /** Madhavi really answers (TRIAGE_ENABLED and TRIAGE_SEND=on): the apps may introduce her by name. */
  live: boolean;
  name: string;
  /** Every topic that is not switched off. answers = Madhavi replies from records; else the team does. */
  topics: { topic: string; audience: string; answers: boolean }[];
}

/**
 * The apps show a chip per topic: "I answer instantly" when Madhavi answers it, "our team will help"
 * when a person does. Same rules as decideRoute: human-only topics and locked ones are never "answers".
 * A topic switched off is left out entirely.
 */
export function buildCapabilities(rows: TopicSetting[], live: boolean, bookingAgent = false): Capabilities {
  const topics = rows
    .filter((r) => r.mode !== "off")
    .map((r) => ({
      topic: r.topic,
      audience: r.audience,
      // new_booking: Madhavi helps only when the booking assistant is on (BOOKING_AGENT); else our team does.
      answers: r.mode === "auto" && !r.locked_human && !HUMAN_ONLY_TOPICS.has(r.topic as TriageTopic)
        && (r.topic !== "new_booking" || bookingAgent),
    }));
  return { live, name: "Madhavi", topics };
}

/** Which Slack channel a hand-off goes to: emergencies → urgent, new enquiries and new bookings → #leads-others, rest → triage. */
export function handoffPurpose(topic: string | null, urgent: boolean): "triage" | "triage_urgent" | "leads" {
  if (urgent) return "triage_urgent";
  return topic === "new_enquiry" || topic === "new_booking" || topic === "extra_service" ? "leads" : "triage";
}

// ─── 4d. PCA leads: the advisor owns the chat (2026-12-16) ──────────────────

/** The PCA advisor whose WhatsApp follow-up this chat answers (server getContext lead_owner). */
export interface LeadOwner {
  det_id: number;
  name: string | null;
  booking_id: number | null;
  has_thread: boolean;
}

/**
 * Does the advisor own this hand-off? A WhatsApp chat an advisor followed up in (the "Continue chat"
 * template or a message from PCA My Dashboard), from someone who is not a caregiver or staff and has
 * no Care Manager: a lead, not a client. Before this the hand-off had no owner and went to the general
 * channel, away from the advisor working the lead.
 */
export function leadOwnerApplies(x: {
  channel: TriageChannel; senderType: SenderType; hasCm: boolean; leadOwner: LeadOwner | null | undefined;
}): boolean {
  return x.channel === "wa_business" && !!x.leadOwner?.det_id && !x.hasCm
    && x.senderType !== "caregiver" && x.senderType !== "staff";
}

/** owner_name for an advisor: "Sree (advisor)". */
export const advisorOwnerName = (o: LeadOwner) => `${o.name || `employee ${o.det_id}`} (advisor)`;

/**
 * The reply posted in the lead's booking thread in the branch leads channel, where the advisor's own
 * calls post. Says what came in and what Madhavi sent, and that the advisor replies in the inbox.
 */
export function leadNoteText(x: {
  conversationRef: string; topic: string; severity: string; message: string; summary?: string | null;
  madhaviSaid?: string | null; owner: LeadOwner; answered: boolean;
}): string {
  return [
    `${x.answered ? ":wave:" : ":speech_balloon:"} *Madhavi: the lead wrote on WhatsApp* · conversation #${x.conversationRef}`,
    `*Topic:* ${x.topic.replace(/_/g, " ")} (${x.severity})`,
    `*Message:* ${x.message.slice(0, 600)}`,
    x.summary ? `*Summary:* ${x.summary}` : null,
    x.madhaviSaid ? `*Madhavi ${x.answered ? "answered" : "replied"}:* ${x.madhaviSaid.slice(0, 600)}` : null,
    `_${x.owner.name || "Advisor"}: ${x.answered ? "please follow up" : "please reply"} in the WhatsApp inbox._`,
  ].filter(Boolean).join("\n");
}

// ─── 5. deadline chaser ─────────────────────────────────────────────────────

export interface ChatMessage {
  id: number;
  direction: "in" | "out";
  sender: string | null;
  text: string;
}
/** A chat as the deadline chaser sees it: still open?, recent messages oldest first. */
export interface ChatState {
  open: boolean;
  messages: ChatMessage[];
}

// Madhavi's answers / acknowledgements ("Madhavi", "Madhavi (ack)") and automated sends are not a staff reply.
const NOT_STAFF = /^(madhavi|automated)\b/i;
const isStaff = (sender: string | null) => !!sender && !NOT_STAFF.test(sender.trim());

/**
 * Has a person dealt with this hand-off? The chat was closed/resolved, or staff wrote after the handed-off message.
 * App chat: by message id. WhatsApp: the context carries no wamid, so the handed-off message is found by its text
 * (the newest match); if it has scrolled out of the window, any staff reply in the window counts.
 */
export function staffReplied(
  item: { channel: string; source_msg_id: string; message_text: string | null },
  chat: ChatState,
): boolean {
  if (!chat.open) return true;
  if (item.channel === "app_chat") {
    const id = Number(item.source_msg_id);
    return chat.messages.some((m) => m.direction === "out" && m.id > id && isStaff(m.sender));
  }
  const text = item.message_text ?? "";
  let from = -1;
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    if (chat.messages[i].direction === "in" && chat.messages[i].text === text) { from = i; break; }
  }
  return chat.messages.slice(from + 1).some((m) => m.direction === "out" && isStaff(m.sender));
}

export interface OverdueItem {
  channel: string;
  conversation_ref: string;
  topic: string | null;
  sender_type: string | null;
  owner_name: string | null;
  route_reason: string | null;
  message_text: string | null;
  sla_due_at: Date;
}

const overdueBy = (due: Date, now: Date) => {
  const min = Math.max(1, Math.round((now.getTime() - due.getTime()) / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h`;
};
const MAX_LINES = 15;

/**
 * The hourly reminder: one Slack message per destination channel listing the hand-offs past their deadline.
 * Outside office hours only emergencies are posted (the rest have their deadline moved to the next opening anyway).
 */
export type HandoffPurpose = ReturnType<typeof handoffPurpose>;

/** Madhavi routed it as an emergency (health/safety or critical severity): its reminder goes to the urgent channel. */
export const isEmergency = (routeReason: string | null) => /^emergency/.test(routeReason || "");

/**
 * One reminder line per chat. Of a chat's unanswered hand-offs (newest first) list its newest emergency, else its
 * newest hand-off, so an emergency is never hidden behind a later routine message (and still chased after hours).
 */
export function pickForReminder<T extends { route_reason: string | null }>(items: T[]): T | undefined {
  return items.find((it) => isEmergency(it.route_reason)) ?? items[0];
}

export function buildReminders(items: OverdueItem[], now: Date, dryRun: boolean): Map<HandoffPurpose, string> {
  const groups = new Map<HandoffPurpose, OverdueItem[]>();
  for (const it of items) {
    const purpose = handoffPurpose(it.topic, isEmergency(it.route_reason));
    if (purpose !== "triage_urgent" && isAfterHours(now)) continue;
    groups.set(purpose, [...(groups.get(purpose) || []), it]);
  }
  const out = new Map<HandoffPurpose, string>();
  for (const [purpose, list] of groups) {
    const n = list.length;
    const lines = list.slice(0, MAX_LINES).map((it) => {
      const owner = it.owner_name ? ` · ${it.owner_name === CHAT_SUPPORT_OWNER ? "Owner: Chat Support" : `CM: ${it.owner_name}`}` : "";
      const msg = String(it.message_text || "[media]").replace(/\s+/g, " ").slice(0, 80);
      return `• *${(it.topic || "other").replace(/_/g, " ")}* · ${CHANNEL_LABEL[it.channel] || it.channel} #${it.conversation_ref} · ${it.sender_type || "unknown"}${owner} · ${overdueBy(it.sla_due_at, now)} overdue — "${msg}"`;
    });
    out.set(purpose, [
      `:alarm_clock: *${n} hand-off${n === 1 ? "" : "s"} past the deadline, no staff reply yet*`,
      ...lines,
      n > MAX_LINES ? `_…and ${n - MAX_LINES} more_` : null,
      dryRun ? "_(dry run: Madhavi only recorded these; staff answer as usual)_" : null,
    ].filter(Boolean).join("\n"));
  }
  return out;
}
