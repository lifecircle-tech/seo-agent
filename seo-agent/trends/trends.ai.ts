/**
 * Trend watch (L7t) — Claude calls: the weekly brief per city and the copy-ready social text.
 * Both return their Rs cost so the caller can count it against the monthly cap.
 */
import { assertBudget } from "../jobs/budget.js";
import Anthropic from "@anthropic-ai/sdk";
import { recordAiUsage } from "../../ai-usage.js";
import * as R from "./trends.rules.js";

export const BRIEF_MODEL = process.env.TREND_MODEL || "claude-sonnet-5-6";
export const SOCIAL_MODEL = process.env.TREND_SOCIAL_MODEL || "claude-haiku-5-5";
const IN_USD = Number(process.env.TREND_CLAUDE_USD_IN) || 3;
const OUT_USD = Number(process.env.TREND_CLAUDE_USD_OUT) || 15;
/** Rough Rs per brief / social draft, checked against the cap before the call. */
export const EST_BRIEF_INR = 6;
export const EST_SOCIAL_INR = 2;

let client: Anthropic | null = null;
const ai = () => (client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }));

export async function complete(model: string, action: string, prompt: string, maxTokens: number, rate: number) {
  await assertBudget("claude");
  const startedAt = Date.now();
  const response = await ai().messages.create({ model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] });
  void recordAiUsage({ feature: "seo", action, response, startedAt });
  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("")
    .trim();
  const cheap = /haiku/i.test(model);
  return { text, inr: R.claudeInr(response.usage as any, cheap ? IN_USD / 3 : IN_USD, cheap ? OUT_USD / 3 : OUT_USD, rate) };
}

const SOURCE_LABEL: Record<R.Source, string> = {
  trends: "Google Trends rising search",
  news: "News headline",
  pib: "Government release (PIB)",
  community: "Community question",
  calendar: "Awareness day",
};

/** The Monday brief for one city: top topics, each citing item ids from the list given. */
export async function briefTopics(
  p: { city: string; items: Array<{ id: number; source: R.Source; title: string; lang: string; score: number | null; snippet: string | null; published: string | null }>; scope: string },
  rate: number,
) {
  const lines = p.items
    .map((i) => `#${i.id} [${SOURCE_LABEL[i.source]}${i.lang !== "en" ? `, ${i.lang}` : ""}${i.score ? `, +${i.score}%` : ""}${i.published ? `, ${i.published}` : ""}] ${i.title}${i.snippet ? ` — ${i.snippet.slice(0, 160)}` : ""}`)
    .join("\n");
  const prompt = `You plan weekly content for Life Circle, a home care company in India (caregivers, nurses and attendants at home for elderly people). City: ${p.city}. Google Trends data is from: ${p.scope}.

Below is what we found this week (numbered items). Hindi and Telugu headlines are in the original language; read them and write in English.

${lines}

Pick the ${R.BRIEF_TOPICS} topics most likely to bring families in ${p.city} who need home care for an elderly parent to contact us. Prefer rising searches and real questions from ${p.city}, then awareness days in the next 2 weeks, then national news that families would talk about.

Rules:
- Every topic must cite one or more item numbers in source_ids. Do not invent sources, statistics or facts that are not in the items.
- Trends are ideas, not facts: "why" says why families would care, not a claim about health outcomes.
- No fear-based angles, no politics, no competitor names, no medical advice.
- formats: pick from poster, reel, quora, gbp, page.
- keyword: a search phrase a family in ${p.city} would type for this topic (e.g. "dementia care at home ${p.city.toLowerCase()}"), or "" if none fits.

Return only JSON: {"topics":[{"title":"...","why":"one or two sentences","source_ids":[12,15],"formats":["gbp","poster"],"keyword":"..."}]}`;
  const r = await complete(BRIEF_MODEL, "seo.trend_brief", prompt, 1800, rate);
  return { raw: R.firstJson(r.text), inr: r.inr };
}

/** Copy-ready social text for one topic: a Facebook/Instagram caption and a Quora-style answer. */
export async function socialDraft(
  p: { city: string; topic: R.Topic; link: string | null; waCode: string; insightPack: string; brandFacts: string },
  rate: number,
) {
  const prompt = `Write social media copy for Life Circle, a home care company (caregivers, nurses and attendants at home) in ${p.city}, India.

Topic: ${p.topic.title}
Why it matters: ${p.topic.why}
Sources (for your understanding only; do not quote numbers from them): ${p.topic.sources.map((s) => s.title).join(" | ")}

BRAND FACTS (the only facts about Life Circle you may state):
${p.brandFacts}

INSIGHT PACK (anonymised numbers from our own work; you may use at most one, exactly as given, or none):
${p.insightPack}

Write two pieces:
1. "facebook": a Facebook/Instagram caption, 50 to 90 words, warm and plain. End with: "WhatsApp us: ${p.waCode}"${p.link ? ` and the link ${p.link}` : ""}.
2. "quora": a helpful answer of 150 to 250 words to the question a family in ${p.city} would ask about this topic. Practical tips first. The last line says the writer works at Life Circle (affiliation disclosed)${p.link ? ` and may give the link ${p.link}` : ""}.

Rules: no medical advice (no doses, diagnoses, cure or recovery promises), no "best"/"No. 1"/"100%", no invented numbers, testimonials or prices, no competitor names, no hashtags in the Quora answer, never say "salary" about caregivers (they are independent professionals paid for work done).

Return only JSON: {"facebook":"...","quora":"..."}`;
  const r = await complete(SOCIAL_MODEL, "seo.trend_social", prompt, 1200, rate);
  const j = R.firstJson(r.text) as any;
  return { facebook: String(j?.facebook ?? "").trim(), quora: String(j?.quora ?? "").trim(), inr: r.inr };
}
