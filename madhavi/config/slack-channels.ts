// Slack channel map: which channel each Slack tool posts to, and what the
// agent does when an employee replies in one of its threads.
//
// To add a channel:
//   1. add a purpose + entry below,
//   2. point an MCP tool at it with postToSlackChannel(purpose, ...)
//      (MCPs/services/slack.service.ts),
//   3. add the tool name to SLACK_TOOL_PURPOSE so the orchestrator records
//      the thread against the user.

export type SlackChannelPurpose = "report" | "suggestion" | "triage" | "triage_urgent" | "leads";

export interface SlackChannelConfig {
  purpose: SlackChannelPurpose;
  description: string;
  // Slack channel ID (C...). Required for thread tracking; without it the
  // tool posts through the webhook and replies cannot be linked to a user.
  channel_id?: string;
  // Legacy incoming webhook, used only when channel_id / bot token is unset.
  webhook_url?: string;
  // Employee replies in this channel's threads are relayed to the end user.
  // When false, replies are stored as internal context only.
  relay_to_user: boolean;
  // Agent that handles replies. Defaults to the agent that opened the thread.
  handler_agent_key?: string;
}

function channels(): Record<SlackChannelPurpose, SlackChannelConfig> {
  return {
    report: {
      purpose: "report",
      description: "User concerns and emergency reports for the care team",
      channel_id: process.env.MADHAVI_REPORT_CHANNEL_ID || "C0C5688UBR8",
      webhook_url: process.env.MADHAVI_REPORT,
      relay_to_user: true,
    },
    suggestion: {
      purpose: "suggestion",
      description: "Missing information, suggestions and tool errors",
      channel_id: process.env.MADHAVI_SUGGESTION_CHANNEL_ID || "C0C5688UBR8",
      webhook_url: process.env.MADHAVI_SUGGESTION,
      relay_to_user: false,
    },
    // Support triage hand-offs: chats Madhavi did not answer, with a summary. Staff reply in the
    // WhatsApp inbox / app chat console, not in these threads, so nothing is relayed.
    triage: {
      purpose: "triage",
      description: "Support triage: chats handed to the team",
      channel_id: process.env.MADHAVI_TRIAGE_CHANNEL_ID || process.env.MADHAVI_REPORT_CHANNEL_ID || "C0C5688UBR8",
      webhook_url: process.env.MADHAVI_TRIAGE_WEBHOOK,
      relay_to_user: false,
    },
    triage_urgent: {
      purpose: "triage_urgent",
      description: "Support triage: health & safety / critical messages",
      channel_id: process.env.MADHAVI_TRIAGE_URGENT_CHANNEL_ID || process.env.MADHAVI_REPORT_CHANNEL_ID || "C0C5688UBR8",
      webhook_url: process.env.MADHAVI_TRIAGE_URGENT_WEBHOOK,
      relay_to_user: false,
    },
    // New enquiries (sales leads), answered from the FAQ or handed off: #leads-others, the channel hp-backend
    // already posts non-qualified leads to (its LEADS_OTHERS webhook). With the bot token the bot must be a member.
    leads: {
      purpose: "leads",
      description: "Support triage: new enquiries (sales leads)",
      channel_id: process.env.MADHAVI_LEADS_CHANNEL_ID || "C06BYRGS99S",
      webhook_url: process.env.MADHAVI_LEADS_WEBHOOK || process.env.LEADS_OTHERS,
      relay_to_user: false,
    },
    // Template for a channel handled by a specific agent:
    // outreach: {
    //   purpose: "outreach",
    //   description: "Care team reaching out to the user about a concern",
    //   channel_id: process.env.MADHAVI_OUTREACH_CHANNEL_ID,
    //   relay_to_user: true,
    //   handler_agent_key: "welfare_manager",
    // },
  };
}

// The RRR team (replacements) works in two channels, split by city like their ticket posts from the app
// (hp-backend app/cg-cases/rules.js slackGroup). Not set, or a city without a group: null = the usual channel.
// The bot must be a member of both.
export type RrrGroup = "a" | "b" | null | undefined;
export function rrrChannelId(group: RrrGroup): string | null {
  const id = group === "a" ? process.env.MADHAVI_RRR_CHANNEL_ID_A : group === "b" ? process.env.MADHAVI_RRR_CHANNEL_ID_B : null;
  return id?.trim() || null;
}
export const rrrChannelsSet = () => !!(rrrChannelId("a") || rrrChannelId("b"));

// MCP tool name -> channel purpose it posts to.
export const SLACK_TOOL_PURPOSE: Record<string, SlackChannelPurpose> = {
  report_to_slack: "report",
  ask_missing_in_slack: "suggestion",
};

export function getSlackChannel(purpose: string): SlackChannelConfig | null {
  return channels()[purpose as SlackChannelPurpose] ?? null;
}

// Agent channels: every @mention of the bot in these channels runs one
// dedicated agent directly (no user / thread record needed), and the
// agent's answer is posted back in the Slack thread.
export interface SlackAgentChannelConfig {
  key: string;
  description: string;
  channel_id?: string;
  // `agent.key` of the agent that handles every mention in this channel.
  agent_key: string;
  // MCP tools added on top of the agent's tools granted in the database.
  tools?: string[];
  // Granted tools this channel's agent must not use.
  exclude_tools?: string[];
}

function agentChannels(): SlackAgentChannelConfig[] {
  return [
    {
      key: "caregiver_search",
      description: "Employees ask to search caregivers",
      channel_id: process.env.LEADS_HYD_CHANNEL_ID || "C0C5688UBR8",
      agent_key: "Search_placement_manager",
      tools: [
        "caregiver_llm_search",
        "search_carejobs_profile",
        "get_booking_details",
        "get_booking_recruitment",
        "check_caregivers_for_booking",
        "contact_caregiver_for_booking",
        "message_booking_caregiver",
        // Templates for caregivers outside WhatsApp's 24-hour window
        "list_whatsapp_templates",
        "update_recruitment_status",
        "place_caregiver_for_booking",
        "close_booking_recruitment",
      ],
      // Caregivers are messaged only through the recruitment tools, so every
      // message about a booking is tracked against it.
      exclude_tools: ["send_whatsapp_message"],
    },
    {
      key: "caregiver_search",
      description: "Employees ask to search caregivers",
      channel_id: process.env.LEADS_BLR_CHANNEL_ID || "C0C5688UBR8",
      agent_key: "Search_placement_manager",
      tools: [
        "caregiver_llm_search",
        "search_carejobs_profile",
        "get_booking_details",
        "get_booking_recruitment",
        "check_caregivers_for_booking",
        "contact_caregiver_for_booking",
        "message_booking_caregiver",
        // Templates for caregivers outside WhatsApp's 24-hour window
        "list_whatsapp_templates",
        "update_recruitment_status",
        "place_caregiver_for_booking",
        "close_booking_recruitment",
      ],
      // Caregivers are messaged only through the recruitment tools, so every
      // message about a booking is tracked against it.
      exclude_tools: ["send_whatsapp_message"],
    },
    {
      key: "caregiver_search",
      description: "Employees ask to search caregivers",
      channel_id: process.env.LEADS_NCR_CHANNEL_ID || "C0C5688UBR8",
      agent_key: "Search_placement_manager",
      tools: [
        "caregiver_llm_search",
        "search_carejobs_profile",
        "get_booking_details",
        "get_booking_recruitment",
        "check_caregivers_for_booking",
        "contact_caregiver_for_booking",
        "message_booking_caregiver",
        // Templates for caregivers outside WhatsApp's 24-hour window
        "list_whatsapp_templates",
        "update_recruitment_status",
        "place_caregiver_for_booking",
        "close_booking_recruitment",
      ],
      // Caregivers are messaged only through the recruitment tools, so every
      // message about a booking is tracked against it.
      exclude_tools: ["send_whatsapp_message"],
    },
    {
      key: "caregiver_search",
      description: "Employees ask to search caregivers",
      channel_id: process.env.LEADS_MUM_CHANNEL_ID || "C0C5688UBR8",
      agent_key: "Search_placement_manager",
      tools: [
        "caregiver_llm_search",
        "search_carejobs_profile",
        "get_booking_details",
        "get_booking_recruitment",
        "check_caregivers_for_booking",
        "contact_caregiver_for_booking",
        "message_booking_caregiver",
        // Templates for caregivers outside WhatsApp's 24-hour window
        "list_whatsapp_templates",
        "update_recruitment_status",
        "place_caregiver_for_booking",
        "close_booking_recruitment",
      ],
      // Caregivers are messaged only through the recruitment tools, so every
      // message about a booking is tracked against it.
      exclude_tools: ["send_whatsapp_message"],
    },
  ];
}

export function getSlackAgentChannel(
  channel_id: string,
): SlackAgentChannelConfig | null {
  return agentChannels().find((c) => c.channel_id === channel_id) ?? null;
}
