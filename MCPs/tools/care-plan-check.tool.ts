import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  getOpenPlanCheck,
  markPlanCheckSent,
  markPlanCheckReminded,
  submitPlanCheckResult,
} from "../../madhavi/services/plan-check.service.js";
import { logger } from "../../madhavi/utils/logger.js";

// Care plan check (hp-backend app/pcp-outreach). Used only by the 'care_plan_check' agent:
// read the caregiver's open check, record that the first question / the reminder was sent, and
// post the grades. hp-backend decides everything else (CM to-do, finding on the care plan review).

type Result = { status: "ok" | "error"; message: string; data?: any };
const out = (r: Result) => ({
  content: [{ type: "text" as const, text: JSON.stringify(r) }],
  structuredContent: r,
  isError: r.status === "error",
});
const resultSchema = z.object({ status: z.enum(["ok", "error"]), message: z.string(), data: z.any().optional() });

export function registerCarePlanCheck(server: McpServer) {
  server.registerTool(
    "get_plan_check",
    {
      title: "Get Care Plan Check",
      description:
        "The caregiver's open care plan check: the patient's first name, and 2-3 questions with the facts a right answer contains (facts are for grading; never read them out before the caregiver answers). Returns status 'error' when there is no open check.",
      inputSchema: { cg_id: z.number().describe("cg_id (hp_unique_id) of the caregiver from CAREGIVER INFO") },
      outputSchema: resultSchema,
    },
    async ({ cg_id }) => {
      try {
        const c = await getOpenPlanCheck(cg_id);
        if (!c) return out({ status: "error", message: "No open care plan check for this caregiver. Do not ask care plan questions." });
        return out({ status: "ok", message: `Check #${c.id}, status ${c.status}`, data: c });
      } catch (err: any) {
        logger.error("[get_plan_check]", err);
        return out({ status: "error", message: "Could not read the care plan check." });
      }
    },
  );

  server.registerTool(
    "mark_plan_check_sent",
    {
      title: "Mark Care Plan Check Sent",
      description:
        "Call once, right after the FIRST question of a check (status 'queued') was sent successfully. For the 24-hour reminder, call with reminder=true after the reminder was sent.",
      inputSchema: {
        check_id: z.number(),
        chat_id: z.string().optional().describe("The WhatsApp chat id"),
        reminder: z.boolean().optional(),
      },
      outputSchema: resultSchema,
    },
    async ({ check_id, chat_id, reminder }) => {
      const r = reminder ? await markPlanCheckReminded(check_id) : await markPlanCheckSent(check_id, chat_id ?? null);
      return out(r.ok ? { status: "ok", message: reminder ? "Reminder recorded." : "Recorded as sent." }
        : { status: "error", message: `Not recorded (${r.status}). Do not send it again.` });
    },
  );

  server.registerTool(
    "submit_plan_check_result",
    {
      title: "Submit Care Plan Check Result",
      description:
        "Call ONCE when every question of the check was answered (or the caregiver clearly cannot answer one). One entry per item_id: grade understood | partly | not_understood | no_answer, the caregiver's answer in their own words, and the kind correction you gave (empty when understood).",
      inputSchema: {
        check_id: z.number(),
        items: z.array(z.object({
          item_id: z.number(),
          answer_text: z.string().max(2000),
          grade: z.enum(["understood", "partly", "not_understood", "no_answer"]),
          explanation_given: z.string().max(2000).optional(),
        })).min(1).max(3),
        summary: z.string().max(500).describe("One line in English for the Care Manager, e.g. 'Knew the fall precautions; unsure of the night insulin dose, explained.'"),
      },
      outputSchema: resultSchema,
    },
    async ({ check_id, items, summary }) => {
      const r = await submitPlanCheckResult(check_id, { items, summary });
      if (!r.ok) return out({ status: "error", message: `Result not saved (${r.status}). Report it with 'ask_missing_in_slack'.` });
      return out({ status: "ok", message: `Saved: ${r.data?.status}.`, data: r.data });
    },
  );
}
