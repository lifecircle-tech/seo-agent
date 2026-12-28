// AI registration agent: pure rules (no I/O), unit-tested in regAgent.rules.test.ts.
// Plan "AI Registration Agent for new caregivers" D1–D21. Agent loop: regAgent.agent.ts;
// orchestration (WhatsApp in/out, hp-backend calls): regAgent.service.ts.

export const regAgentOn = (v: string | undefined) => String(v || "").trim() === "1";

export const MAX_TOOL_ROUNDS = 8;
export const TRANSCRIPT_KEEP = 24; // earlier WhatsApp messages given to the model as context
export const REPLY_MAX = 1000;
export const LANGS = ["en", "hi", "te", "kn", "ta"] as const;
export type Lang = (typeof LANGS)[number];
export const isLang = (v: unknown): v is Lang => typeof v === "string" && (LANGS as readonly string[]).includes(v);

// ── Consent (D12) ────────────────────────────────────────────────────────────────
// Logged with its version and sha256 by hp-backend (n_reg_consent_log). Change the text → bump the version.
export const NOTICE_VERSION = "notice-v1";
export function noticeText(privacyUrl: string | null): string {
  return (
    "Namaste! I am Madhavi, LifeCircle's assistant. I will help you register as a LifeCircle care professional here on WhatsApp. " +
    "By continuing, you agree that LifeCircle may use the details and documents you share to check and process your registration" +
    (privacyUrl ? `. Privacy notice: ${privacyUrl}` : ".")
  );
}

export const DECLARATION_VERSION = "decl-v1";
export const DECLARATION_TEXT =
  "I confirm that the details and documents I have shared are true and my own. I agree that LifeCircle may verify them, " +
  "including a background and reference check, before offering me work. I understand that I work with LifeCircle as an " +
  "independent care professional and am paid for the work I do.";

// Fast verification (D24): ONE I AGREE right after the profile is created, before DigiLocker. It is the
// registration declaration and the background-check consent together (hp-backend records both: n_reg_consent_log
// BGV_AGREE + n_bgv_consent on the current notice). At submit she then only confirms the summary.
export const AGREE_VERSION = "agree-v1";
export const AGREE_TEXT =
  "I confirm that the details and documents I share are true and my own. I agree that LifeCircle and its verification partners may " +
  "check them: my Aadhaar through DigiLocker, my PAN, my bank account (with a Re 1 test deposit), my mobile number, my address, " +
  "court and police records, and my references and family contact, before offering me work. I understand that I work with " +
  "LifeCircle as an independent care professional and am paid for the work I do.";

// ── Contact code relay (D22) ──────────────────────────────────────────────────────
const RELAY: Record<Lang, (n: string) => string> = {
  en: (n) => `We have sent a 6-digit code by SMS to ${n}. Please ask ${n} for the code and type it here.`,
  hi: (n) => `हमने ${n} को SMS से 6 अंकों का कोड भेजा है। कृपया ${n} से कोड पूछकर यहाँ लिखें।`,
  te: (n) => `${n} కి SMS ద్వారా 6 అంకెల కోడ్ పంపాము. దయచేసి ${n} ని కోడ్ అడిగి ఇక్కడ టైప్ చేయండి.`,
  kn: (n) => `${n} ಅವರಿಗೆ SMS ಮೂಲಕ 6 ಅಂಕಿಯ ಕೋಡ್ ಕಳುಹಿಸಿದ್ದೇವೆ. ದಯವಿಟ್ಟು ${n} ಅವರಿಂದ ಕೋಡ್ ಕೇಳಿ ಇಲ್ಲಿ ಟೈಪ್ ಮಾಡಿ.`,
  ta: (n) => `${n} அவர்களுக்கு SMS மூலம் 6 இலக்க குறியீடு அனுப்பியுள்ளோம். தயவுசெய்து ${n} அவர்களிடம் குறியீட்டைக் கேட்டு இங்கே தட்டச்சு செய்யவும்.`,
};
/** Asks the caregiver to type the SMS code we sent to her reference / family contact (D22 fallback). */
export const relayLine = (lang: string | null | undefined, contactFirstName: string) => RELAY[isLang(lang) ? lang : "en"](contactFirstName || "them");
/** A reference / family member's reply to our bot goes to the contact flow: a code (LC-1234) in the text. */
export const hasContactCode = (text: string | null | undefined) => /\bLC-?\d{4,5}\b/i.test(String(text || ""));
// ── Fixed lines (5 languages) ──────────────────────────────────────────────────────
const VOICE: Record<Lang, string> = {
  en: "Sorry, I can't listen to voice messages yet. Please type your answer.",
  hi: "माफ़ कीजिए, मैं अभी वॉइस मैसेज नहीं सुन सकती। कृपया अपना जवाब टाइप करें।",
  te: "క్షమించండి, నేను ఇంకా వాయిస్ మెసేజ్‌లు వినలేను. దయచేసి మీ జవాబు టైప్ చేయండి.",
  kn: "ಕ್ಷಮಿಸಿ, ನಾನು ಇನ್ನೂ ವಾಯ್ಸ್ ಮೆಸೇಜ್ ಕೇಳಲು ಆಗುವುದಿಲ್ಲ. ದಯವಿಟ್ಟು ನಿಮ್ಮ ಉತ್ತರವನ್ನು ಟೈಪ್ ಮಾಡಿ.",
  ta: "மன்னிக்கவும், என்னால் இன்னும் குரல் செய்திகளைக் கேட்க முடியாது. தயவுசெய்து உங்கள் பதிலை டைப் செய்யுங்கள்.",
};
const HANDOFF: Record<Lang, string> = {
  en: "Thank you. A person from our team will reply to you here soon.",
  hi: "धन्यवाद। हमारी टीम का कोई व्यक्ति जल्द ही आपको यहाँ जवाब देगा।",
  te: "ధన్యవాదాలు. మా టీమ్ నుండి ఒకరు త్వరలో ఇక్కడ మీకు జవాబు ఇస్తారు.",
  kn: "ಧನ್ಯವಾದಗಳು. ನಮ್ಮ ತಂಡದ ಒಬ್ಬರು ಶೀಘ್ರದಲ್ಲೇ ಇಲ್ಲಿ ನಿಮಗೆ ಉತ್ತರಿಸುತ್ತಾರೆ.",
  ta: "நன்றி. எங்கள் குழுவில் ஒருவர் விரைவில் இங்கே உங்களுக்குப் பதில் அளிப்பார்.",
};
export const voiceLine = (lang: string | null | undefined) => VOICE[isLang(lang) ? lang : "en"];
export const handoffLine = (lang: string | null | undefined) => HANDOFF[isLang(lang) ? lang : "en"];

// ── WhatsApp messages → model turns ──────────────────────────────────────────────
/** A message as the WhatsApp service returns it (whatsapp/types.ts ApiMessage), the fields we read. */
export interface WaMessage {
  wamid: string | null;
  direction: "inbound" | "outbound" | string;
  type: string;
  text: string | null;
  timestamp: string;
  media: { media_id: string; mime_type: string | null } | null;
  raw?: any;
}

export type InboundKind = "TEXT" | "MEDIA" | "LOCATION" | "VOICE";

export function inboundKind(m: WaMessage): InboundKind {
  if (m.type === "audio") return "VOICE";
  if (m.type === "location") return "LOCATION";
  if (m.media && ["image", "document"].includes(m.type)) return "MEDIA";
  return "TEXT";
}

/** The caregiver's messages after our last reply (oldest first). `newestFirst` as the API pages it. */
export function splitPending(newestFirst: WaMessage[]): { earlier: WaMessage[]; pending: WaMessage[] } {
  const asc = [...newestFirst].reverse();
  let lastOut = -1;
  asc.forEach((m, i) => { if (m.direction !== "inbound") lastOut = i; });
  return { earlier: asc.slice(0, lastOut + 1), pending: asc.slice(lastOut + 1).filter((m) => m.direction === "inbound") };
}

/** How one inbound message reads for the model: media get their media_id, pins their coordinates. */
export function describeForModel(m: WaMessage): string {
  const kind = inboundKind(m);
  if (kind === "VOICE") return "[voice message: not supported, ask them to type]";
  if (kind === "MEDIA" && m.media) {
    const caption = String(m.text || "").replace(/^\[(image|document[^\]]*)\]\s*/, "").trim();
    return `[${m.type} media_id=${m.media.media_id}${m.media.mime_type ? ` ${m.media.mime_type}` : ""}]${caption ? ` ${caption}` : ""}`;
  }
  if (kind === "LOCATION") {
    const l = m.raw?.location ?? {};
    const place = [l.name, l.address].filter(Boolean).join(", ");
    return `[location pin lat=${l.latitude} long=${l.longitude}${place ? ` place="${place}"` : ""}]`;
  }
  return String(m.text || "").trim();
}

export interface Turn { role: "user" | "assistant"; text: string }

/** Earlier messages as turns: ours (bot or staff) = assistant, theirs = user. Media show only their kind. */
export function earlierTurns(earlier: WaMessage[]): Turn[] {
  return earlier.slice(-TRANSCRIPT_KEEP).map((m) => ({
    role: m.direction === "inbound" ? ("user" as const) : ("assistant" as const),
    text: m.direction === "inbound" && inboundKind(m) !== "TEXT" ? describeForModel(m).replace(/ media_id=\S+/, "") : String(m.text || ""),
  }));
}

/** Messages API turns: starts with user, same-role turns merged, the latest user text last. */
export function transcriptMessages(turns: Turn[], latest: string): { role: "user" | "assistant"; content: string }[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const t of [...turns, { role: "user" as const, text: latest }]) {
    const text = String(t.text || "").trim();
    if (!text) continue;
    if (!out.length && t.role !== "user") continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === t.role) prev.content = `${prev.content}\n${text}`;
    else out.push({ role: t.role, content: text });
  }
  return out;
}

/** Media ids the model may check: only those the caregiver sent in this chat (pending + earlier). */
export function allowedMediaIds(messages: WaMessage[]): Set<string> {
  return new Set(messages.filter((m) => m.direction === "inbound" && m.media && inboundKind(m) === "MEDIA").map((m) => m.media!.media_id));
}

// ── Numbers read from photos (D13) ───────────────────────────────────────────────
// hp-backend's doc-check returns `prefill` (full values) and `read_back` (masked). Madhavi keeps prefill in
// memory, gives the model only read_back, and the model writes "FROM_PHOTO" for these numbers.
export const FROM_PHOTO = "FROM_PHOTO";
export const PHOTO_NUMBER_KEYS = ["aadhaar", "pan", "account_number", "ifsc"] as const;

/** Replaces FROM_PHOTO in `input` from the remembered prefill. Returns the missing keys, if any. */
export function fillFromPhoto<T extends Record<string, any>>(input: T, prefill: Record<string, any> | undefined): { value: T; missing: string[] } {
  const value: Record<string, any> = { ...input };
  const missing: string[] = [];
  for (const k of PHOTO_NUMBER_KEYS) {
    if (value[k] === FROM_PHOTO) {
      const v = prefill?.[k];
      if (v) value[k] = String(v); else missing.push(k);
    }
  }
  return { value: value as T, missing };
}

// ── Reply checks ────────────────────────────────────────────────────────────────
const LINK = /https?:\/\/\S+|www\.\S+/gi;

/** The model's reply made safe to send: no links (the service adds the signing link itself), contractor words. */
export function safeRegReply(text: string | null | undefined): string | null {
  let t = String(text || "").replace(/\[[^\]]*\]/g, (m) => (/^\[(system|note)/i.test(m) ? "" : m)).replace(LINK, "").replace(/\n{3,}/g, "\n\n").trim();
  // Caregivers are independent professionals (D11, standing rule): never "salary" / "employee".
  t = t.replace(/\bsalar(y|ies)\b/gi, "payment").replace(/\bemployees?\b/gi, "care professional");
  if (!t) return null;
  return t.length > REPLY_MAX ? `${t.slice(0, REPLY_MAX - 1)}…` : t;
}

/** Quiet hours (D18) in IST: true from 21:00 to 08:00. Used for nudges, never for replies. */
export function inQuietHours(now: Date, window = "21-08"): boolean {
  const [from, to] = window.split("-").map(Number);
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hour12: false }).format(now)) % 24;
  return from > to ? h >= from || h < to : h >= from && h < to;
}

export function toolResultText(value: unknown, max = 6000): string {
  let s: string;
  try { s = JSON.stringify(value ?? null); } catch { s = "null"; }
  return s.length <= max ? s : `${s.slice(0, max)}…(cut)`;
}

/** Date in IST as YYYY-MM-DD, for the note at the top of each turn. */
export const todayIst = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);

// ── Nudges (D18) and companion messages (D16) ─────────────────────────────────────
// POOL_INVITE / POOL_CHECK: D23 freelancer Pool (invite to register for work nearby; monthly "still available?").
export type NudgeKind = "RESUME" | "DOC_FIX" | "AGREEMENT" | "POOL_INVITE" | "POOL_CHECK";

// Free text, sent only while WhatsApp's 24-hour window is open; outside it an approved template is used.
const NUDGE: Record<NudgeKind, Record<Lang, string>> = {
  RESUME: {
    en: "Hi{n}, your LifeCircle registration is waiting for you. Reply here and I'll help you finish it in a few minutes.",
    hi: "नमस्ते{n}, आपका LifeCircle रजिस्ट्रेशन अधूरा है। यहाँ जवाब दें, मैं कुछ ही मिनटों में इसे पूरा करने में आपकी मदद करूँगी।",
    te: "నమస్తే{n}, మీ LifeCircle రిజిస్ట్రేషన్ ఇంకా పూర్తి కాలేదు. ఇక్కడ జవాబు ఇవ్వండి, కొన్ని నిమిషాల్లో పూర్తి చేయడంలో నేను సహాయం చేస్తాను.",
    kn: "ನಮಸ್ಕಾರ{n}, ನಿಮ್ಮ LifeCircle ನೋಂದಣಿ ಇನ್ನೂ ಪೂರ್ಣವಾಗಿಲ್ಲ. ಇಲ್ಲಿ ಉತ್ತರಿಸಿ, ಕೆಲವೇ ನಿಮಿಷಗಳಲ್ಲಿ ಪೂರ್ಣಗೊಳಿಸಲು ನಾನು ಸಹಾಯ ಮಾಡುತ್ತೇನೆ.",
    ta: "வணக்கம்{n}, உங்கள் LifeCircle பதிவு இன்னும் முடியவில்லை. இங்கே பதில் அனுப்புங்கள், சில நிமிடங்களில் முடிக்க நான் உதவுகிறேன்.",
  },
  DOC_FIX: {
    en: "Hi{n}, one of your documents needs a clearer copy. Reply here and I'll tell you which one.",
    hi: "नमस्ते{n}, आपके एक दस्तावेज़ की साफ़ कॉपी चाहिए। यहाँ जवाब दें, मैं बताऊँगी कि कौन सा।",
    te: "నమస్తే{n}, మీ ఒక డాక్యుమెంట్ స్పష్టమైన కాపీ కావాలి. ఇక్కడ జవాబు ఇవ్వండి, ఏదో నేను చెబుతాను.",
    kn: "ನಮಸ್ಕಾರ{n}, ನಿಮ್ಮ ಒಂದು ದಾಖಲೆಯ ಸ್ಪಷ್ಟ ಪ್ರತಿ ಬೇಕು. ಇಲ್ಲಿ ಉತ್ತರಿಸಿ, ಯಾವುದು ಎಂದು ನಾನು ಹೇಳುತ್ತೇನೆ.",
    ta: "வணக்கம்{n}, உங்கள் ஒரு ஆவணத்தின் தெளிவான நகல் தேவை. இங்கே பதில் அனுப்புங்கள், எது என்று நான் சொல்கிறேன்.",
  },
  AGREEMENT: {
    en: "Hi{n}, good news: your agreement with LifeCircle is ready to sign. Reply here and I'll send you the link and explain it.",
    hi: "नमस्ते{n}, खुशखबरी: LifeCircle के साथ आपका एग्रीमेंट साइन करने के लिए तैयार है। यहाँ जवाब दें, मैं लिंक भेजकर समझाऊँगी।",
    te: "నమస్తే{n}, శుభవార్త: LifeCircle తో మీ అగ్రిమెంట్ సంతకానికి సిద్ధంగా ఉంది. ఇక్కడ జవాబు ఇవ్వండి, లింక్ పంపి వివరిస్తాను.",
    kn: "ನಮಸ್ಕಾರ{n}, ಶುಭ ಸುದ್ದಿ: LifeCircle ಜೊತೆಗಿನ ನಿಮ್ಮ ಒಪ್ಪಂದ ಸಹಿಗೆ ಸಿದ್ಧವಾಗಿದೆ. ಇಲ್ಲಿ ಉತ್ತರಿಸಿ, ಲಿಂಕ್ ಕಳುಹಿಸಿ ವಿವರಿಸುತ್ತೇನೆ.",
    ta: "வணக்கம்{n}, நல்ல செய்தி: LifeCircle உடனான உங்கள் ஒப்பந்தம் கையெழுத்திடத் தயாராக உள்ளது. இங்கே பதில் அனுப்புங்கள், இணைப்பை அனுப்பி விளக்குகிறேன்.",
  },
  // Never a pay amount or a promise of the job (D11): "work near you", registration first.
  POOL_INVITE: {
    en: "Hi{n}, there is caregiving work near you{a}. To be considered, please finish your LifeCircle registration. Reply YES and I will help you right here.",
    hi: "नमस्ते{n}, आपके पास देखभाल का काम है{a}। इसके लिए अपना LifeCircle रजिस्ट्रेशन पूरा करें। YES लिखें, मैं यहीं मदद करूँगी।",
    te: "నమస్తే{n}, మీ దగ్గర సంరక్షణ పని ఉంది{a}. దానికి మీ LifeCircle రిజిస్ట్రేషన్ పూర్తి చేయండి. YES అని పంపండి, ఇక్కడే సహాయం చేస్తాను.",
    kn: "ನಮಸ್ಕಾರ{n}, ನಿಮ್ಮ ಹತ್ತಿರ ಆರೈಕೆ ಕೆಲಸ ಇದೆ{a}. ಅದಕ್ಕಾಗಿ ನಿಮ್ಮ LifeCircle ನೋಂದಣಿ ಪೂರ್ಣಗೊಳಿಸಿ. YES ಎಂದು ಕಳುಹಿಸಿ, ಇಲ್ಲೇ ಸಹಾಯ ಮಾಡುತ್ತೇನೆ.",
    ta: "வணக்கம்{n}, உங்கள் அருகில் பராமரிப்பு வேலை உள்ளது{a}. அதற்கு உங்கள் LifeCircle பதிவை முடிக்கவும். YES என்று அனுப்புங்கள், இங்கேயே உதவுகிறேன்.",
  },
  POOL_CHECK: {
    en: "Hi{n}, are you still available for caregiving work? Reply YES, or tell me from which date you can start.",
    hi: "नमस्ते{n}, क्या आप अभी भी देखभाल के काम के लिए उपलब्ध हैं? YES लिखें, या बताएँ किस तारीख से शुरू कर सकती हैं।",
    te: "నమస్తే{n}, మీరు ఇంకా సంరక్షణ పనికి అందుబాటులో ఉన్నారా? YES అని పంపండి, లేదా ఏ తేదీ నుండి మొదలుపెట్టగలరో చెప్పండి.",
    kn: "ನಮಸ್ಕಾರ{n}, ನೀವು ಇನ್ನೂ ಆರೈಕೆ ಕೆಲಸಕ್ಕೆ ಲಭ್ಯವಿದ್ದೀರಾ? YES ಎಂದು ಕಳುಹಿಸಿ, ಅಥವಾ ಯಾವ ದಿನಾಂಕದಿಂದ ಶುರು ಮಾಡಬಹುದು ಎಂದು ತಿಳಿಸಿ.",
    ta: "வணக்கம்{n}, நீங்கள் இன்னும் பராமரிப்பு வேலைக்கு கிடைக்கிறீர்களா? YES என்று அனுப்புங்கள், அல்லது எந்த தேதியிலிருந்து தொடங்கலாம் என்று சொல்லுங்கள்.",
  },
};

export function nudgeText(kind: NudgeKind, lang: string | null | undefined, firstName: string | null | undefined, about?: string | null): string {
  const name = String(firstName || "").trim().replace(/[^\p{L}\p{M} .'-]/gu, "").slice(0, 30);
  // about: staff line for a Pool invite (e.g. "live-in elder care in Kondapur"); digits and ₹ removed so no amount slips in.
  const a = String(about || "").replace(/[₹\d]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
  return NUDGE[kind][isLang(lang) ? lang : "en"].replace("{n}", name ? ` ${name}` : "").replace("{a}", a ? ` (${a})` : "");
}

/** Env var holding the approved Meta template name for each kind. */
export const TEMPLATE_ENV: Record<NudgeKind, string> = {
  RESUME: "REG_AGENT_TPL_RESUME",
  DOC_FIX: "REG_AGENT_TPL_DOC_FIX",
  AGREEMENT: "REG_AGENT_TPL_AGREEMENT",
  POOL_INVITE: "REG_AGENT_TPL_POOL_INVITE",
  POOL_CHECK: "REG_AGENT_TPL_POOL_CHECK",
};

/**
 * The template language to send: the caregiver's language if that template is approved in it, else
 * English, else any approved language. null when the template is not approved / not supported at all.
 */
export function pickTemplate(
  templates: { name: string; language: string; status: string; supported: boolean }[],
  name: string,
  lang: string | null | undefined,
): string | null {
  const ok = templates.filter((t) => t.name === name && t.status === "APPROVED" && t.supported).map((t) => t.language);
  if (!ok.length) return null;
  const want = isLang(lang) ? lang : "en";
  return ok.find((l) => l === want) || ok.find((l) => l.startsWith(`${want}_`)) || ok.find((l) => l === "en" || l.startsWith("en_")) || ok[0];
}

// "STOP" (offered in the reminder template): reminders stop; the chat stays open.
export const isStopWord = (text: string | null | undefined) => /^\s*(stop|unsubscribe|stop reminders?)\s*[.!]*\s*$/i.test(String(text || ""));
const STOPPED: Record<Lang, string> = {
  en: "Okay, you will not get more reminders from us. You can write here any time to continue your registration.",
  hi: "ठीक है, अब आपको हमसे रिमाइंडर नहीं आएँगे। रजिस्ट्रेशन जारी रखने के लिए आप कभी भी यहाँ लिख सकते हैं।",
  te: "సరే, ఇకపై మీకు మా నుండి రిమైండర్లు రావు. మీ రిజిస్ట్రేషన్ కొనసాగించడానికి ఎప్పుడైనా ఇక్కడ రాయవచ్చు.",
  kn: "ಸರಿ, ಇನ್ನು ಮುಂದೆ ನಿಮಗೆ ನಮ್ಮಿಂದ ರಿಮೈಂಡರ್‌ಗಳು ಬರುವುದಿಲ್ಲ. ನಿಮ್ಮ ನೋಂದಣಿ ಮುಂದುವರಿಸಲು ಯಾವಾಗ ಬೇಕಾದರೂ ಇಲ್ಲಿ ಬರೆಯಬಹುದು.",
  ta: "சரி, இனி உங்களுக்கு எங்களிடமிருந்து நினைவூட்டல்கள் வராது. உங்கள் பதிவைத் தொடர எப்போது வேண்டுமானாலும் இங்கே எழுதலாம்.",
};
export const stoppedLine = (lang: string | null | undefined) => STOPPED[isLang(lang) ? lang : "en"];

// ── App chat (step 9) ────────────────────────────────────────────────────────────
/** REG_AGENT_APP_CHAT=1: a caregiver still registering who writes in the partner-app chat gets the registration agent. */
export const regAppChatOn = (v: string | undefined) => String(v || "").trim() === "1";

export interface AppChatMessage {
  id: number;
  direction: "inbound" | "outbound" | string;
  body: string | null;
  created_at?: string | null;
  attachment?: { id: number; kind: "IMAGE" | "PDF" | string; mime?: string | null } | null;
}

const APP_MARKERS = new Set(["[Photo]", "[PDF]", "[File]"]);

/**
 * hp-backend's app chat context (oldest first) as WhatsApp-shaped messages, NEWEST FIRST (as splitPending
 * wants), so the WhatsApp helpers work unchanged. A photo / PDF gets media_id "chat:<attachment id>".
 */
export function appChatToWa(oldestFirst: AppChatMessage[]): WaMessage[] {
  return [...(oldestFirst || [])].reverse().map((m) => {
    const att = m.attachment && Number(m.attachment.id) > 0 ? m.attachment : null;
    const body = String(m.body || "").trim();
    return {
      wamid: `app:${m.id}`,
      direction: m.direction,
      type: att ? (att.kind === "PDF" ? "document" : "image") : "text",
      text: att && APP_MARKERS.has(body) ? null : body || null,
      timestamp: String(m.created_at || ""),
      media: att ? { media_id: `chat:${Number(att.id)}`, mime_type: att.mime || null } : null,
    };
  });
}

/** "chat:12" → 12; anything else → null (never fetch an id the model made up). */
export function chatAttachmentId(mediaId: string): number | null {
  const m = /^chat:(\d{1,18})$/.exec(String(mediaId || ""));
  return m ? Number(m[1]) : null;
}
