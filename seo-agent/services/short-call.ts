/**
 * Settings and price for the short Claude calls (social posts, trend briefs, Google profile drafts).
 *
 * Newer models think before they answer, and that thinking counts towards max_tokens: with a small
 * limit the answer is cut off or never starts. Haiku 5.x can turn thinking off, which suits a short
 * draft; other 5.x models can't, so they get room for it. Older models don't think unless asked.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { usageColumns } from "../../ai-usage.js";
import { claudeUsd } from "../jobs/jobs.rules.js";

const THINKING_ROOM = 6000;

export function shortCall(model: string, maxTokens: number): { max_tokens: number; thinking?: Anthropic.ThinkingConfigParam } {
  if (/^claude-haiku-5/i.test(model)) return { max_tokens: maxTokens, thinking: { type: "disabled" } };
  if (/^claude-[a-z]+-[34](-|$)/i.test(model)) return { max_tokens: maxTokens };
  return { max_tokens: maxTokens + THINKING_ROOM };
}

/** The reply's text. Throws when it was cut off, so half a draft is never saved and the log says why. */
export function replyText(response: Pick<Anthropic.Message, "content" | "stop_reason">): string {
  if (response.stop_reason === "max_tokens") throw new Error("Claude's reply was cut off at the token limit");
  return response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

/** Rs cost of one call, from the shared price table (jobs.rules). */
export const callInr = (model: string, usage: unknown, rate: number): number =>
  Math.round(claudeUsd(model, usageColumns(usage)) * rate * 100) / 100;
