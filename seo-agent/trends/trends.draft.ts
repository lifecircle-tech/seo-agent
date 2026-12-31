/**
 * Trend watch (L7t) — "Draft it" on a brief topic:
 *   gbp          a post draft for the city's Google profile → GBP queue (approve publishes)
 *   opportunity  a new_content opportunity → the daily agent drafts the page (it converts to a
 *                refresh itself when a page already ranks for the keyword) → approvals
 *   social       copy-ready Facebook/Instagram caption + Quora-style answer, kept on the brief,
 *                with the health-claims check; staff post by hand (social is human-only)
 * Each kind is made once per topic.
 */
import { randomUUID } from "node:crypto";
import { createOpportunity } from "../controllers/opportunities.controller.js";
import { queueTrendPost } from "../gbp/gbp.jobs.js";
import { brandFactsFor } from "../lead-gap/lead-gap.service.js";
import { insightPackFor } from "../lead-gap/insights.js";
import { claimsCheck } from "../lead-gap/lead-gap.rules.js";
import * as R from "./trends.rules.js";
import * as M from "./trends.model.js";
import * as AI from "./trends.ai.js";
import { cityGroups, spendGuard } from "./trends.job.js";

export const SITE_ID = 1;
export type Kind = "gbp" | "opportunity" | "social";
export const KINDS: Kind[] = ["gbp", "opportunity", "social"];
const EST_GBP_INR = 1;

export class DraftError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export async function draftIt(briefId: number, idx: number, kind: Kind, by: string) {
  const brief = await M.getBrief(briefId);
  if (!brief) throw new DraftError("Brief not found.", 404);
  const topic = brief.topics[idx];
  if (!topic) throw new DraftError("Topic not found.", 404);
  const existing = await M.getDraft(briefId, idx, kind);
  if (existing) throw new DraftError("Already drafted for this topic.", 409);

  const group = (await cityGroups()).find((g) => g.key === brief.city_key) ?? { key: brief.city_key, label: brief.city_label, cities: [brief.city_label] };
  const spend = await spendGuard();
  const key = `${briefId}|${idx}`;
  const city = group.cities[0];

  if (kind === "gbp") {
    spend.budget.ensure(EST_GBP_INR);
    const r = await queueTrendPost({ cities: group.cities, label: group.label, title: topic.title, why: topic.why, trendKey: key });
    if ("error" in r) throw new DraftError(r.error, 409);
    await spend.record("claude", EST_GBP_INR);
    await M.saveDraft({ briefId, idx, kind, refId: r.id, body: null, by });
    return { kind, ref_id: r.id };
  }

  if (kind === "opportunity") {
    const domain = await M.siteDomain(SITE_ID);
    if (!domain) throw new DraftError("The site's domain is not configured.", 409);
    const keyword = topic.keyword || `${topic.title} ${city}`.toLowerCase();
    const id = randomUUID();
    await createOpportunity({
      id,
      site_id: SITE_ID,
      opportunity_type: "new_content",
      priority: "2",
      topic: topic.title,
      description: `From the trend brief (${group.label}, week of ${brief.week_of}): ${topic.why}`,
      reasoning: `Sources: ${topic.sources.map((s) => s.url || s.title).join(" | ")}`,
      opportunity_details: {
        url: `${domain}/${R.slug(keyword)}/`,
        title: topic.title,
        type: "post",
        target_keywords: [keyword],
        city,
        found_by: "trend_watch",
        trend_topic: key,
        source_urls: topic.sources.map((s) => s.url).filter(Boolean),
      },
    } as any);
    await M.saveDraft({ briefId, idx, kind, refId: id, body: null, by });
    return { kind, ref_id: id };
  }

  // social
  spend.budget.ensure(AI.EST_SOCIAL_INR);
  const domain = await M.siteDomain(SITE_ID);
  const link = domain ? R.withUtm(`${domain}/`, "facebook", group.key) : null;
  const r = await AI.socialDraft(
    {
      city,
      topic,
      link,
      waCode: R.channelCode("FB", group.key),
      insightPack: await insightPackFor([topic.title, topic.keyword], city),
      brandFacts: await brandFactsFor(SITE_ID, [topic.title, city]),
    },
    spend.rate,
  );
  await spend.record("claude", r.inr);
  if (!r.facebook && !r.quora) throw new DraftError("The draft came back empty. Please try again.", 502);
  const body = {
    facebook: r.facebook,
    quora: r.quora,
    quora_link: domain ? R.withUtm(`${domain}/`, "quora", group.key) : null,
    wa_codes: { facebook: R.channelCode("FB", group.key), instagram: R.channelCode("IG", group.key), quora: R.channelCode("QU", group.key) },
    checks: claimsCheck(r.facebook, r.quora),
  };
  await M.saveDraft({ briefId, idx, kind, refId: null, body, by });
  return { kind, body };
}
