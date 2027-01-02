import { getStaffReplies } from "../services/triage.backends";
import { caseSaid, linkCaseThread, openCases } from "../services/cases.service";
import { rrrChannelsSet } from "../config/slack-channels";
import { casesPrompt, isVaguePromise } from "../services/cases.rules";
import { withStaffReplies } from "../services/staffReplies.rules";
import "dotenv/config";
import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp";
import { logger } from "../utils/logger";
import { recordAiUsage } from "../../ai-usage";
import { getChatMessages } from "../../MCPs/services/whatsapp.service";
import {
  getCareGiverActiveBookingDetails,
  getCareGiverDetails,
  getCareGiverWithActiveBooking,
  getCaregiversDueForRegistrationFollowup,
} from "../services/lc-caregivers.service";
import {
  getCMChatByWaChatId,
  getCMChatByHpUniqueId,
  getCMChatHistory,
  upsertCMChat,
} from "../services/lc-cm-conversation.service";
import { recordTenantAgentTokensUsage } from "../services/tenant-token-usage.service";
import {
  getAgentsPrompt,
  getTenantsSpecificPrompt,
} from "../services/prompts.service";
import { getTenantsTools } from "../services/tenants-tools.service";
import {
  getAgentTools,
  getTenantsAccessedAgent,
  getAgentDocumentTools,
  getAgentSkillTools,
} from "../services/agent.service";
import {
  getSlackPromptContext,
  markSlackRepliesRelayed,
  recordSlackThread,
} from "../services/lc-slack-conversation.service";
import { SLACK_TOOL_PURPOSE } from "../config/slack-channels";
import {
  completeAgentRunAudit,
  failAgentRunAudit,
  getActionType,
  recordAgentAction,
  startAgentRunAudit,
  type AuditedAction,
} from "../services/lc-agent-audit.service";
import type { AgentRunTrigger } from "../models/lc-agent-audit.model";
import { isPhoneOptedOut } from "../services/lc-opt-out.service";
import { getRecruitmentPromptContext } from "../services/lc-recruitment.service";
import { decideThreadPost } from "../services/lc-recruitment.rules";
import { getSlackConversationById } from "../models/lc-slack-conversation.model";
import { logPlanCheckSpend } from "../services/plan-check.service";
import { logCoachSpend } from "../services/coach.service";

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  timeout: 100 * 1000,
  maxRetries: 1,
});

const mcp_url = process.env.MCP_TOOL_URL || "http://localhost:3002/mcp";

const CREATE_SUPPORT_PROMPT = `
## Data for creating support ticket
Assign and pass the following properties before calling tools to create support
ticket based on different support type.
{
  cg_user_id,
  support_id,
  title: same as support type name,
  description: reason why person is requested to raise support (in first person)
}

### support_id = 7
{
  amount: advance amount needed by caregiver in INR
}

### support_id = 8
{
  from_date: date in dd-MM-YYYY
  to_date: date in dd-MM-YYYY
}

### support_id = 9
{
  from_date: date in dd-MM-YYYY
}

For rest of the support type, no extra information is required.

CONSTRAINTS:
- Create support ticket only from support type list provided by 'get_support_types' tool.
- Before creating support ticket, check if there is already an open or in_progress support ticket for the same support type. If yes, do not create a new support ticket and inform the user that there is already an open support ticket for the same support type.
`;

const TOOLS_PROMPT = `\n
TOOL USES:
- Don't call all tools on every run
- Call tools only when needed.

"send message tools":
- call whatsapp message tool to send message to caregivers
- also call 'report_to_slack' tool to share same message which is sent to care manager
- call 'ask_missing_in_slack' tool to report about missing information from document, tool error or suggestion to be made
`;

// Kept in code, not in the editable agent/tenant prompts: every WhatsApp
// agent must follow it. Enforcement does not depend on it - an opted-out
// person cannot be messaged at all (see sendMessage).
const OPT_OUT_PROMPT = `
MESSAGING OPT-OUT:
Call 'record_messaging_opt_out' ONLY when the person's own message clearly and explicitly asks to stop receiving ALL messages from LifeCircle / this assistant, e.g.:
- "don't message me anymore", "stop sending me messages", "unsubscribe me", "I don't want any messages from you", "mujhe message mat karo"

Do NOT call it when:
- they want to stop one topic, reminder or question ("stop asking about my leave", "don't send the salary slip again")
- they are busy, upset, joking or closing the chat ("not now", "leave me alone today", "talk later", "ok bye", "baad mein baat karo")
- "stop" or "message" means something else ("stop the AC", "message my supervisor", "patient told me to stop")
- they speak about someone else, or quote or forward someone else's text
- you are unsure in any way

If they may want to stop all messages but did not say so explicitly, do not opt them out. Ask once whether they want to stop all WhatsApp messages from LifeCircle's assistant, and tell them they can reply STOP.

When you call it:
- pass user_message as the exact full text of their message, unchanged
- the tool sends the confirmation itself; do not send any other message afterwards
`;

// Kept in code: WhatsApp's rule, not a behaviour choice. Added for agents
// that can message on WhatsApp.
const WHATSAPP_TEMPLATE_PROMPT = `
WHATSAPP 24-HOUR WINDOW:
'send_whatsapp_message' only reaches a person who messaged in the last 24 hours. When it says the person has not, the only message you can send is an approved template:
- Call 'list_whatsapp_templates' and choose the template whose text fits what you wanted to say. It is sent exactly as written, with only its parameters filled in, so read the whole text.
- Fill every parameter from facts you have (caregiver info, booking, conversation). Never invent a value; if you do not have one, do not use that template.
- Send it with 'send_whatsapp_template', at most one template per run.
- If no template fits, send nothing and end with one line saying so. Do not call 'send_whatsapp_message' again for this person in this run.
- Once the person replies, you can write freely again.
`;

// Tools whose successful call sent the caregiver a WhatsApp message
const WHATSAPP_SEND_TOOLS = new Set([
  "send_whatsapp_message",
  "send_whatsapp_template",
]);

const REPLY_TASK_PROMPT = `Before replying to caregiver, follow report to slack instruction from above.
  Using above conversation history, write message what to reply.
  Communicate with person and send message using 'send_whatsapp_message' tool.`;

// Scheduled runs are not replies to a new message, so the agent decides
// whether a message is worth sending at all.
const SCHEDULED_TASK_PROMPT: Partial<Record<AgentRunTrigger, string>> = {
  weekly_follow_up: `SCHEDULED WEEKLY FOLLOW-UP:
  This run was started by the weekly scheduler, not by a new message. You have not talked with this person for over a week.
  - Send one short, warm check-in in the language of the conversation: ask how they are and how work is going.
  - They have most likely not messaged in the last 24 hours, so send it as a template: follow WHATSAPP 24-HOUR WINDOW above and choose a check-in template. Use 'send_whatsapp_message' only if the conversation history shows a message from them in the last 24 hours.
  - If something was left open in the conversation history (a concern, request or question), or care team replies above are pending, mention it when you write freely, or through a template parameter that is meant for it. Otherwise it waits until they reply.
  - When you write freely, do not repeat the wording of an earlier check-in. Do not report to Slack unless they raised something new that needs it.`,
  escalation_follow_up: `SCHEDULED ESCALATION FOLLOW-UP:
  This run was started by the escalation scheduler, not by a new message. This person has an open escalation in the Slack threads above, read live from Slack.
  - Check the thread messages and their support tickets ('get_caregiver_support_requests') for anything the person has not been told yet.
  - A care team update, date or resolution not shared yet: share it with 'send_whatsapp_message', attributed to the team, following your escalation rules. When it is resolved, ask them to confirm, and post RESOLVED in the thread.
  - A message from the person that you have not answered: answer it, and post CLOSED or REOPENED in the thread when it applies.
  - Nothing new since your last message to the person: send NO WhatsApp message and post NOTHING in Slack. Never send a "still pending" nudge. End with one line saying why nothing was sent.`,
  care_plan_check: `SCHEDULED CARE PLAN CHECK:
  This run was started by the care plan check scheduler, not by a new message. Call 'get_plan_check' with this caregiver's cg_id first.
  - Status 'queued': greet them by first name and ask ONLY the FIRST question, in the language of the conversation (else the first of their languages). Say it takes two minutes and helps you support them. Then call 'mark_plan_check_sent' with the check_id and chat_id.
  - If they have not messaged in the last 24 hours, follow WHATSAPP 24-HOUR WINDOW above: send a check-in template first; ask the question when they reply. Call 'mark_plan_check_sent' only after a message was really sent.
  - No open check: send nothing.`,
  care_plan_check_reminder: `SCHEDULED CARE PLAN CHECK REMINDER:
  This run was started because a care plan question sent a day ago has no answer. Call 'get_plan_check' first.
  - Send ONE short, friendly reminder that repeats the question you are waiting on (follow WHATSAPP 24-HOUR WINDOW above if needed), then call 'mark_plan_check_sent' with reminder=true.
  - Never send a second reminder. No open check: send nothing.`,
  caregiver_coach: `SCHEDULED COACH SESSION:
  This run was started by the AI coach scheduler, not by a new message. Call 'get_coach_session' with this caregiver's cg_id first.
  - Status 'queued', kind 'checkin': greet them by first name and send ONE short settle-in question (how the first days are going, food, a place to rest, being treated with respect), in the language of the conversation (else the first of their languages). Then call 'mark_coach_sent' with the session_id and chat_id.
  - Status 'queued', kind 'lesson': greet them, say in one line that you have a two-minute tip about caring for the patient (the topic), then send the lesson points in short simple messages, and ask the FIRST quiz question with its options numbered. Then call 'mark_coach_sent'.
  - If they have not messaged in the last 24 hours, follow WHATSAPP 24-HOUR WINDOW above: send a check-in template first; start the session when they reply. Call 'mark_coach_sent' only after a message was really sent.
  - No session: send nothing.`,
  scheduled_outreach: `SCHEDULED FIRST OUTREACH:
  This run was started by the outreach scheduler, not by a new message. This caregiver has an active booking and you have never talked with them, so the empty conversation history is expected. Your job in this run is to START the conversation.
  - Send one short, warm first message: introduce yourself as Madhavi from Life Circle, their caregiving support, and ask how they are and how work is going. Use their first name.
  - They have never messaged you, so 'send_whatsapp_message' cannot reach them. Go straight to WHATSAPP 24-HOUR WINDOW above: choose an introduction / first-contact template and send it with 'send_whatsapp_template'.
  - An empty history is not missing data and not a reason to skip the message or to call 'ask_missing_in_slack'.
  - Nothing has been raised yet: do not create a ticket and do not report to Slack.
  - Do not mention milestones, salary, leave or anything you have no data for.`,
};

export async function connectMcp() {
  const serverUrl = new URL(mcp_url);
  // /mcp requires INTERNAL_API_TOKEN (x-internal-token): its tools read patient and payment data.
  const transport = new StreamableHTTPClientTransport(serverUrl, {
    requestInit: { headers: { "x-internal-token": process.env.INTERNAL_API_TOKEN ?? "" } },
  });

  const mcpClient = new Client(
    { name: "mcp-server-template", version: "0.1.0" },
    { capabilities: {} },
  );

  logger.log(`🔌 Connecting to running MCP server at: ${serverUrl.href}`);
  await mcpClient.connect(transport);

  const { tools: registeredTools } = await mcpClient.listTools();
  const tools = registeredTools.filter((tool) => tool.name);
  logger.log(
    `Found ${tools.length} tool(s):`,
    tools.map((t) => t.name),
  );

  const anthropicTools: Anthropic.Tool[] = tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
    // Add the cache target to the very last tool in the array.
    // This caches the entire tools context block up to this point.
    ...(index === tools.length - 1
      ? { cache_control: { type: "ephemeral" as const, ttl: "1h" as const } }
      : {}),
  }));

  return { mcpClient, anthropicTools };
}

async function runLoop({
  mcpClient,
  anthropicTools,
  agentKey = "welfare_manager",
  chat_messages = [],
  caregiver = null,
  chat_id = null,
  trigger_source,
}: {
  mcpClient: Client;
  anthropicTools: Anthropic.Tool[];
  agentKey: string;
  chat_messages: any[];
  caregiver: { caregiver: Record<string, string | number> } | null;
  chat_id?: string | null;
  trigger_source: AgentRunTrigger;
}) {
  const CLAUDE_MODEL = ["welfare_manager"].includes(agentKey)
    ? "claude-sonnet-5"
    : "claude-haiku-4-5";
  const local_chat_messages = [...chat_messages];
  const hp_unique_id = caregiver?.caregiver["cg_id"] as number | undefined;

  // Skip the model call entirely for someone who opted out; sendMessage
  // would refuse to message them anyway.
  const phone = caregiver?.caregiver["phone"];
  if (phone && (await isPhoneOptedOut(String(phone)))) {
    logger.log(`Skipping agent run: cg ${hp_unique_id} opted out`);
    return "";
  }

  const { agent_id, prompt } = await getAgentsPrompt({
    key: agentKey,
  });
  let tenant_prompt = await getTenantsSpecificPrompt(1, agent_id);
  let agent_tools = await getAgentTools({ agent_id });
  let tenant_tools = await getTenantsTools({ tenant_id: 1, agent_id });
  let mcp_tools = new Set([...agent_tools, ...tenant_tools]);

  if (mcp_tools.has("create_support_ticket")) {
    mcp_tools.add("get_support_types");
  }
  mcp_tools.add("report_to_slack");
  mcp_tools.add("ask_missing_in_slack");
  mcp_tools.add("get_caregiver_support_requests");
  mcp_tools.add("record_messaging_opt_out");
  // Payment stage, attendance, rewards, bank, TDS, increment: the lookups support triage answers from
  if (hp_unique_id) mcp_tools.add("get_caregiver_records");

  // Templates are the only messages allowed outside WhatsApp's 24-hour
  // window, so an agent that can message can also send them.
  if (mcp_tools.has("send_whatsapp_message")) {
    mcp_tools.add("list_whatsapp_templates");
    mcp_tools.add("send_whatsapp_template");
  }

  // Care team replies from Slack threads raised about this caregiver
  const slack_context = hp_unique_id
    ? await getSlackPromptContext(hp_unique_id)
    : { prompt: "", pending_reply_ids: [] };
  if (slack_context.prompt) {
    mcp_tools.add("get_slack_context");
    mcp_tools.add("read_slack_thread");
    mcp_tools.add("reply_in_slack_thread");
  }

  // Their open tickets: who answers, by when
  const cases_prompt = hp_unique_id ? casesPrompt(await openCases(hp_unique_id)) : "";

  // Job offers this caregiver has not finished answering
  const recruitment_prompt = hp_unique_id
    ? await getRecruitmentPromptContext(hp_unique_id)
    : "";
  if (recruitment_prompt) {
    mcp_tools.add("update_recruitment_status");
    mcp_tools.add("get_booking_details");
  }

  const document_tools = await getAgentDocumentTools({ agent_id });
  const skill_tools = await getAgentSkillTools({ agent_id });
  const document_tool_content_by_name = new Map(
    document_tools.map((doc) => [doc.tool.name, doc.content]),
  );
  const skill_tool_content_by_name = new Map(
    skill_tools.map((skill) => [skill.tool.name, skill.content]),
  );

  logger.log("tools " + agentKey, mcp_tools);

  const anthropic_tools = [
    ...anthropicTools.filter((tool) =>
      Array.from(mcp_tools).includes(tool.name),
    ),
    ...document_tools.map((doc) => doc.tool),
    ...skill_tools.map((skill) => skill.tool),
  ];

  let system_prompt = prompt;
  if (tenant_prompt) {
    system_prompt += "\n\n" + tenant_prompt;
  }

  const system_blocks: Anthropic.TextBlockParam[] = [
    {
      type: "text",
      text:
        system_prompt +
        "\n\n NOTES:\n- You don't have access to update any data behalf of users. Always ask user to update data themselves." +
        "\n- As of now, you can only create support ticket (if allowed)." +
        // Kept in code (user, 10 Dec 2026): caregivers are independent contractors.
        "\n- Caregivers are independent contractors, not employees. In messages to them say 'payment' or 'payment for your work', never 'salary', 'wages' or 'employee', even if they wrote 'salary'. The payslip is their 'payment statement'. Advances are 'adjusted against your payments'.",
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
  ];

  mcp_tools.has("create_support_ticket") &&
    system_blocks.push({
      type: "text",
      text: CREATE_SUPPORT_PROMPT,
      cache_control: { type: "ephemeral", ttl: "1h" },
    });

  let tools_prompt = TOOLS_PROMPT + "\n" + OPT_OUT_PROMPT;
  if (mcp_tools.has("send_whatsapp_template")) {
    tools_prompt += "\n" + WHATSAPP_TEMPLATE_PROMPT;
  }

  if (document_tools.length > 0 || skill_tools.length > 0) {
    tools_prompt +=
      "\n" +
      `DOCUMENT & SKILL TOOLS:
  - You have been granted access to certain reference document and skill-guide tools listed above.
  - Each one's description tells you exactly what document or skill it provides.
  - Call a document tool only when the conversation needs information that lives in that specific document.
  - Call a skill tool only when the conversation needs to follow that specific skill's instructions.
  - Do not call these tools speculatively, out of curiosity, or on every turn - only when the information is actually missing and needed to proceed.`;
  }

  system_blocks.push({
    type: "text",
    text: tools_prompt,
    cache_control: { type: "ephemeral", ttl: "1h" },
  });

  const trigger_reason =
    agentKey == "Caregiver_Registration_Manager"
      ? `Trigger Reason: ${trigger_source}\n\n`
      : "";
  const scheduled_task = SCHEDULED_TASK_PROMPT[trigger_source];
  const task_prompt = scheduled_task
    ? `Current time: ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST\n\n  ${scheduled_task}`
    : REPLY_TASK_PROMPT;

  const messages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: `${trigger_reason}CAREGIVER INFO:\n${JSON.stringify(caregiver)}

  CONVERSATION HISTORY:\n${JSON.stringify(local_chat_messages)}

  ${slack_context.prompt}

  ${cases_prompt}

  ${recruitment_prompt}

  ${task_prompt}
`,
    },
  ];

  logger.log("Starting agent loop...");
  const request_started_at = new Date().toISOString();
  let input_tokens = 0;
  let output_tokens = 0;
  let request_completed_at = request_started_at;
  let finalResponseText = "";

  // Audit trail of this run for the daily report and the caregiver history
  const run_id = await startAgentRunAudit({
    caregiver: caregiver?.caregiver,
    chat_id,
    agent_key: agentKey,
    trigger_source,
    chat_messages: local_chat_messages,
  });
  const audited_actions: AuditedAction[] = [];
  let run_chat_id = chat_id;
  // A job-offer status really changed in this run (not just its note), and
  // the Slack threads already posted to: a caregiver-search thread gets at
  // most one post per run, and only after such a change.
  let recruitment_status_changed = false;
  const posted_threads = new Set<string>();
  // The ticket raised and the report posted in this run belong together: an answer in that thread is the ticket's.
  // Not for the RRR team: their ticket gets a thread of its own in their channel (postRrrTickets).
  const run_case: { ticket_id?: number; rrr?: boolean; said?: string; channel?: string; ts?: string } = {};
  const noteSaid = async () => {
    if (run_case.ticket_id && run_case.said) { await caseSaid(run_case.ticket_id, run_case.said); run_case.said = undefined; }
  };
  const joinCaseThread = async () => {
    if (run_case.ticket_id && run_case.ts && !(run_case.rrr && rrrChannelsSet())) await linkCaseThread(run_case.ticket_id, run_case.channel, run_case.ts);
  };
  let vague_promise_returned = false;
  const auditAction = (action: AuditedAction & { output: string }) => {
    audited_actions.push(action);
    recordAgentAction(run_id, action);
  };

  try {
    while (true) {
      logger.log("Inside loop...");
      const startedAt = Date.now();
      const response = await client.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 5000,
        tools: anthropic_tools,
        system: system_blocks,
        messages,
      });
      void recordAiUsage({ feature: "madhavi", action: `madhavi.agent_${agentKey}`.slice(0, 64), response, startedAt, refType: run_id ? "agent_run" : null, refId: run_id });
      // Care plan check runs count against the one AI review budget in hp-backend (pcp_llm_call, purpose outreach).
      if (agentKey === "care_plan_check") void logPlanCheckSpend(response, startedAt).catch(() => undefined);
      // AI coach runs: the coach lane of the same budget (pcp_llm_call, purpose coach).
      if (agentKey === "caregiver_coach") void logCoachSpend(response, startedAt).catch(() => undefined);
      request_completed_at = new Date().toISOString();

      messages.push({ role: "assistant", content: response.content });
      const toolCalls = response.content.filter(
        (block) => block.type === "tool_use",
      );

      logger.debug("Stop Reason ", response.stop_reason);
      logger.debug("USAGE ", response.usage);

      input_tokens += response.usage.input_tokens;
      output_tokens += response.usage.output_tokens;

      if (toolCalls.length === 0) {
        const finalResponse = response.content.find(
          (block) => block.type === "text",
        );
        finalResponseText = finalResponse?.text ?? "";
        break;
        // return finalResponseText;
      }

      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      // Status updates run before thread posts asked for in the same turn,
      // so a post can see the change. Results go back in the asked order.
      const asked_order = new Map(toolCalls.map((t, i) => [t.id, i]));
      const run_order = [...toolCalls].sort(
        (a, b) =>
          Number(a.name === "reply_in_slack_thread") -
          Number(b.name === "reply_in_slack_thread"),
      );
      for (const toolCall of run_order) {
        logger.log(`🤖 Claude requested tool [${toolCall.name}]`);

        if (toolCall.name === "reply_in_slack_thread") {
          const thread_id = Number(
            (toolCall.input as Record<string, unknown>)["thread_id"],
          );
          const conversation = Number.isFinite(thread_id)
            ? await getSlackConversationById(thread_id).catch(() => null)
            : null;
          const thread_key = conversation
            ? `${conversation.channel_id}:${conversation.thread_ts}`
            : `id:${thread_id}`;
          const decision = decideThreadPost({
            purpose: conversation?.purpose,
            status_changed_this_run: recruitment_status_changed,
            already_posted_this_run: posted_threads.has(thread_key),
          });
          if (!decision.allow) {
            logger.log(`[agent] thread post skipped (thread ${thread_id}): no status change`);
            // Own action type: a held-back post is not a failed one
            auditAction({
              tool_name: toolCall.name,
              action_type: "slack_post_skipped",
              input: toolCall.input,
              output: decision.reason,
              is_error: false,
            });
            toolResults.push({
              type: "tool_result",
              tool_use_id: toolCall.id,
              content: JSON.stringify({ status: "skipped", message: decision.reason }),
            });
            continue;
          }
          posted_threads.add(thread_key);
        }

        if (document_tool_content_by_name.has(toolCall.name)) {
          auditAction({
            tool_name: toolCall.name,
            action_type: "reference",
            input: toolCall.input,
            output: "",
            is_error: false,
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: toolCall.id,
            content:
              document_tool_content_by_name.get(toolCall.name) ??
              `Document not found for tool: ${toolCall.name}`,
          });
          continue;
        }

        if (skill_tool_content_by_name.has(toolCall.name)) {
          auditAction({
            tool_name: toolCall.name,
            action_type: "reference",
            input: toolCall.input,
            output: "",
            is_error: false,
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: toolCall.id,
            content:
              skill_tool_content_by_name.get(toolCall.name) ??
              `Skill not found for tool: ${toolCall.name}`,
          });
          continue;
        }

        // "We will update you soon" with no date: sent back once, to be said with the team and the date.
        if (toolCall.name === "send_whatsapp_message" && !vague_promise_returned
          && isVaguePromise(String((toolCall.input as Record<string, unknown>)["message"] ?? ""))) {
          vague_promise_returned = true;
          const why = "Not sent: it promises an update without a date. Say which team replies and by which date (from the open tickets or the ticket just raised). If there is no date, say only that you have informed the team, with no promise of 'soon'. Then send it again.";
          auditAction({ tool_name: toolCall.name, action_type: "message_returned", input: toolCall.input, output: why, is_error: false });
          toolResults.push({ type: "tool_result", tool_use_id: toolCall.id, content: JSON.stringify({ status: "not_sent", message: why }) });
          continue;
        }

        const result = await mcpClient.callTool({
          name: toolCall.name,
          // Bank, TDS and payment records: always the caregiver in this chat, whatever id the model wrote.
          arguments: toolCall.name === "get_caregiver_records"
            ? { ...(toolCall.input as Record<string, unknown>), cg_id: Number(hp_unique_id) }
            : toolCall.input as Record<string, unknown>,
        });

        // The SDK's inferred content type is a deeply nested union that TS
        // collapses to `unknown` at this depth; narrow to what we use here.
        const content = result.content as Array<{
          type: string;
          text?: string;
        }>;
        const toolOutputText = content
          .filter((item) => item.type === "text")
          .map((item) => item.text ?? "")
          .join("\n");

        auditAction({
          tool_name: toolCall.name,
          action_type: getActionType(toolCall.name),
          input: toolCall.input,
          output: toolOutputText,
          is_error:
            !!result.isError ||
            (result.structuredContent as Record<string, unknown> | undefined)
              ?.status === "error",
        });

        if (toolCall.name === "update_recruitment_status" && !result.isError) {
          const sc = result.structuredContent as Record<string, unknown> | undefined;
          // `changed` is false when only the note was saved
          if (sc?.status === "ok" && sc.changed !== false) recruitment_status_changed = true;
        }

        if (WHATSAPP_SEND_TOOLS.has(toolCall.name) && !result.isError) {
          const structuredContent = result.structuredContent as
            | Record<string, unknown>
            | undefined;
          const chat_id = structuredContent?.["chat_id"] as string | undefined;
          logger.log("chat ID ", chat_id);

          if (structuredContent?.status == "ok") {
            // A template's fixed text does not carry the care team's
            // replies: they stay pending until a free-form message.
            if (toolCall.name === "send_whatsapp_message") {
              markSlackRepliesRelayed(slack_context.pending_reply_ids);
              // The ticket's owner sees what she told them
              run_case.said = String((toolCall.input as Record<string, unknown>)["message"] ?? "");
              await noteSaid();
            }

            // Saved so the caregiver's reply is recognised. chat_id is the
            // WhatsApp chat id (the caregiver's WhatsApp number).
            if (chat_id) {
              run_chat_id = chat_id;
              upsertCMChat({
                cg_id: caregiver?.caregiver["cg_id"] as number,
                wa_chat_id: chat_id,
              });
            }
          }
        }

        if (toolCall.name === "create_support_ticket" && !result.isError) {
          const made = (toolOutputText.match(/"ticket_id"\s*:\s*"?(\d+)/) ?? [])[1];
          if (made) {
            run_case.ticket_id = Number(made);
            run_case.rrr = /"owner"\s*:\s*"rrr"/.test(toolOutputText);
            await joinCaseThread();
            await noteSaid();
          }
        }

        // Link the Slack thread the agent just opened to this caregiver, so
        // employee replies in it can be routed back to the conversation.
        const slack_purpose = SLACK_TOOL_PURPOSE[toolCall.name];
        if (slack_purpose && !result.isError && hp_unique_id) {
          const structuredContent = result.structuredContent as
            | Record<string, unknown>
            | undefined;
          const channel_id = structuredContent?.["channel_id"] as
            | string
            | undefined;
          const thread_ts = structuredContent?.["thread_ts"] as
            | string
            | undefined;
          logger.debug(
            "tools- slack thread " +
              slack_purpose +
              " " +
              channel_id +
              " " +
              thread_ts,
          );
          if (channel_id && thread_ts) {
            if (slack_purpose === "report") { run_case.channel = channel_id; run_case.ts = thread_ts; await joinCaseThread(); }
            recordSlackThread({
              hp_unique_id,
              chat_id,
              agent_key: agentKey,
              purpose: slack_purpose,
              channel_id,
              thread_ts,
              message: String(
                (toolCall.input as Record<string, unknown>)["message"] ?? "",
              ),
            });
          }
        }

        toolResults.push({
          type: "tool_result",
          tool_use_id: toolCall.id,
          content: toolOutputText,
        });
      }

      toolResults.sort(
        (a, b) =>
          (asked_order.get(a.tool_use_id) ?? 0) - (asked_order.get(b.tool_use_id) ?? 0),
      );

      logger.debug(
        "tools result ",
        toolResults.map((res) => ({ content: res.content })),
      );

      messages.push({
        role: "user",
        content: toolResults,
      });
    }
  } catch (err) {
    await failAgentRunAudit({
      run_id,
      chat_id: run_chat_id,
      actions: audited_actions,
      error: err,
      input_tokens,
      output_tokens,
    });
    throw err;
  }

  const audit_usage = await completeAgentRunAudit({
    run_id,
    caregiver: caregiver?.caregiver,
    chat_id: run_chat_id,
    chat_messages: local_chat_messages,
    actions: audited_actions,
    final_response: finalResponseText,
    input_tokens,
    output_tokens,
  });
  input_tokens += audit_usage.input_tokens;
  output_tokens += audit_usage.output_tokens;

  await recordTenantAgentTokensUsage({
    tenant_id: String(1),
    agent_id: "1",
    input_tokens,
    output_tokens,
    request_started_at,
    request_completed_at,
  });

  return finalResponseText;
}

// One batch of caregivers is processed per hourly scheduler run; the next
// batch waits for the next run. Within a batch, a few agents run at a time.
const CONVERSATION_PAGE_SIZE = 20;
const CONVERSATION_BATCH_SIZE = 20;
const CONVERSATION_CONCURRENCY = 5;

// Picks the next caregivers (in the list's date order) that have not been
// processed yet. A caregiver who already has a CM chat was messaged before
// (possibly by an earlier process), so they are skipped too.
async function getNextCaregiversToProcess() {
  const selected: { cg_id: number; name: string; phone: string }[] = [];
  let offset = 0;

  while (selected.length < CONVERSATION_BATCH_SIZE) {
    const caregivers = await getCareGiverWithActiveBooking({
      limit: CONVERSATION_PAGE_SIZE,
      offset,
    });
    if (!caregivers || caregivers.length === 0) break;

    for (const cg of caregivers) {
      if (selected.length >= CONVERSATION_BATCH_SIZE) break;

      if (await getCMChatByHpUniqueId(cg.cg_id)) continue;

      selected.push(cg);
    }

    if (caregivers.length < CONVERSATION_PAGE_SIZE) break;
    offset += CONVERSATION_PAGE_SIZE;
  }

  return selected;
}

// Runs the agent for the next batch of unprocessed caregivers with an active
// booking, then stops. Triggered by the hourly scheduler, so the first batch
// runs at the first tick, the next batch an hour later, and so on.
export async function startAgentConversation() {
  const pending = await getNextCaregiversToProcess();
  if (pending.length === 0) {
    logger.log("Agent conversation cycle: no new caregivers to process");
    return;
  }

  const { mcpClient, anthropicTools } = await connectMcp();

  let succeeded = 0;
  let failed = 0;

  try {
    for (let i = 0; i < pending.length; i += CONVERSATION_CONCURRENCY) {
      const batch = pending.slice(i, i + CONVERSATION_CONCURRENCY);

      for await (let cg of batch) {
        const caregiver = await getCareGiverDetails(cg.cg_id);
        const chat_history = await getCMChatHistory(cg.cg_id);

        const resp = await runLoop({
          mcpClient,
          anthropicTools,
          agentKey: "welfare_manager",
          chat_messages: chat_history,
          caregiver,
          trigger_source: "scheduled_outreach",
        });

        if (resp) {
          succeeded++;
        } else {
          failed++;
        }
      }
    }

    logger.log(
      `Agent conversation cycle done: ${succeeded} succeeded, ${failed} failed`,
    );
  } finally {
    await mcpClient.close();
  }
}

// The agent's own history plus what staff typed to the same number (WhatsApp inbox, Chat Support).
async function chatWithStaffReplies(chat_id: string) {
  const [history, staff] = await Promise.all([
    getChatMessages(chat_id),
    getStaffReplies(chat_id).catch(() => []),
  ]);
  return withStaffReplies(history, staff);
}

export async function startAgent(
  chat_id: string,
  agent_key: string,
  trigger_source: AgentRunTrigger = "caregiver_message",
) {
  const { mcpClient, anthropicTools } = await connectMcp();

  try {
    const chat_history = await chatWithStaffReplies(chat_id);

    const cm_chat_record = await getCMChatByWaChatId(chat_id);
    const caregiver = await getCareGiverDetails(
      cm_chat_record?.hp_unique_id as number,
    );

    return await runLoop({
      mcpClient,
      anthropicTools,
      chat_messages: chat_history,
      agentKey: agent_key,
      caregiver,
      chat_id,
      trigger_source,
    });
  } finally {
    await mcpClient.close();
  }
}

export async function multiAgentRouter(chat_id: string) {
  const agents = await getTenantsAccessedAgent({ tenant_id: 1 });

  const agent_tools = agents.map((a) => ({
    name: a.key,
    description: a.description,
    input_schema: { type: "object" } as Anthropic.Tool.InputSchema,
  }));

  const chat_history = await chatWithStaffReplies(chat_id);
  const messages = chat_history
    .slice(0, 6)
    .map((message): Anthropic.MessageParam => {
      return message.sender === "madhavi"
        ? { role: "assistant", content: message.message }
        : { role: "user", content: message.message };
    })
    .reverse();
  // messages.push({ role: "user", content: message });

  const ROUTER_SYSTEM_PROMPT = `You are a routing orchestrator for a multi-agent system. Your only job is to
analyze the incoming input and dispatch it to the correct department agent(s).
You do not answer the user's input yourself, and you do not perform the
work — you only decide who should handle it.

## How to decide

1. Read the past conversation carefully. Identify the underlying intent of
   recent message, not just keywords — e.g. "why was I charged twice" is
   account, not operation, even though "why" sounds like a how-to question.
2. If the request clearly maps to exactly one agent, call that agent's tool.
3. If the request is ambiguous between two departments, pick the department
   that would need to act first in a real support workflow, not the one that
   merely mentions the topic.
4. If the request does not clearly match any department (e.g. small talk,
   out-of-scope topics, or missing information needed to route), call tool
   that handles general query.
5. If there is only one agent in tool list, default call to that agent

## Rules

- Never attempt to resolve the user's issue yourself.
- Never guess at facts (account details, prices, booking status) — that
  belongs to the department agent, not you.
- If unsure between two plausible departments, prefer most relevant tool as the
  default only when the ambiguity is about "something isn't working"`;

  logger.log("Running agent router orchestrator...");
  const startedAt = Date.now();
  const response = await client.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 300,
    system: [
      {
        type: "text",
        text: ROUTER_SYSTEM_PROMPT, // the prompt above
        cache_control: { type: "ephemeral" },
      },
    ],
    tools: agent_tools,
    tool_choice: { type: "any" },
    messages: messages,
  });
  void recordAiUsage({ feature: "madhavi", action: "madhavi.router", response, startedAt });

  logger.debug("Stop Reason" + response.stop_reason);
  logger.debug("USAGE", response.usage);

  const toolCalls = response.content.filter(
    (block) => block.type === "tool_use",
  );

  // Awaited, so the per-chat queue (server.ts triggerAgentRun) really waits for this run: without it a second
  // message started a second run on the same chat, and the person got two replies.
  const toolCall = toolCalls[0];
  if (!toolCall) {
    await startAgent(chat_id, "welfare_manager");
    return;
  }
  logger.log(`🤖 Claude requested tool [${toolCall.name}]`);
  await startAgent(chat_id, toolCall.name);
}

const REGISTRATION_AGENT_KEY = "Caregiver_Registration_Manager";

async function runRegistrationLoop(
  mcp: Awaited<ReturnType<typeof connectMcp>>,
  hp_id: number,
  trigger_reason: AgentRunTrigger,
) {
  const caregiver = await getCareGiverDetails(hp_id);
  const chat_history = await getCMChatHistory(hp_id);

  return await runLoop({
    mcpClient: mcp.mcpClient,
    anthropicTools: mcp.anthropicTools,
    chat_messages: chat_history || [],
    agentKey: REGISTRATION_AGENT_KEY,
    caregiver,
    trigger_source: trigger_reason,
  });
}

export async function runRegistrationManager(
  hp_id: number,
  trigger_reason: AgentRunTrigger,
) {
  const mcp = await connectMcp();

  try {
    return await runRegistrationLoop(mcp, hp_id, trigger_reason);
  } catch (err) {
    logger.error("[registration manager]", err);
  } finally {
    await mcp.mcpClient.close();
  }
}

// A caregiver in registration who has not been contacted for this many days
// gets a follow-up run. The cap keeps one day's run bounded; caregivers left
// over are still due, oldest contact first, on the next day.
const REGISTRATION_FOLLOWUP_AFTER_DAYS = 3;
const REGISTRATION_FOLLOWUP_DAILY_LIMIT = 10;
const REGISTRATION_FOLLOWUP_CONCURRENCY = 5;

// Runs the registration agent with trigger 'scheduled_followup' for every
// caregiver due a follow-up. The agent itself decides whether a message is
// needed; any follow-up run restarts the wait.
export async function runRegistrationFollowups() {
  const due = await getCaregiversDueForRegistrationFollowup({
    agent_key: REGISTRATION_AGENT_KEY,
    days: REGISTRATION_FOLLOWUP_AFTER_DAYS,
    limit: REGISTRATION_FOLLOWUP_DAILY_LIMIT,
  });
  if (due.length === 0) {
    logger.log("Registration follow-up: no caregivers due");
    return;
  }

  const mcp = await connectMcp();

  let succeeded = 0;
  let failed = 0;

  try {
    for (let i = 0; i < due.length; i += REGISTRATION_FOLLOWUP_CONCURRENCY) {
      const batch = due.slice(i, i + REGISTRATION_FOLLOWUP_CONCURRENCY);

      const results = await Promise.allSettled(
        batch.map((hp_id) =>
          runRegistrationLoop(mcp, hp_id, "scheduled_followup"),
        ),
      );

      results.forEach((result, idx) => {
        if (result.status === "fulfilled") {
          succeeded++;
        } else {
          failed++;
          logger.error(
            `Registration follow-up failed for cg ${batch[idx]}:`,
            result.reason,
          );
        }
      });
    }

    logger.log(
      `Registration follow-up done: ${succeeded} succeeded, ${failed} failed`,
    );
  } finally {
    await mcp.mcpClient.close();
  }
}
