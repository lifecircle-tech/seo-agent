// HTTP client for hp-backend's AI registration API (/internal/reg-agent, lifecircle-hp-backend
// app/routes/regAgent.routes.js). Madhavi never writes the LifeCircle DB itself: every save goes through
// these endpoints, which use the same validators, duplicate and blacklist checks as the partner app.
//
// Env: REG_AGENT_HP_URL (else TRIAGE_HP_URL, e.g. http://127.0.0.1:4000) and REG_AGENT_TOKEN (the same
// value as hp-backend's REG_AGENT_TOKEN). Calls never throw: { ok, status, data }.
import { logger } from "../utils/logger";

const TIMEOUT_MS = 20000;
// Document checks run a vision model on hp-backend: give them longer.
const DOC_TIMEOUT_MS = 90000;

export interface RegCall<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
}

/** hp-backend's error body: cg_message is the only text that is safe to show the caregiver. */
export interface RegError {
  error?: string;
  message?: string;
  cg_message?: string;
  handoff?: string;
  errors?: { field?: string; message?: string }[];
}

/** One message due from hp-backend's /nudges/due. */
export interface ContactDue {
  kind: "CONTACT_TEMPLATE" | "CG_RELAY_CODE";
  contact_id: number;
  /** CONTACT_TEMPLATE: the contact's phone; CG_RELAY_CODE: the caregiver's. */
  phone: string;
  cg_first_name?: string;
  contact_kind?: "REFERENCE" | "FAMILY";
  conversation_id?: number;
  lang?: string | null;
  contact_first_name?: string;
}

export interface DueNudge {
  conversation_id: number;
  phone: string; // 91 + 10 digits = the WhatsApp chat id
  lang: string | null;
  first_name: string | null;
  kind: "RESUME" | "DOC_FIX" | "AGREEMENT" | "EXHAUSTED" | "POOL_INVITE" | "POOL_CHECK";
  nudge_no?: number;
  reject_ids?: number[];
  /** POOL_INVITE: short staff line about the work (no pay). */
  about?: string | null;
}

const base = () => (process.env.REG_AGENT_HP_URL || process.env.TRIAGE_HP_URL || "").replace(/\/+$/, "");

export const regBackendConfigured = () => !!(base() && process.env.REG_AGENT_TOKEN);

async function call<T = any>(path: string, method: "GET" | "POST", body?: unknown, timeoutMs = TIMEOUT_MS): Promise<RegCall<T>> {
  const token = process.env.REG_AGENT_TOKEN;
  if (!base() || !token) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(`${base()}/internal/reg-agent${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data: any = null;
    try { data = await res.json(); } catch { data = null; }
    return { ok: res.ok, status: res.status, data };
  } catch (err: any) {
    // Path only: it carries the conversation id, never a phone or a document.
    logger.error(`[reg-agent backend] ${method} ${path.replace(/\?.*$/, "")} failed: ${err?.name || "error"}`);
    return { ok: false, status: 0, data: null };
  }
}

const id = (n: number) => `/${encodeURIComponent(String(n))}`;

export const regApi = {
  route: (phone: string, text?: string | null) =>
    call<{ route: boolean; reason: string; conversation_id: number | null; bot_paused?: boolean }>("/route", "POST", { phone, text: text ?? null }),
  // Reference / family confirmation (D22; hp-backend REG_AGENT_CONTACT_CONFIRM=1)
  contactInbound: (phone: string, text: string) => call<{ handled: boolean; reply?: string }>("/contact/inbound", "POST", { phone, text }),
  contactsDue: (limit = 50) => call<{ ok: true; items: ContactDue[] }>("/contacts/due", "POST", { limit }),
  contactSent: (contactId: number, kind: "CONTACT_TEMPLATE" | "CG_RELAY_CODE", external_msg_id?: string | null) =>
    call(`/contacts/${encodeURIComponent(String(contactId))}/sent`, "POST", { kind, external_msg_id: external_msg_id ?? null }),
  addContact: (conv: number, c: { kind: "REFERENCE" | "FAMILY"; name: string; phone: string; relation: string; uses_whatsapp: "YES" | "NO" | "UNSURE"; works_at_lc?: boolean }) =>
    call(`${id(conv)}/contacts`, "POST", c),
  contactOtp: (conv: number, code: string) => call(`${id(conv)}/contacts/otp`, "POST", { code }),
  options: () => call<{ ok: true; options: Record<string, unknown> }>("/options", "GET"),
  /** Published Registration Guide as prompt text; text is "" until one is published on the Guide screen. */
  guide: () => call<{ ok: true; version_label: string | null; text: string }>("/guide", "GET"),
  start: (phone: string, channel: "WHATSAPP" | "APPCHAT", appThreadId?: number | null) =>
    call("/start", "POST", { phone, channel, ...(appThreadId ? { app_thread_id: appThreadId } : {}) }),
  inbound: (conv: number, m: { kind: "TEXT" | "MEDIA" | "LOCATION" | "VOICE"; text: string | null; external_msg_id: string | null }) =>
    call<{ ok: true; duplicate: boolean }>(`${id(conv)}/inbound`, "POST", m),
  outbound: (conv: number, m: { preview: string; lang?: string | null; external_msg_id?: string | null; model?: string | null; tokens_in?: number; tokens_out?: number }) =>
    call(`${id(conv)}/outbound`, "POST", m),
  snapshot: (conv: number) => call(`${id(conv)}/snapshot`, "GET"),
  consent: (conv: number, c: { kind: "NOTICE" | "DECLARATION"; text: string; text_version: string; lang?: string | null; reply_text?: string | null; external_msg_id?: string | null }) =>
    call(`${id(conv)}/consent`, "POST", c),
  docCheck: (conv: number, d: { doc_type_id: number; file_base64: string; mime_type: string; external_msg_id?: string | null }) =>
    call(`${id(conv)}/doc-check`, "POST", d, DOC_TIMEOUT_MS),
  profile: (conv: number, p: { name: string; dob: string; genderid: number; aadhaar: string }) => call(`${id(conv)}/profile`, "POST", p),
  fields: (conv: number, f: { fields?: Record<string, unknown>; languages?: number[]; qualifications?: { id: number; comment?: string }[] }) =>
    call(`${id(conv)}/fields`, "POST", f),
  skip: (conv: number, keys: string[]) => call(`${id(conv)}/skip`, "POST", { keys }),
  preferences: (conv: number, p: { shifts?: number[]; locations?: { lat: number; long: number; area: string; name?: string }[]; skills?: { id: number; experience?: number; preferred?: boolean }[] }) =>
    call(`${id(conv)}/preferences`, "POST", p),
  reference: (conv: number, r: { name: string; number: string; relation: string; works_at_lc?: boolean }) => call(`${id(conv)}/references`, "POST", r),
  bank: (conv: number, b: { account_number: string; ifsc: string; holder_name: string; bank_name: string }) => call(`${id(conv)}/bank`, "POST", b),
  submit: (conv: number, s: { declaration_text: string; declaration_version: string; reply_text: string; lang?: string | null; external_msg_id?: string | null }) =>
    call(`${id(conv)}/submit`, "POST", s),
  status: (conv: number) => call(`${id(conv)}/status`, "GET"),
  // Fast verification (D24; hp-backend REG_AGENT_FAST_VERIFY=1)
  verifyAgree: (conv: number, a: { text: string; text_version: string; reply_text: string; lang?: string | null; external_msg_id?: string | null }) =>
    call(`${id(conv)}/verify/agree`, "POST", a),
  digilockerLink: (conv: number) => call<{ ok: true; url?: string; already?: boolean; tries?: number; fallback_allowed?: boolean }>(`${id(conv)}/verify/digilocker`, "POST", {}),
  digilockerStatus: (conv: number) => call(`${id(conv)}/verify/digilocker`, "GET", undefined, DOC_TIMEOUT_MS),
  digilockerFallback: (conv: number, reason: string) => call(`${id(conv)}/verify/digilocker/fallback`, "POST", { reason }),
  panLookup: (conv: number) => call(`${id(conv)}/verify/pan/lookup`, "POST", {}, DOC_TIMEOUT_MS),
  panConfirm: (conv: number, p: { yes?: boolean; pan?: string }) => call(`${id(conv)}/verify/pan/confirm`, "POST", p, DOC_TIMEOUT_MS),
  verifyBank: (conv: number, b: { account_number: string; ifsc: string }) => call(`${id(conv)}/verify/bank`, "POST", b, DOC_TIMEOUT_MS),
  agreement: (conv: number, lang?: string | null) => call(`${id(conv)}/agreement${lang ? `?lang=${encodeURIComponent(lang)}` : ""}`, "GET"),
  agreementLink: (conv: number, lang?: string | null) => call(`${id(conv)}/agreement/link`, "POST", { lang: lang ?? null }),
  handoff: (conv: number, reason: string, note?: string | null) => call(`${id(conv)}/handoff`, "POST", { reason, note: note ?? null }),
  close: (conv: number, reason: "NOT_APPLICANT" | "NOT_INTERESTED") => call(`${id(conv)}/close`, "POST", { reason }),
  // D23 freelancer Pool.
  poolCities: () => call<{ ok: true; cities: { branch_id: number; city: string }[] }>("/pool/cities", "GET"),
  poolJoin: (conv: number, p: { name: string; dob: string; genderid: number; aadhaar: string; branch_id: number; available_from?: string | null }) =>
    call(`${id(conv)}/pool`, "POST", p),
  poolRegister: (conv: number) => call(`${id(conv)}/pool/register`, "POST", {}),
  poolDecline: (conv: number) => call(`${id(conv)}/pool/decline`, "POST", {}),
  poolCheckAnswer: (conv: number, a: { answer: "AVAILABLE" | "NOT_NOW"; available_from?: string | null }) => call(`${id(conv)}/pool/check-answer`, "POST", a),
  nudgesDue: (limit = 50) => call<{ ok: true; quiet_hours?: boolean; seeded?: number; items: DueNudge[] }>("/nudges/due", "POST", { limit }),
  nudged: (conv: number, n: { kind: string; via: "TEMPLATE" | "TEXT"; template?: string | null; text?: string | null; reject_ids?: number[]; external_msg_id?: string | null }) =>
    call(`${id(conv)}/nudged`, "POST", n),
};
