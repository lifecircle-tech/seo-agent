// AI coach for caregivers (hp-backend app/coach, risk framework phase 5): Madhavi sends each enrolled
// caregiver at most one short session a day — a settle-in check, or a lesson on this patient's device /
// task / condition followed by a 3–5 question quiz — and posts the answers back. hp-backend owns who is
// coached, the approved lessons, quiz grading, competency, signals and every side effect; this file
// only fetches and reports.
//
// Env:
//   COACH_ENABLED=true        cron + reply routing on (default off)
//   COACH_SEND=on             really message caregivers; anything else = dry run (logs what it would send)
//   MADHAVI_OUTREACH_TOKEN    Bearer for hp-backend /internal/coach (same value as there; shared with the plan check)
//   TRIAGE_HP_URL             hp-backend base URL (already used by support triage)
import { logger } from "../utils/logger";
import { getCMChatByHpUniqueId, toWaChatId, upsertCMChat } from "./lc-cm-conversation.service";

const TIMEOUT_MS = 15000;

export const coachEnabled = () => process.env.COACH_ENABLED === "true";
export const coachSendOn = () => ["on", "true", "1", "live"].includes(String(process.env.COACH_SEND || "").toLowerCase());

export interface CoachQuestion { index: number; question: string; options: string[]; right_option: number; explain: string }
export interface CoachSession {
  id: number;
  kind: "checkin" | "lesson";
  status: string;
  session_day: string | null;
  day_index: number | null;
  reasons: string[];
  new_caregiver: boolean;
  hp_unique_id: string;
  caregiver_first_name: string | null;
  phone: string | null;
  languages: string | null;
  patient_first_name: string | null;
  care_manager_first_name: string | null;
  chat_id: string | null;
  lesson?: { topic: string; title: string; body: string; attempt: number; retry: boolean; questions: CoachQuestion[]; pass_needed: number } | null;
}

interface CallResult<T = any> { ok: boolean; status: number; data: T | null }

async function hp<T = any>(path: string, method: "GET" | "POST", body?: unknown): Promise<CallResult<T>> {
  const base = process.env.TRIAGE_HP_URL;
  const token = process.env.MADHAVI_OUTREACH_TOKEN;
  if (!base || !token) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/internal/coach${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let data: any = null;
    try { data = await res.json(); } catch { data = null; }
    return { ok: res.ok, status: res.status, data };
  } catch (err: any) {
    logger.error(`[coach] ${method} ${path} failed: ${err?.name || "error"}`);
    return { ok: false, status: 0, data: null };
  }
}

export async function getDueCoachSessions(limit = 20) {
  const r = await hp<{ send: CoachSession[]; held?: string }>(`/due?limit=${limit}`, "GET");
  return r.ok && r.data ? r.data : { send: [], held: `hp-backend unreachable (${r.status})` };
}

/** The caregiver's session of today that was sent and not finished, or null. */
export async function getOpenCoachSession(hp_unique_id: number | string, phone?: string): Promise<CoachSession | null> {
  const q = new URLSearchParams({ hp_unique_id: String(hp_unique_id || ""), phone: String(phone || "") });
  const r = await hp<CoachSession>(`/open?${q}`, "GET");
  return r.ok ? r.data : null;
}

export const getCoachSession = (id: number) => hp<CoachSession>(`/sessions/${id}`, "GET");
export const markCoachSent = (id: number, chat_id: string | null) => hp(`/sessions/${id}/sent`, "POST", { chat_id });
export const submitCoachQuiz = (id: number, body: unknown) => hp(`/sessions/${id}/quiz`, "POST", body);
export const submitCoachCheckin = (id: number, body: unknown) => hp(`/sessions/${id}/checkin`, "POST", body);
export const markCoachNotReached = (id: number, reason: string) => hp(`/sessions/${id}/not-reached`, "POST", { reason });
export const reportCoachSignal = (body: unknown) => hp("/signal", "POST", body);

// USD per million tokens (as plan-check.service). Unknown model: hp-backend prices it.
const PRICES: Record<string, { input: number; output: number; cache_read: number; cache_write: number }> = {
  "claude-haiku-4-5": { input: 1, output: 5, cache_read: 0.1, cache_write: 2 },
};

/** One LLM call of the caregiver-coach agent → the one AI review budget (pcp_llm_call, purpose coach). */
export async function logCoachSpend(response: any, startedAt: number) {
  const u = response?.usage || {};
  const model = String(response?.model || "");
  const p = Object.entries(PRICES).find(([k]) => model.startsWith(k))?.[1];
  const cost = p
    ? ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output
      + (u.cache_read_input_tokens || 0) * p.cache_read + (u.cache_creation_input_tokens || 0) * p.cache_write) / 1e6
    : undefined;
  await hp("/ai-spend", "POST", {
    model, request_id: response?.id ?? null,
    input_tokens: u.input_tokens ?? null, output_tokens: u.output_tokens ?? null,
    cache_read: u.cache_read_input_tokens ?? null, cache_write: u.cache_creation_input_tokens ?? null,
    cost_usd: cost, latency_ms: Date.now() - startedAt, ok: true,
  });
}

async function chatIdFor(s: CoachSession): Promise<string | null> {
  if (s.hp_unique_id) {
    const chat = await getCMChatByHpUniqueId(Number(s.hp_unique_id)).catch(() => null);
    if (chat?.wa_chat_id) return chat.wa_chat_id;
  }
  return s.phone ? toWaChatId(s.phone) : null;
}

type Runner = (chat_id: string, agent_key: string, trigger: "caregiver_coach") => Promise<boolean>;

/**
 * Cron tick: start the caregiver_coach agent for each session due now. One caregiver at a time
 * (runScheduled skips a chat already running). Dry run (COACH_SEND not on): logs, sends nothing,
 * changes nothing.
 */
export async function runCoachSessions(runScheduled: Runner) {
  if (!coachEnabled()) return;
  const due = await getDueCoachSessions();
  if (due.held) { logger.log(`Coach: held — ${due.held}`); return; }
  let started = 0;
  for (const s of due.send) {
    const chat_id = await chatIdFor(s);
    if (!chat_id) { await markCoachNotReached(s.id, "No WhatsApp chat or phone for the caregiver"); continue; }
    if (!coachSendOn()) {
      logger.log(`Coach DRY RUN #${s.id} → chat ${chat_id}: ${s.kind}${s.lesson ? ` "${s.lesson.topic}" (attempt ${s.lesson.attempt}, ${s.lesson.questions.length} questions)` : ""} [${s.reasons.join(", ")}]`);
      continue;
    }
    if (s.hp_unique_id && !(await getCMChatByHpUniqueId(Number(s.hp_unique_id)).catch(() => null))) {
      await upsertCMChat({ cg_id: Number(s.hp_unique_id), wa_chat_id: chat_id });
    }
    if (await runScheduled(chat_id, "caregiver_coach", "caregiver_coach")) started++;
  }
  logger.log(`Coach: started ${started} (due ${due.send.length})`);
}

/**
 * Incoming caregiver message: when today's coach session was sent and not finished, the coach agent
 * answers (it hands anything else to the team). Else → null and the next router decides.
 */
export async function coachAgentFor(hp_unique_id: number, phone: string): Promise<string | null> {
  if (!coachEnabled() || !coachSendOn()) return null;
  const open = await getOpenCoachSession(hp_unique_id, phone);
  return open && open.status === "sent" ? "caregiver_coach" : null;
}
