import type { Express, Request, Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { isCaregiverPhoneNumber } from "./services/lc-caregivers.service";
import { agentTakesTurn } from "./services/agentTurn.rules";
import { caseReply, openCases, postCaseNews, postRrrTickets } from "./services/cases.service";
import { isLCMemberPhoneNumber } from "./services/lc-caremanager.service";
import {
  startAgent as tenantAgent,
  startAgentConversation as tenantAgentConversation,
} from "./orchestrators/tenant-orchestrator";
import {
  startAgent as lcAgent,
  startAgentConversation as lcAgentConversation,
  multiAgentRouter,
  runRegistrationFollowups,
} from "./orchestrators/lc-orchestrator";

import cron from "node-cron";
import { logger } from "./utils/logger.js";
import {
  findCMChatForWhatsappMessage,
  migrateCMChatsToWhatsapp,
} from "./services/lc-cm-conversation.service";
import { startSlackBridge } from "./slack/slack-bridge";
import {
  generateDailyReport,
  todayReportDate,
} from "./services/lc-daily-report.service";
import { handleInboundOptOut } from "./services/lc-opt-out.service";
import {
  markOverdueNoResponse,
  recordCaregiverReply,
  syncRecruitmentWithBookings,
} from "./services/lc-recruitment.service";
import {
  getWeeklyFollowUpChats,
  type FollowUpChat,
} from "./services/lc-follow-up.service";
import { getActiveEscalationChats } from "./services/lc-slack-conversation.service";
import type { AgentRunTrigger } from "./models/lc-agent-audit.model";
import { runTriage, groupsEnabled, triageEnabled, dryRun as triageDryRun, type TriageInbound } from "./services/triage.service";
import { runSlaReminders } from "./services/triage.reminders";
import { getGroup } from "./services/triage.backends";
import { listTopicSettings } from "./models/triage.model";
import { buildCapabilities } from "./services/triage.rules";
import { enabledActions, capabilityActions } from "./services/actions.rules";
import { regAgentEnabled, regRouteFor, runRegAgentForChat, runContactReply, shouldRouteAppChatToRegAgent, runRegAgentForAppChat } from "./services/regAgent.service";
import { runRegNudges } from "./services/regAgent.nudges";
import { runPlanChecks, planCheckAgentFor } from "./services/plan-check.service";
import { runCoachSessions, coachAgentFor } from "./services/coach.service";

// Debounce window: if more messages arrive for the same chat within this
// window, they collapse into a single agent run after the last one.
const AGENT_RUN_DEBOUNCE_MS = 4000;

// Caregivers' WhatsApp messages wait longer. They type in short bursts
// ("Batati hu" / "Aapko" / "Ok", 7-45 s apart): at 4 s each message got its
// own run, WhatsApp reply and Slack post (booking 21327, 21 Dec 2026: 21
// replies to one caregiver in a morning). 30 s merges a burst;
// MADHAVI_REPLY_DEBOUNCE_MS overrides (1-120 s). Triage and Slack-reply
// runs keep the 4 s window.
const CAREGIVER_REPLY_DEBOUNCE_MS = (() => {
  const ms = Number(process.env.MADHAVI_REPLY_DEBOUNCE_MS);
  return Number.isFinite(ms) && ms >= 1000 && ms <= 120000 ? ms : 30000;
})();

// Registration chats (AI registration agent): a photo and its caption, or Aadhaar front and back, often
// come seconds apart; 12 s merges them without a long wait. REG_AGENT_DEBOUNCE_MS overrides (1-60 s).
const REG_AGENT_DEBOUNCE_MS = (() => {
  const ms = Number(process.env.REG_AGENT_DEBOUNCE_MS);
  return Number.isFinite(ms) && ms >= 1000 && ms <= 60000 ? ms : 12000;
})();

type AgentRunner = (chat_id: string) => Promise<any>;

type ChatRunState = {
  timer?: NodeJS.Timeout;
  running: boolean;
  // Latest run requested while one was in flight, run after it
  pendingAgent?: AgentRunner;
};

const chatRunStates = new Map<string, ChatRunState>();

function getChatRunState(chat_id: string): ChatRunState {
  let state = chatRunStates.get(chat_id);
  if (!state) {
    state = { running: false };
    chatRunStates.set(chat_id, state);
  }
  return state;
}

function finishAgentRun(chat_id: string, state: ChatRunState) {
  state.running = false;
  const next = state.pendingAgent;
  if (next) {
    state.pendingAgent = undefined;
    triggerAgentRun(chat_id, state, next);
  }
}

// Runs the agent for a chat, ensuring only one run is ever in flight per
// chat_id. If a message arrives while a run is already in progress, it
// queues a rerun instead of starting a second concurrent run.
function triggerAgentRun(
  chat_id: string,
  state: ChatRunState,
  agent: AgentRunner,
) {
  if (state.running) {
    state.pendingAgent = agent;
    return;
  }

  state.running = true;
  agent(chat_id)
    .catch((err) => {
      logger.error(`Agent run failed for chat ${chat_id}:`, err);
    })
    .finally(() => finishAgentRun(chat_id, state));
}

// Runs a scheduled agent run for a chat in the same per-chat queue, and
// resolves when it is done. Skipped when a run for the chat is already
// waiting or in flight, as that run sees the same conversation.
async function runScheduledAgent(chat_id: string, agent: AgentRunner) {
  const state = getChatRunState(chat_id);
  if (state.running || state.timer) return false;

  state.running = true;
  try {
    await agent(chat_id);
    return true;
  } catch (err) {
    logger.error(`Scheduled agent run failed for chat ${chat_id}:`, err);
    return false;
  } finally {
    finishAgentRun(chat_id, state);
  }
}

// One caregiver at a time, so a scheduled cycle does not flood the model
// API or WhatsApp.
async function runFollowUps(
  name: string,
  chats: FollowUpChat[],
  trigger_source: AgentRunTrigger,
) {
  let ran = 0;
  for (const { chat_id, agent_key } of chats) {
    const done = await runScheduledAgent(chat_id, (id) =>
      lcAgent(id, agent_key, trigger_source),
    );
    if (done) ran++;
  }

  logger.log(`${name}: ran ${ran} of ${chats.length} caregivers`);
}

// Debounces agent runs per chat_id so that a burst of incoming messages
// results in exactly one agent run, triggered after the last message.
function scheduleAgentRun(
  chat_id: string,
  agent: (chat_id: string) => Promise<any>,
  debounce_ms = AGENT_RUN_DEBOUNCE_MS,
) {
  const state = getChatRunState(chat_id);

  if (state.timer) {
    clearTimeout(state.timer);
  }

  state.timer = setTimeout(() => {
    state.timer = undefined;
    triggerAgentRun(chat_id, state, agent);
  }, debounce_ms);
}

// Hourly during the day (9 AM - 4 PM IST): run the agent conversation for the
// next batch of caregivers with an active booking. noOverlap skips a tick if
// the previous cycle is still running.
// cron.schedule(
//   "0 10-16 * * *",
//   () =>
//     lcAgentConversation().catch((err) => {
//       logger.error("Hourly agent conversation failed:", err);
//     }),
//   {
//     timezone: "Asia/Kolkata",
//     name: "Hourly Caregiver Agent Conversation",
//     noOverlap: true,
//   },
// );

// End of day (11:55 PM IST): build the day's agent conversation report,
// store it and post it to Slack.
cron.schedule(
  "0 18 * * *",
  () =>
    generateDailyReport(todayReportDate(), { notify: true }).catch((err) => {
      logger.error("Daily agent report failed:", err);
    }),
  {
    timezone: "Asia/Kolkata",
    name: "Daily Caregiver Agent Report",
    noOverlap: true,
  },
);

// Daily at 10 AM IST: the registration agent follows up with caregivers
// still in registration who have not been contacted for 3 days.
// With the AI registration agent on (REG_AGENT_ENABLED=1) this job is skipped: the agent's own nudges
// at 1, 3 and 7 days replace it (plan D18).
cron.schedule(
  "30 10 * * *",
  () =>
    (regAgentEnabled() ? Promise.resolve(logger.log("Registration follow-up skipped: AI registration agent is on")) : runRegistrationFollowups()).catch((err) => {
      logger.error("Registration follow-up failed:", err);
    }),
  {
    timezone: "Asia/Kolkata",
    name: "Daily Caregiver Registration Follow-up",
    noOverlap: true,
  },
);

// Every 30 minutes, 8 AM - 8:30 PM IST: AI registration reminders (1, 3, 7 days of silence), rejected
// document and agreement-ready messages, app registrants included (regAgent.nudges.ts). Each send runs
// in the chat's queue, so it never crosses a live reply. Needs REG_AGENT_ENABLED=1; CRON_ENABLED=false
// turns it off.
if (process.env.CRON_ENABLED !== "false") {
  cron.schedule(
    "*/30 8-20 * * *",
    () => {
      if (!regAgentEnabled()) return;
      return runRegNudges((chat_id, job) => runScheduledAgent(chat_id, job)).catch((err) => {
        logger.error("Registration nudges failed:", err);
      });
    },
    { timezone: "Asia/Kolkata", name: "AI registration nudges", noOverlap: true },
  );
}

// Monday 9:30 AM IST: welfare check-in with caregivers whose last
// conversation was over a week ago. Caregivers who have not replied for 3
// weeks are left alone.
cron.schedule(
  "30 9 * * 1",
  async () => {
    try {
      const chats = await getWeeklyFollowUpChats();
      await runFollowUps("Weekly follow-up", chats, "weekly_follow_up");
    } catch (err) {
      logger.error("Weekly follow-up failed:", err);
    }
  },
  {
    timezone: "Asia/Kolkata",
    name: "Weekly agent reach out",
    noOverlap: true,
  },
);

// 10 AM and 4 PM IST: run the handling agent for caregivers with an open
// escalation, so care team updates in the Slack thread reach them.
cron.schedule(
  "0 10,16 * * *",
  async () => {
    try {
      // With a ticket that has an owner and a date, hp-backend tells the caregiver: no run needed.
      const all = await getActiveEscalationChats();
      const chats: typeof all = [];
      for (const c of all) {
        if (!(await openCases(c.hp_unique_id)).some((t) => t.owner && t.reply_by)) chats.push(c);
      }
      await runFollowUps("Escalation follow-up", chats, "escalation_follow_up");
    } catch (err) {
      logger.error("Escalation follow-up failed:", err);
    }
  },
  {
    timezone: "Asia/Kolkata",
    name: "Escalation follow-up",
    noOverlap: true,
  },
);

// Every 15 minutes: caregivers contacted for a booking who have not
// replied within the reply window are marked 'no_response'. DB only, no
// messages are sent.
cron.schedule("*/15 9-17 * * *", () => markOverdueNoResponse(), {
  timezone: "Asia/Kolkata",
  name: "Recruitment No Response",
  noOverlap: true,
});

// Every 15 minutes: recruitment for bookings marked Lost, cancelled or
// started in LC is closed and its waiting caregivers released (DB only, no
// messages); a lead closed this way reopens if the booking is worked on
// again. CRON_ENABLED=false turns it off.
if (process.env.CRON_ENABLED !== "false") {
  cron.schedule(
    "7,22,37,52 * * * *",
    async () => {
      const r = await syncRecruitmentWithBookings();
      if (r.closed || r.reopened) {
        logger.log(`Recruitment sync: ${r.closed} closed (${r.released} released), ${r.reopened} reopened`);
      }
    },
    { timezone: "Asia/Kolkata", name: "Recruitment booking sync", noOverlap: true },
  );
}

// Every 5 minutes: what happened on a ticket (told, solved, late, please call) goes into its Slack thread.
if (process.env.CRON_ENABLED !== "false") {
  cron.schedule("*/5 * * * *", () => postRrrTickets().catch((err) => { logger.error("RRR tickets to Slack failed:", err); }).then(() => postCaseNews()).then(() => undefined).catch((err) => { logger.error("Ticket news failed:", err); }), {
    timezone: "Asia/Kolkata", name: "Ticket news to Slack", noOverlap: true,
  });
}

// Hourly at :05 IST: support-triage hand-offs past their deadline with no staff reply are listed in their Slack
// channel (only emergencies outside office hours). Needs TRIAGE_ENABLED=true; CRON_ENABLED=false turns it off.
if (process.env.CRON_ENABLED !== "false") {
  cron.schedule("5 * * * *", () => runSlaReminders().then(() => undefined), {
    timezone: "Asia/Kolkata",
    name: "Support triage deadline chaser",
    noOverlap: true,
  });
}

// Every 30 minutes, 9:30 AM - 6:30 PM IST: care plan checks (hp-backend app/pcp-outreach). Starts the
// care_plan_check agent for each due check and the one 24 h reminder; hp-backend also returns nothing
// outside 9 AM - 7 PM IST or once the outreach share of the AI review budget is used.
// PLAN_CHECK_ENABLED=true turns it on; PLAN_CHECK_SEND=on really sends (else a dry run that logs the
// questions). CRON_ENABLED=false turns it off.
if (process.env.CRON_ENABLED !== "false") {
  cron.schedule(
    "0,30 9-18 * * *",
    () =>
      runPlanChecks(async (chat_id, agent_key, trigger) =>
        runScheduledAgent(chat_id, (id) => lcAgent(id, agent_key, trigger)),
      ).catch((err) => logger.error("Care plan check run failed:", err)),
    { timezone: "Asia/Kolkata", name: "Care plan check", noOverlap: true },
  );
}

// Every 30 minutes, 9:15 AM - 6:45 PM IST: AI coach sessions (hp-backend app/coach, risk phase 5). Starts the
// caregiver_coach agent for each session due now (at most one per caregiver a day); hp-backend returns
// nothing outside 9 AM - 7 PM IST or once the coach share of the AI review budget is used.
// COACH_ENABLED=true turns it on; COACH_SEND=on really sends (else a dry run that logs each session).
// CRON_ENABLED=false turns it off.
if (process.env.CRON_ENABLED !== "false") {
  cron.schedule(
    "15,45 9-18 * * *",
    () =>
      runCoachSessions(async (chat_id, agent_key, trigger) =>
        runScheduledAgent(chat_id, (id) => lcAgent(id, agent_key, trigger)),
      ).catch((err) => logger.error("Coach run failed:", err)),
    { timezone: "Asia/Kolkata", name: "AI coach", noOverlap: true },
  );
}

// The WhatsApp service sends INTERNAL_API_TOKEN with each event it forwards.
function isFromWhatsappService(token: string | undefined) {
  const expected = process.env.INTERNAL_API_TOKEN;
  if (!expected || !token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function madhavi_server(app: Express) {
  // Conversations from Timelines get their WhatsApp chat id (from the
  // caregiver's phone) before scheduled runs look for it.
  // migrateCMChatsToWhatsapp().catch((err) => {
  //   logger.error("WhatsApp chat id migration failed:", err);
  // });

  // lcAgentConversation().catch((err) => {
  //   console.error("startAgentConversation failed:", err);
  // });

  // An employee replied in a Slack thread the agent opened: run the agent
  // for that user's chat through the same per-chat queue as WhatsApp
  // messages, so the two never run concurrently.
  startSlackBridge(({ chat_id, agent_key }) =>
    scheduleAgentRun(chat_id, (id) => lcAgent(id, agent_key, "slack_reply")),
  ).catch((err) => {
    logger.error("Slack bridge failed to start:", err);
  });

  // ── Support triage (triage.service.ts) ─────────────────────────────────
  // POST /madhavi/agents/triage/inbound from server (WhatsApp Business webhook) and hp-backend
  // (in-app chat). Bearer MADHAVI_TRIAGE_TOKEN; answers 202 at once, the run is debounced per chat
  // (a burst of messages → one run on the latest message, with the earlier ones as context).
  const latestTriage = new Map<string, TriageInbound>();
  const queueTriage = (p: TriageInbound) => {
    const key = `triage:${p.channel}:${p.conversation_ref}`;
    latestTriage.set(key, p);
    scheduleAgentRun(key, async () => {
      const msg = latestTriage.get(key);
      latestTriage.delete(key);
      if (!msg) return;
      // Step 9: a caregiver still registering who writes in app chat → the registration agent (same
      // conversation as WhatsApp). A support question it hands back ("SUPPORT") goes to triage as before.
      if (msg.channel === "app_chat" && (await shouldRouteAppChatToRegAgent(msg).catch(() => false))) {
        if ((await runRegAgentForAppChat(msg)) === "DONE") return;
      }
      await runTriage(msg);
    });
  };

  // Bearer MADHAVI_TRIAGE_TOKEN (the backends' shared token). Fails closed: unset → 503.
  const triageAuthorized = (req: Request, res: Response): boolean => {
    const expected = process.env.MADHAVI_TRIAGE_TOKEN || "";
    const given = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!expected) { res.status(503).json({ error: "not_configured" }); return false; }
    const a = createHash("sha256").update(given).digest();
    const b = createHash("sha256").update(expected).digest();
    if (!given || !timingSafeEqual(a, b)) { res.status(401).json({ error: "unauthorized" }); return false; }
    return true;
  };

  // GET /madhavi/agents/triage/capabilities: what Madhavi answers, for the apps' "I can help with" chips
  // (hp-backend caches it and serves it to the client and partner apps). Topic settings come from
  // life_digital_triage_topic_config, so switching a topic changes the chips without an app release.
  app.get("/madhavi/agents/triage/capabilities", async (req, res) => {
    if (!triageAuthorized(req, res)) return;
    try {
      const rows = await listTopicSettings();
      const actions = enabledActions(process.env);
      return res.json({ ...buildCapabilities(rows, triageEnabled() && !triageDryRun(), actions.has("booking")), actions: capabilityActions(actions) });
    } catch (err: any) {
      logger.error(`[triage] capabilities failed: ${err?.code || err?.name || "error"}`);
      return res.status(500).json({ error: "internal_error" });
    }
  });

  app.post("/madhavi/agents/triage/inbound", (req, res) => {
    if (!triageAuthorized(req, res)) return;

    const p = req.body || {};
    if (!["wa_business", "app_chat"].includes(p.channel) || !p.conversation_ref || !p.source_msg_id)
      return res.status(422).json({ error: "invalid_request" });
    queueTriage({
      channel: p.channel,
      conversation_ref: String(p.conversation_ref),
      source_msg_id: String(p.source_msg_id),
      from_phone: p.from_phone ? String(p.from_phone) : null,
      profile_name: p.profile_name ?? null,
      text: p.text == null ? null : String(p.text),
      media_type: p.media_type ?? "text",
      sender: p.sender ?? null,
      // app chat photo / PDF (step 9): ids only; the bytes are fetched when checked
      attachments: Array.isArray(p.attachments)
        ? p.attachments.slice(0, 1).map((a: any) => ({ id: Number(a?.id) || 0, kind: String(a?.kind || ""), mime: a?.mime ? String(a.mime) : null })).filter((a: any) => a.id > 0)
        : [],
    });
    // live: Madhavi will really answer this chat, so hp-backend may show "Madhavi is typing…" at once.
    return res.status(202).json({ queued: true, live: triageEnabled() && !triageDryRun() });
  });

  app.get("/digital-manager", async (req, res) => {
    // Process the request body as needed
    // For example, you can send a response back to the client
    res.sendStatus(200);
    return;
  });

  // Received WhatsApp messages, forwarded by the WhatsApp service
  // (whatsapp/, WHATSAPP_FORWARD_WEBHOOK_URLS).
  app.post("/digital-manager", async (req, res) => {
    if (!isFromWhatsappService(req.get("x-internal-token"))) {
      logger.warn(
        `[digital-manager] rejected event without a valid token from ${req.ip}`,
      );
      res.sendStatus(401);
      return;
    }

    const body = req.body;

    // Client WhatsApp group (TimelinesAI) → support triage, when TRIAGE_GROUPS=true and the group is
    // linked to a booking (n_wa_client_group). Our own messages are skipped.
    // NOTE: the sender/text fields of a TimelinesAI group webhook are read defensively; check them
    // against one real group event before switching TRIAGE_GROUPS on.
    if (body?.event_type === "message:received:new" && body.chat?.is_group && groupsEnabled()) {
      const m = body.message || {};
      if (!m.from_me) {
        const group = await getGroup(String(body.chat.chat_id));
        if (group) {
          queueTriage({
            channel: "wa_group",
            conversation_ref: String(body.chat.chat_id),
            source_msg_id: String(m.message_uid || m.uid || m.id || `${body.chat.chat_id}:${m.timestamp || Date.now()}`),
            from_phone: m.sender?.phone || m.sender_phone || m.from_phone || m.phone || null,
            profile_name: m.sender?.full_name || m.sender?.name || m.sender_name || null,
            text: m.text ?? null,
            media_type: m.attachment_url || m.attachments?.length ? "media" : "text",
            group_client_user_id: group.client_user_id ?? null,
          });
        }
      }
      return res.sendStatus(200);
    }

    if (
      body.event_type === "message:received:new" &&
      body.chat &&
      !body.chat.is_group &&
      body.chat.phone
    ) {
      // The WhatsApp chat id (the caregiver's WhatsApp number)
      const chat_id = String(body.chat.chat_id);

      // AI registration agent (REG_AGENT_ENABLED=1): new applicants (unknown numbers) and caregivers still
      // registering or waiting to sign go to it. hp-backend decides (read-only /route); Bench / Working
      // caregivers, clients and staff, or any lookup failure, carry on the old way below.
      // A reference / family member answering a confirmation (D22) is handled first, message by message.
      const reg_route = body.message?.from_me ? null
        : await regRouteFor(String(body.chat.phone), body.message?.text ?? null).catch(() => null);
      if (reg_route === "CONTACT") {
        const reg_phone = String(body.chat.phone);
        const reg_text = String(body.message?.text || "");
        agentTakesTurn(reg_phone);
        // Every message counts (an answer each), so no debounce: runContactReply queues them per chat.
        void runContactReply(chat_id, reg_phone, reg_text);
        res.sendStatus(200);
        return;
      }
      if (reg_route === "REG") {
        const reg_phone = String(body.chat.phone);
        agentTakesTurn(reg_phone);
        scheduleAgentRun(chat_id, () => runRegAgentForChat(chat_id, reg_phone), REG_AGENT_DEBOUNCE_MS);
        res.sendStatus(200);
        return;
      }

      const is_chat_exists = await findCMChatForWhatsappMessage(
        chat_id,
        String(body.chat.phone),
      );

      if (!!is_chat_exists) {
        // const is_LC_member = await isLCMemberPhoneNumber(body.chat.phone);
        const is_LC_caregiver = await isCaregiverPhoneNumber(body.chat.phone);

        // if (is_LC_member) {
        if (is_LC_caregiver) {
          const hp_unique_id = is_chat_exists.hp_unique_id;
          const phone = String(body.chat.phone);
          // Noted before any await: support triage gets the same message and must not answer it too.
          agentTakesTurn(phone);

          // A reply to a job offer stops it from going 'no_response';
          // recorded before the agent run so its context is current.
          await recordCaregiverReply(hp_unique_id);

          // Opt-out keywords and opted-out people are handled before any
          // agent runs.
          scheduleAgentRun(
            chat_id,
            async (id) => {
              if (await handleInboundOptOut({ chat_id: id, hp_unique_id, phone }))
                return;
              // The answer to an update on their ticket ("Is this solved?"): hp-backend has handled it.
              const said = String(body.message?.text || "");
              if (await caseReply({ hp_unique_id, channel: "wa_business", text: said })) return;
              // An unfinished care plan check: its agent takes the reply (it hands anything else to the team).
              const planCheck = await planCheckAgentFor(hp_unique_id, phone).catch(() => null);
              if (planCheck) return lcAgent(id, planCheck, "caregiver_message");
              // Today's unfinished coach session (lesson / quiz / settle-in check): the coach agent takes the reply.
              const coach = await coachAgentFor(hp_unique_id, phone).catch(() => null);
              if (coach) return lcAgent(id, coach, "caregiver_message");
              return multiAgentRouter(id);
            },
            CAREGIVER_REPLY_DEBOUNCE_MS,
          );
        }
        // } else {
        // scheduleAgentRun(chat_id, tenantAgent);
        // }
      }
    }

    // Process the request body as needed
    // For example, you can send a response back to the client
    res.sendStatus(200);
    return;
  });
}
