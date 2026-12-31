import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  getOpenCoachSession,
  getCoachSession,
  markCoachSent,
  submitCoachQuiz,
  submitCoachCheckin,
  reportCoachSignal,
} from "../../madhavi/services/coach.service.js";
import { logger } from "../../madhavi/utils/logger.js";

// AI coach for caregivers (hp-backend app/coach, risk phase 5). Used only by the 'caregiver_coach'
// agent: read today's session, record that it was sent, post the quiz answers / the settle-in answer,
// and report what the caregiver said about leaving, payment, safety or settling in. hp-backend grades
// the quiz and decides every side effect (competency, risk score, CM alert).

type Result = { status: "ok" | "error"; message: string; data?: any };
const out = (r: Result) => ({
  content: [{ type: "text" as const, text: JSON.stringify(r) }],
  structuredContent: r,
  isError: r.status === "error",
});
const resultSchema = z.object({ status: z.enum(["ok", "error"]), message: z.string(), data: z.any().optional() });

export function registerCaregiverCoach(server: McpServer) {
  server.registerTool(
    "get_coach_session",
    {
      title: "Get Coach Session",
      description:
        "Today's coach session of the caregiver: kind 'checkin' (settle-in check) or 'lesson' (lesson text + quiz questions with options, the right option and why — never reveal the right option before they answer). Pass session_id when you have it, else cg_id finds the session that was sent today. Returns status 'error' when there is none.",
      inputSchema: {
        cg_id: z.number().optional().describe("cg_id (hp_unique_id) of the caregiver from CAREGIVER INFO"),
        session_id: z.number().optional(),
      },
      outputSchema: resultSchema,
    },
    async ({ cg_id, session_id }) => {
      try {
        const s = session_id ? (await getCoachSession(session_id)).data : cg_id ? await getOpenCoachSession(cg_id) : null;
        if (!s) return out({ status: "error", message: "No coach session for this caregiver today. Do not start a lesson or quiz." });
        return out({ status: "ok", message: `Session #${s.id}, ${s.kind}, status ${s.status}`, data: s });
      } catch (err: any) {
        logger.error("[get_coach_session]", err);
        return out({ status: "error", message: "Could not read the coach session." });
      }
    },
  );

  server.registerTool(
    "mark_coach_sent",
    {
      title: "Mark Coach Session Sent",
      description: "Call once, right after the FIRST message of a session with status 'queued' was really sent.",
      inputSchema: { session_id: z.number(), chat_id: z.string().optional().describe("The WhatsApp chat id") },
      outputSchema: resultSchema,
    },
    async ({ session_id, chat_id }) => {
      const r = await markCoachSent(session_id, chat_id ?? null);
      return out(r.ok ? { status: "ok", message: "Recorded as sent." } : { status: "error", message: `Not recorded (${r.status}). Do not send it again.` });
    },
  );

  server.registerTool(
    "submit_coach_quiz",
    {
      title: "Submit Coach Quiz",
      description:
        "Call ONCE when every quiz question was answered (or the caregiver clearly cannot answer one: chosen = null). One entry per question index: the option they chose (0-based, as you understood their reply — a number, a letter or words) and their reply in their own words. hp-backend grades it and says passed / retry / training_failed.",
      inputSchema: {
        session_id: z.number(),
        answers: z.array(z.object({
          index: z.number().int().min(0).max(4),
          chosen: z.number().int().min(0).max(3).nullable(),
          answer_text: z.string().max(500).optional(),
        })).min(1).max(5),
        summary: z.string().max(500).describe("One line in English for the Care Manager, e.g. 'PEG feeding: knew positioning and flushing; unsure when to stop a feed, explained.'"),
      },
      outputSchema: resultSchema,
    },
    async ({ session_id, answers, summary }) => {
      const r = await submitCoachQuiz(session_id, { answers, summary });
      if (!r.ok) return out({ status: "error", message: `Quiz not saved (${r.status}). Report it with 'ask_missing_in_slack'.` });
      return out({ status: "ok", message: r.data?.passed ? "Passed." : r.data?.training_failed ? "Not passed — no more retries." : "Not passed — retried another day.", data: r.data });
    },
  );

  server.registerTool(
    "submit_coach_checkin",
    {
      title: "Submit Coach Settle-in Check",
      description:
        "Call ONCE at the end of a settle-in check: settled = yes | no | unclear, and a one-line English summary for the Care Manager (food, rest place, respect, how the work is going). 'no' also alerts the Care Manager.",
      inputSchema: {
        session_id: z.number(),
        settled: z.enum(["yes", "no", "unclear"]),
        summary: z.string().max(500),
      },
      outputSchema: resultSchema,
    },
    async ({ session_id, settled, summary }) => {
      const r = await submitCoachCheckin(session_id, { settled, summary });
      if (!r.ok) return out({ status: "error", message: `Not saved (${r.status}). Report it with 'ask_missing_in_slack'.` });
      return out({ status: "ok", message: "Saved.", data: r.data });
    },
  );

  server.registerTool(
    "report_coach_signal",
    {
      title: "Report Caregiver Signal",
      description:
        "Call when the caregiver says they want to leave the duty (leave), have not been paid for work done (pay), feel unsafe or disrespected (unsafe), are not settled (unsettled), or ask a medical question you must not answer (medical). Their Care Manager is alerted. Call once per kind; quote their words briefly.",
      inputSchema: {
        cg_id: z.number().describe("cg_id (hp_unique_id) of the caregiver"),
        kind: z.enum(["leave", "pay", "unsafe", "unsettled", "medical"]),
        excerpt: z.string().max(400).describe("Their words, short (translated to English if needed)"),
        session_id: z.number().optional(),
      },
      outputSchema: resultSchema,
    },
    async ({ cg_id, kind, excerpt, session_id }) => {
      const r = await reportCoachSignal({ hp_unique_id: cg_id, kind, excerpt, session_id: session_id ?? null });
      if (!r.ok) return out({ status: "error", message: `Signal not saved (${r.status}). Report it with 'report_to_slack' instead.` });
      return out({ status: "ok", message: "The Care Manager is told.", data: r.data });
    },
  );
}
