/**
 * Social queue (L7a) — one draft for one channel (Claude Haiku). Returns the body and its Rs cost.
 */
import { assertBudget } from "../jobs/budget.js";
import Anthropic from "@anthropic-ai/sdk";
import { recordAiUsage } from "../../ai-usage.js";
import { claudeInr, firstJson } from "../trends/trends.rules.js";
import { CHANNELS, Channel, cleanBody, Body } from "./social.rules.js";

export const MODEL = process.env.SOCIAL_MODEL || "claude-haiku-5-5";
export const EST_DRAFT_INR = 2;

let client: Anthropic | null = null;
const ai = () => (client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }));

const FORMAT: Record<Channel, string> = {
  facebook: "A Facebook post of 40 to 100 words. At most 2 hashtags.",
  instagram: "An Instagram caption of up to 150 words, with short paragraphs. Up to 5 hashtags (the city and the topic).",
  x: "One X (Twitter) post. Text plus hashtag must stay under 270 characters in total. At most 1 hashtag.",
  youtube: 'A YouTube Shorts title (at most 70 characters) and a description of up to 120 words. At most 3 hashtags. Return the title in "title".',
  linkedin: "A LinkedIn post of 80 to 150 words for working sons and daughters (including NRIs) arranging care for parents. At most 3 hashtags.",
  wa_channel: "A WhatsApp Channel update of 40 to 80 words. No hashtags.",
};

export async function draftPost(
  p: { channel: Channel; city: string; topic: string; why?: string | null; sources?: string[]; waCode: string; link: string | null; insightPack: string; brandFacts: string },
  rate: number,
): Promise<{ body: Body; inr: number }> {
  const prompt = `You write social media posts for Life Circle, a home care company in India (caregivers, nurses and attendants at home for elderly people). City: ${p.city}.

Topic: ${p.topic}
${p.why ? `Why it matters: ${p.why}\n` : ""}${p.sources?.length ? `Background (do not quote numbers from it): ${p.sources.join(" | ")}\n` : ""}
BRAND FACTS (the only facts about Life Circle you may state):
${p.brandFacts}

INSIGHT PACK (anonymised numbers from our own work; you may use at most one, exactly as given, or none):
${p.insightPack}

Format: ${FORMAT[p.channel]}
End the text with: "WhatsApp us: ${p.waCode}"${p.link ? ` and then the link ${p.link}` : ""}.

Rules:
- Warm, plain words for families caring for an elderly parent at home. Helpful first; not salesy.
- No medical advice (no doses, diagnoses, cure or recovery promises), no "the best", "No. 1" or "100%".
- Never say "salary" about caregivers: they are independent professionals paid for work done.
- No invented numbers, prices, awards or testimonials. No competitor names. No phone numbers. No emojis.
- Hashtags go only in "hashtags", never inside the text.

Return only JSON: {"text":"...","hashtags":["..."]${CHANNELS[p.channel].titleMax ? ',"title":"..."' : ""}}`;
  await assertBudget("claude");
  const startedAt = Date.now();
  const response = await ai().messages.create({ model: MODEL, max_tokens: 900, messages: [{ role: "user", content: prompt }] });
  void recordAiUsage({ feature: "seo", action: `seo.social_${p.channel}`, response, startedAt });
  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("");
  const raw = firstJson(text);
  if (!raw) throw new Error("The draft came back empty");
  return { body: cleanBody(p.channel, raw), inr: claudeInr(response.usage as any, 1, 5, rate) };
}
