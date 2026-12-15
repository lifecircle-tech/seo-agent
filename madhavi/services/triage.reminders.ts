// Support triage deadline chaser (hourly, madhavi/server.ts). Each hand-off has a deadline (sla_due_at); when it
// passes and no staff reply is seen in the chat, the hand-off is listed in its Slack channel: one message per
// channel per run. A hand-off staff did answer (or a chat that was closed) gets resolved_at and is not checked again.
// Reads the chats through the two backends; writes only resolved_at. Off unless TRIAGE_ENABLED=true.
import { logger } from "../utils/logger";
import { postToSlackChannel } from "../../MCPs/services/slack.service";
import { listOverdueHandoffs, updateTriageItem, type OverdueHandoffRow } from "../models/triage.model";
import { getChatState } from "./triage.backends";
import { staffReplied, buildReminders, pickForReminder, type TriageChannel } from "./triage.rules";
import { triageEnabled, dryRun } from "./triage.service";

export interface ReminderRun {
  checked: number;
  resolved: number;
  overdue: number;
  unreachable: number;
  posted: string[];
}

/** One pass of the chaser. Never throws. */
export async function runSlaReminders(now = new Date()): Promise<ReminderRun> {
  const run: ReminderRun = { checked: 0, resolved: 0, overdue: 0, unreachable: 0, posted: [] };
  if (!triageEnabled()) return run;
  try {
    const rows = await listOverdueHandoffs();
    // One chat look-up per conversation; one line per chat: its newest emergency, else its newest hand-off.
    const byChat = new Map<string, OverdueHandoffRow[]>();
    for (const r of rows) {
      const k = `${r.channel}#${r.conversation_ref}`;
      byChat.set(k, [...(byChat.get(k) || []), r]);
    }
    const overdue: OverdueHandoffRow[] = [];
    for (const items of byChat.values()) {
      const chat = await getChatState(items[0].channel as TriageChannel, items[0].conversation_ref);
      run.checked += items.length;
      if (!chat) { run.unreachable += items.length; continue; }
      const unanswered: OverdueHandoffRow[] = [];
      for (const it of items) {
        if (staffReplied(it, chat)) {
          await updateTriageItem(it.id, { resolved_at: now });
          run.resolved++;
        } else unanswered.push(it);
      }
      const pick = pickForReminder(unanswered);
      if (pick) overdue.push(pick);
    }
    run.overdue = overdue.length;
    for (const [purpose, text] of buildReminders(overdue, now, dryRun())) {
      const r = await postToSlackChannel(purpose, text, "posted");
      if (r.status === "ok") run.posted.push(purpose);
      else logger.error(`[triage] deadline reminder to ${purpose} failed: ${r.message}`);
    }
    logger.info(`[triage] deadline chaser: ${JSON.stringify(run)}`);
  } catch (err) {
    logger.error("[triage] deadline chaser failed:", err);
  }
  return run;
}
