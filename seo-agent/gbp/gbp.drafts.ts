/**
 * GBP engine (L5) — AI drafts: weekly profile posts and review replies. Drafts only: a person with
 * SEO approve rights approves (or edits) each one in the queue before anything reaches Google.
 * Every draft is linted (rules.claimsLint, rules.replyPrivacyLint); the findings travel with the
 * draft so the reviewer sees them.
 */
import { assertBudget } from "../jobs/budget.js";
import Anthropic from "@anthropic-ai/sdk";
import { recordAiUsage } from "../../ai-usage.js";

const MODEL = process.env.GBP_DRAFT_MODEL || "claude-haiku-5-5";

let client: Anthropic | null = null;
const ai = () => (client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }));

async function complete(action: string, prompt: string, maxTokens: number): Promise<string> {
  await assertBudget("claude");
  const startedAt = Date.now();
  const response = await ai().messages.create({ model: MODEL, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] });
  void recordAiUsage({ feature: "seo", action, response, startedAt });
  return response.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("")
    .trim();
}

const RULES = `Rules:
- Write for families arranging care for an elderly parent at home. Warm, plain English, no jargon.
- No medical advice: no doses, diagnoses, cure or recovery promises, no "best"/"No. 1"/"100%".
- Never call caregivers' pay a "salary"; they are independent professionals paid for work done.
- Do not invent facts, numbers, prices, awards or testimonials. Do not name competitors.
- No hashtags, no emojis, no phone numbers (the profile has its own Call button).`;

/** A Google Business Profile update (max ~1,500 chars; we keep it under 900). */
export async function draftPost(p: { city: string; topic: string; pageUrl: string | null; insightPack?: string }): Promise<string> {
  const prompt = `You write short Google Business Profile updates for Life Circle, a home care company (caregivers, nurses and attendants at home) in ${p.city}, India.

Write one update about: ${p.topic}.
${p.pageUrl ? `It may end with one line inviting the reader to learn more (a button will link to ${p.pageUrl}); do not paste the URL.` : ""}

${p.insightPack ? `INSIGHT PACK (anonymised numbers from our own work; you may use at most one of these, exactly as given, or none; these are the only numbers allowed):
${p.insightPack}

` : ""}${RULES}
- 60 to 120 words. One short paragraph, optionally followed by one closing line.

Return only the update text.`;
  return complete("seo.gbp_post", prompt, 400);
}

/**
 * A public reply to a Google review. G-R3: never confirm the reviewer is a client, never name a
 * condition or a family member, never discuss details in public; low ratings are invited offline.
 */
export async function draftReply(p: { rating: number; comment: string | null }): Promise<string> {
  const tone =
    p.rating >= 4 ? "warm and thankful" : p.rating === 3 ? "thankful and constructive" : "sincere and apologetic, focused on putting it right";
  const prompt = `Write a public reply from Life Circle (home care) to this Google review.

Rating: ${p.rating}/5
Review: "${(p.comment || "(no text, rating only)").slice(0, 2000)}"

Tone: ${tone}. 25 to 80 words. No greeting line, no sign-off.
Privacy rules (strict):
- Do not confirm or imply that the reviewer is or was our client ("your father", "your booking", "our client" are not allowed).
- Do not mention any health condition, treatment, family member, caregiver name or date, even if the review does.
- Do not include phone numbers or e-mail addresses.
- For a rating of 1-3, apologise for the experience described and invite them to contact our office so we can look into it.
${RULES}

Return only the reply text.`;
  return complete("seo.gbp_review_reply", prompt, 300);
}
