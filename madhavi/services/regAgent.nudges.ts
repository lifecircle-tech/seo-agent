// AI registration agent: nudges (plan D18) and companion messages (D16), sent by Madhavi's cron.
// hp-backend decides what is due (/internal/reg-agent/nudges/due: silent registrations at 1, 3 and 7 days,
// rejected documents, agreement ready, app registrants seeded from the app); Madhavi sends each one and
// reports it (/nudged). After the last reminder the chat goes to a recruiter (NUDGES_EXHAUSTED).
//
// Inside WhatsApp's 24-hour window a fixed text in the caregiver's language is sent; outside it, only an
// approved Meta template can be sent: REG_AGENT_TPL_RESUME / REG_AGENT_TPL_DOC_FIX / REG_AGENT_TPL_AGREEMENT
// (template names; parameter {{1}} = first name). Without an approved template the nudge waits (logged).
import { whatsapp } from "../../whatsapp/client";
import { logger } from "../utils/logger";
import { regApi, type DueNudge, type ContactDue } from "./regAgent.backend";
import { nudgeText, pickTemplate, inQuietHours, relayLine, TEMPLATE_ENV, type NudgeKind } from "./regAgent.rules";

type Templates = Awaited<ReturnType<typeof whatsapp.listTemplates>>;

/** Sends one due item. Returns what happened, for the run summary. Never throws. */
export async function sendNudge(item: DueNudge, templates: Templates | null): Promise<"sent" | "handoff" | "waiting" | "failed"> {
  const conv = item.conversation_id;
  const chat_id = String(item.phone || "").replace(/\D/g, "");
  if (!/^91\d{10}$/.test(chat_id)) return "failed";
  try {
    if (item.kind === "EXHAUSTED") {
      await regApi.handoff(conv, "NUDGES_EXHAUSTED", "Silent after all registration reminders.");
      return "handoff";
    }
    const kind = item.kind as NudgeKind;
    const open = await whatsapp.getChat(chat_id).then((c) => !!c.session_open, () => false);
    let sent: { wamid: string } | null = null;
    let via: "TEXT" | "TEMPLATE" = "TEXT";
    let template: string | null = null;
    const text = nudgeText(kind, item.lang, item.first_name, item.about ?? null);
    if (open) {
      sent = await whatsapp.sendText(chat_id, text);
    } else {
      const name = process.env[TEMPLATE_ENV[kind]] || "";
      const language = name && templates ? pickTemplate(templates, name, item.lang) : null;
      if (!name || !language) {
        logger.warn(`[reg-agent] nudge ${kind} for conv ${conv} waits: no approved template (${TEMPLATE_ENV[kind]})`);
        return "waiting";
      }
      const tpl = templates!.find((t) => t.name === name && t.language === language);
      const wantsName = !!tpl?.parameters?.some((p) => p.component === "body" && p.key === "1");
      sent = await whatsapp.sendTemplate(chat_id, { name, language, ...(wantsName ? { parameters: { "1": item.first_name || "there" } } : {}) });
      via = "TEMPLATE";
      template = `${name}/${language}`;
    }
    await regApi.nudged(conv, { kind, via, template, text: via === "TEXT" ? text : null, reject_ids: item.reject_ids, external_msg_id: sent?.wamid ?? null });
    return "sent";
  } catch (err: any) {
    logger.error(`[reg-agent] nudge ${item.kind} for conv ${conv} failed: ${err?.code || err?.status || err?.name || "error"}`);
    return "failed";
  }
}

/**
 * D22 follow-ups Madhavi sends (hp-backend places the AI calls and SMS itself):
 *   CONTACT_TEMPLATE  12h after an unused link: template REG_AGENT_TPL_REF_CONFIRM (lc_ref_confirm, buttons Yes / No,
 *                     {{1}} = the caregiver's first name) to the reference / family member. A button tap comes back
 *                     to the contact flow (hp-backend /route says CONTACT).
 *   CG_RELAY_CODE     the person got an SMS code: ask the caregiver to type it (text, only inside the 24h window).
 */
export async function sendContactItem(item: ContactDue, templates: Templates | null): Promise<"sent" | "waiting" | "failed"> {
  const chat_id = String(item.phone || "").replace(/\D/g, "");
  if (!/^91\d{10}$/.test(chat_id)) return "failed";
  try {
    if (item.kind === "CONTACT_TEMPLATE") {
      const name = process.env.REG_AGENT_TPL_REF_CONFIRM || "";
      const language = name && templates ? pickTemplate(templates, name, "en") : null;
      if (!name || !language) {
        logger.warn(`[reg-contact] template for contact ${item.contact_id} waits: no approved template (REG_AGENT_TPL_REF_CONFIRM)`);
        return "waiting";
      }
      const sent = await whatsapp.sendTemplate(chat_id, { name, language, parameters: { "1": item.cg_first_name || "the caregiver" } });
      await regApi.contactSent(item.contact_id, "CONTACT_TEMPLATE", sent?.wamid ?? null);
      return "sent";
    }
    const open = await whatsapp.getChat(chat_id).then((c) => !!c.session_open, () => false);
    if (!open) return "waiting"; // asked in the chat the next time she writes (the checklist note says so)
    const sent = await whatsapp.sendText(chat_id, relayLine(item.lang, item.contact_first_name || ""));
    await regApi.contactSent(item.contact_id, "CG_RELAY_CODE", sent?.wamid ?? null);
    if (item.conversation_id) await regApi.outbound(item.conversation_id, { preview: relayLine(item.lang, item.contact_first_name || ""), lang: item.lang ?? null, external_msg_id: sent?.wamid ?? null });
    return "sent";
  } catch (err: any) {
    logger.error(`[reg-contact] ${item.kind} for contact ${item.contact_id} failed: ${err?.code || err?.status || err?.name || "error"}`);
    return "failed";
  }
}

async function runContactFollowups(runInChatQueue: (chat_id: string, job: () => Promise<any>) => Promise<boolean>, templates: Templates | null) {
  const due = await regApi.contactsDue(50);
  if (!due.ok || !due.data) return;
  const items = due.data.items || [];
  if (!items.length) return;
  const counts: Record<string, number> = {};
  for (const item of items) {
    let outcome = "busy";
    await runInChatQueue(String(item.phone), async () => { outcome = await sendContactItem(item, templates); });
    counts[outcome] = (counts[outcome] || 0) + 1;
  }
  logger.log(`[reg-contact] follow-ups: ${items.length} due, ${JSON.stringify(counts)}`);
}

/**
 * One cron cycle. `runInChatQueue` runs a job in the chat's queue (server.ts runScheduledAgent), so a nudge
 * never goes out while the agent is answering that caregiver; it returns false when the chat is busy.
 */
export async function runRegNudges(runInChatQueue: (chat_id: string, job: () => Promise<any>) => Promise<boolean>) {
  if (inQuietHours(new Date())) return;
  await runContactFollowups(runInChatQueue, await whatsapp.listTemplates().catch(() => null)).catch((err) => {
    logger.error(`[reg-contact] follow-ups failed: ${err?.message || err}`);
  });
  const due = await regApi.nudgesDue(50);
  if (!due.ok || !due.data) {
    logger.error(`[reg-agent] nudges/due failed (${due.status})`);
    return;
  }
  const items = due.data.items || [];
  if (!items.length) {
    if (due.data.seeded) logger.log(`[reg-agent] nudges: ${due.data.seeded} app registrant(s) added, nothing due yet`);
    return;
  }
  const templates = await whatsapp.listTemplates().catch(() => null);
  const counts: Record<string, number> = {};
  for (const item of items) {
    let outcome = "busy";
    await runInChatQueue(String(item.phone), async () => { outcome = await sendNudge(item, templates); });
    counts[outcome] = (counts[outcome] || 0) + 1;
  }
  logger.log(`[reg-agent] nudges: ${items.length} due, ${JSON.stringify(counts)}${due.data.seeded ? `, ${due.data.seeded} app registrant(s) added` : ""}`);
}
