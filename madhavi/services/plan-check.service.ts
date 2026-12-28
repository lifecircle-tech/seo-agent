// Care plan check (hp-backend app/pcp-outreach, plan R3): Madhavi asks the caregiver on duty 2–3
// questions about the patient's care plan, one at a time, grades the answers and posts them back.
// hp-backend owns the checks, the questions and every side effect; this file only fetches and reports.
//
// Env:
//   PLAN_CHECK_ENABLED=true     cron + reply routing on (default off)
//   PLAN_CHECK_SEND=on          really message caregivers; anything else = dry run (logs what it would ask)
//   MADHAVI_OUTREACH_TOKEN      Bearer for hp-backend /internal/pcp-outreach (same value as there)
//   TRIAGE_HP_URL               hp-backend base URL (already used by support triage)
// Family (client) checks need a Meta template whose body the business supplies; until then
// hp-backend keeps them off (pcp_outreach_client_enabled = 0) and nothing here sends them.
import { logger } from "../utils/logger";
import { getCMChatByHpUniqueId, toWaChatId, upsertCMChat } from "./lc-cm-conversation.service";

const TIMEOUT_MS = 15000;

export const planCheckEnabled = () => process.env.PLAN_CHECK_ENABLED === "true";
export const planCheckSendOn = () => ["on", "true", "1", "live"].includes(String(process.env.PLAN_CHECK_SEND || "").toLowerCase());

export interface PlanCheckItem {
  item_id: number;
  kind: string;
  label: string;
  high_risk: boolean;
  question: string;
  facts: any;
  grade: string | null;
}
export interface PlanCheck {
  id: number;
  audience: "caregiver" | "client";
  trigger: string;
  status: string;
  patient_first_name: string | null;
  care_manager_first_name: string | null;
  hp_unique_id: string | null;
  contact_first_name: string | null;
  phone: string | null;
  languages: string | null;
  chat_id: string | null;
  is_recheck: boolean;
  items: PlanCheckItem[];
}

interface CallResult<T = any> { ok: boolean; status: number; data: T | null }

async function hp<T = any>(path: string, method: "GET" | "POST", body?: unknown): Promise<CallResult<T>> {
  const base = process.env.TRIAGE_HP_URL;
  const token = process.env.MADHAVI_OUTREACH_TOKEN;
  if (!base || !token) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/internal/pcp-outreach${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let data: any = null;
    try { data = await res.json(); } catch { data = null; }
    return { ok: res.ok, status: res.status, data };
  } catch (err: any) {
    logger.error(`[plan check] ${method} ${path} failed: ${err?.name || "error"}`);
    return { ok: false, status: 0, data: null };
  }
}

export async function getDuePlanChecks(limit = 10) {
  const r = await hp<{ send: PlanCheck[]; reminders: PlanCheck[]; held?: string }>(`/due?limit=${limit}`, "GET");
  return r.ok && r.data ? r.data : { send: [], reminders: [], held: `hp-backend unreachable (${r.status})` };
}

/** The caregiver's open check (asked, or due to ask), or null. */
export async function getOpenPlanCheck(hp_unique_id: number | string, phone?: string): Promise<PlanCheck | null> {
  const q = new URLSearchParams({ hp_unique_id: String(hp_unique_id || ""), phone: String(phone || "") });
  const r = await hp<PlanCheck>(`/open?${q}`, "GET");
  return r.ok ? r.data : null;
}

export const markPlanCheckSent = (id: number, chat_id: string | null) => hp(`/${id}/sent`, "POST", { chat_id });
export const markPlanCheckReminded = (id: number) => hp(`/${id}/reminded`, "POST", {});
export const submitPlanCheckResult = (id: number, body: unknown) => hp(`/${id}/result`, "POST", body);
export const markPlanCheckNotReached = (id: number, reason: string) => hp(`/${id}/not-reached`, "POST", { reason });

// USD per million tokens. Cache writes are 1-hour (the orchestrator's cache_control ttl). Unknown model:
// no cost is sent and hp-backend prices it with its own table.
const PRICES: Record<string, { input: number; output: number; cache_read: number; cache_write: number }> = {
  "claude-haiku-4-5": { input: 1, output: 5, cache_read: 0.1, cache_write: 2 },
};

/** One LLM call of the care-plan-check agent → the one AI review budget (pcp_llm_call, purpose outreach). */
export async function logPlanCheckSpend(response: any, startedAt: number, check_id?: number | null) {
  const u = response?.usage || {};
  const model = String(response?.model || "");
  const p = Object.entries(PRICES).find(([k]) => model.startsWith(k))?.[1];
  const cost = p
    ? ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output
      + (u.cache_read_input_tokens || 0) * p.cache_read + (u.cache_creation_input_tokens || 0) * p.cache_write) / 1e6
    : undefined;
  await hp("/ai-spend", "POST", {
    check_id: check_id ?? null, model, request_id: response?.id ?? null,
    input_tokens: u.input_tokens ?? null, output_tokens: u.output_tokens ?? null,
    cache_read: u.cache_read_input_tokens ?? null, cache_write: u.cache_creation_input_tokens ?? null,
    cost_usd: cost, latency_ms: Date.now() - startedAt, ok: true,
  });
}

async function chatIdFor(check: PlanCheck): Promise<string | null> {
  if (check.hp_unique_id) {
    const chat = await getCMChatByHpUniqueId(Number(check.hp_unique_id)).catch(() => null);
    if (chat?.wa_chat_id) return chat.wa_chat_id;
  }
  return check.phone ? toWaChatId(check.phone) : null;
}

type Runner = (chat_id: string, agent_key: string, trigger: "care_plan_check" | "care_plan_check_reminder") => Promise<boolean>;

/**
 * Cron tick: start the agent for each due caregiver check, and the 24 h reminder for each check
 * asked a day ago. One caregiver at a time (runScheduled skips a chat already running).
 * Dry run (PLAN_CHECK_SEND not on): logs the questions, sends nothing, changes nothing.
 */
export async function runPlanChecks(runScheduled: Runner) {
  if (!planCheckEnabled()) return;
  const due = await getDuePlanChecks();
  if (due.held) { logger.log(`Plan check: held — ${due.held}`); return; }
  let started = 0;
  let reminded = 0;
  for (const c of due.send.filter((x) => x.audience === "caregiver")) {
    const chat_id = await chatIdFor(c);
    if (!chat_id) { await markPlanCheckNotReached(c.id, "No WhatsApp chat or phone for the caregiver"); continue; }
    if (!planCheckSendOn()) {
      logger.log(`Plan check DRY RUN #${c.id} → chat ${chat_id} (${c.trigger}): ${c.items.map((i) => i.question).join(" | ")}`);
      continue;
    }
    // A caregiver who never chatted with Madhavi has no chat row yet; the orchestrator finds the
    // caregiver by it, so link it first (the same row the orchestrator writes after any send).
    if (c.hp_unique_id && !(await getCMChatByHpUniqueId(Number(c.hp_unique_id)).catch(() => null))) {
      await upsertCMChat({ cg_id: Number(c.hp_unique_id), wa_chat_id: chat_id });
    }
    if (await runScheduled(chat_id, "care_plan_check", "care_plan_check")) started++;
  }
  for (const c of due.reminders) {
    const chat_id = c.chat_id || (await chatIdFor(c));
    if (!chat_id) continue;
    if (!planCheckSendOn()) { logger.log(`Plan check DRY RUN reminder #${c.id} → chat ${chat_id}`); continue; }
    if (await runScheduled(chat_id, "care_plan_check", "care_plan_check_reminder")) reminded++;
  }
  logger.log(`Plan check: started ${started}, reminded ${reminded} (due ${due.send.length}, reminders ${due.reminders.length})`);
}

/**
 * Incoming caregiver message: when they have a check that was asked and not finished, the
 * care-plan-check agent answers (it also hands anything else to the team). Else → null and the
 * normal multi-agent router decides.
 */
export async function planCheckAgentFor(hp_unique_id: number, phone: string): Promise<string | null> {
  if (!planCheckEnabled() || !planCheckSendOn()) return null;
  const open = await getOpenPlanCheck(hp_unique_id, phone);
  return open && ["sent", "reminded"].includes(open.status) ? "care_plan_check" : null;
}
