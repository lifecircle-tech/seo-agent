import { assertBudget } from "../jobs/budget.js";
import Anthropic from "@anthropic-ai/sdk";
import {
  Message,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources";

import * as dotenv from "dotenv";
import { logger } from "../utils/logger.js";
import { recordAiUsage, type AiUsageTag } from "../../ai-usage.js";

// ── Config ────────────────────────────────────────────────────────────
dotenv.config();

/** "daily_opportunity.meta_rewrite" → "seo.daily_opportunity_meta_rewrite" (used when a caller names no action). */
function defaultAction(label: string): string {
  const slug = String(label || "other").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  return `seo.${slug || "other"}`;
}

export async function getAIResponse(
  label: string,
  params: MessageCreateParamsNonStreaming,
  usage: AiUsageTag = {},
): Promise<Message> {
  logger.debug(`Running prompt for ${label}`);

  const client: Anthropic = new Anthropic({
    apiKey: process.env.ANTHROPIC_API_KEY,
  });

  await assertBudget("claude");
  try {
    const startedAt = Date.now();
    const response = await client.messages.create(params);
    void recordAiUsage({ feature: "seo", action: usage.action || defaultAction(label), response, startedAt, refType: usage.refType, refId: usage.refId });
    return response;
  } catch (exc: any) {
    throw new Error(`[${label}] ${exc.message}`);
  }
}

// Streamed response for max_token > 20000
export async function getStreamedAIResponse(
  label: string,
  params: MessageCreateParamsNonStreaming,
  usage: AiUsageTag = {},
): Promise<Message> {
  logger.debug(`Running prompt for ${label}`);

  const client: Anthropic = new Anthropic({
    apiKey: process.env.ANTHROPIC_API_KEY,
  });

  await assertBudget("claude");
  try {
    const startedAt = Date.now();
    const response = await client.messages.stream(params).finalMessage();
    void recordAiUsage({ feature: "seo", action: usage.action || defaultAction(label), response, startedAt, refType: usage.refType, refId: usage.refId });
    return response;
  } catch (exc: any) {
    throw new Error(`[${label}] ${exc.message}`);
  }
}
