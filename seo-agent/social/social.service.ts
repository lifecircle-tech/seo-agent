/**
 * Social queue (L7a) — making drafts: the Monday batch (server.ts 07:30 IST, after the trend brief,
 * when CRON_ENABLED and SOCIAL_QUEUE=on) and on-demand drafts. Claude cost counts in trend_spend
 * under the trend-watch monthly cap. Never posts anything.
 */
import { randomUUID } from "node:crypto";
import { TOPICS } from "../gbp/gbp.rules.js";
import { brandFactsFor } from "../lead-gap/lead-gap.service.js";
import { insightPackFor } from "../lead-gap/insights.js";
import * as TR from "../trends/trends.rules.js";
import * as TM from "../trends/trends.model.js";
import { cityGroups, spendGuard } from "../trends/trends.job.js";
import { logger } from "../utils/logger.js";
import * as R from "./social.rules.js";
import * as M from "./social.model.js";
import * as AI from "./social.ai.js";

const SITE_ID = 1;

export class SocialError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

interface TopicIn {
  topic: string;
  why?: string | null;
  sources?: string[];
  source?: unknown;
  keyword?: string | null;
}

/** Drafts one post: AI text, checks, insert, then the link with utm_content=sp<id>. Returns the id (0 = already there). */
export async function makeDraft(p: { week: string; group: TR.CityGroup; channel: R.Channel; slot: number; origin: string; t: TopicIn; postOn: string; by: string; dedupeKey: string }) {
  if (await M.exists(p.dedupeKey)) return 0;
  const spend = await spendGuard();
  spend.budget.ensure(AI.EST_DRAFT_INR);
  const city = p.group.cities[0];
  const domain = await TM.siteDomain(SITE_ID);
  const wa = R.waCode(p.channel, p.group.key);
  // The real link needs the id; the model sees a placeholder that is swapped after the insert.
  const placeholder = domain ? `${domain}/?ref=social` : null;
  const r = await AI.draftPost(
    {
      channel: p.channel,
      city,
      topic: p.t.topic,
      why: p.t.why,
      sources: p.t.sources,
      waCode: wa.code,
      link: placeholder,
      insightPack: await insightPackFor([p.t.topic, p.t.keyword], city),
      brandFacts: await brandFactsFor(SITE_ID, [p.t.topic, city]),
    },
    spend.rate,
  );
  await spend.record("claude", r.inr);
  const id = await M.insertPost({
    week: p.week, cityKey: p.group.key, cityLabel: p.group.label, channel: p.channel, slot: p.slot, origin: p.origin, topic: p.t.topic,
    source: p.t.source ?? null, body: r.body, waCode: wa.code, postOn: p.postOn, checks: null, by: p.by, dedupeKey: p.dedupeKey,
  });
  if (!id) return 0;
  const link = R.postLink(domain ? `${domain}/` : null, p.channel, p.group.key, id);
  const body = placeholder && link ? { ...r.body, text: r.body.text.split(placeholder).join(link) } : r.body;
  const checks = R.checkPost(p.channel, body, wa.code);
  if (!wa.known) checks.notes.push(`The WhatsApp intake does not know the city code in ${wa.code}: leads from it will not be credited to a city`);
  await M.setLink(id, link);
  await M.updatePost(id, { body, postOn: p.postOn, posterId: null, checks }, p.by);
  return id;
}

/** Monday batch: FB ×3, IG ×3, WA Channel ×1 per city, topics from this week's trend brief, else the care-topic calendar. */
export async function runWeek(weekArg?: string, by = "job") {
  const week = weekArg && TR.isMonday(weekArg) ? weekArg : TR.weekOf();
  const out = { week, cities: 0, drafted: 0, skipped: 0, errors: 0, cap_reached: false };
  try {
    if (!(await M.installed())) return { ...out, skipped_all: "social_post table not created (migrations/008_social_queue.sql)" };
    const groups = await cityGroups();
    const briefs = await TM.briefsFor(week).catch(() => []);
    for (const g of groups) {
      out.cities += 1;
      const brief = briefs.find((b) => b.city_key === g.key);
      const topics: TopicIn[] = (brief?.topics ?? []).map((t, i) => ({
        topic: t.title, why: t.why, keyword: t.keyword, sources: t.sources.map((s) => s.title), source: { brief_id: brief!.id, topic_idx: i, urls: t.sources.map((s) => s.url).filter(Boolean) },
      }));
      const weekNo = Math.floor(Date.parse(`${week}T00:00:00Z`) / (7 * 86_400_000));
      for (let i = topics.length; i < R.WEEKLY_PLAN.length; i++) {
        const fb = TOPICS[(weekNo + i) % TOPICS.length];
        topics.push({ topic: fb.brief, source: { calendar: fb.key } });
      }
      for (let i = 0; i < R.WEEKLY_PLAN.length; i++) {
        const [channel, slot, offset] = R.WEEKLY_PLAN[i];
        try {
          const id = await makeDraft({
            week, group: g, channel, slot, origin: brief && i < (brief.topics?.length ?? 0) ? "trend" : "auto", t: topics[i],
            postOn: R.addDays(week, offset), by, dedupeKey: `${week}|${g.key}|${channel}|${slot}`,
          });
          if (id) out.drafted += 1;
          else out.skipped += 1;
        } catch (err: any) {
          if (err instanceof TR.CapReached) {
            out.cap_reached = true;
            break;
          }
          out.errors += 1;
          logger.error(`[social runWeek] ${g.key} ${channel}:`, err?.message);
        }
      }
      if (out.cap_reached) break;
    }
  } catch (err: any) {
    out.errors += 1;
    logger.error("[social runWeek]", err?.message);
  }
  console.log(`[social runWeek] ${JSON.stringify(out)}`);
  return out;
}

/** On demand: one channel, a typed topic or a trend topic. */
export async function draftOnDemand(p: { cityKey: string; channel: R.Channel; topic?: string; why?: string; briefId?: number; topicIdx?: number; postOn?: string; by: string }) {
  const group = (await cityGroups()).find((g) => g.key === p.cityKey);
  if (!group) throw new SocialError("Unknown city.", 400);
  let t: TopicIn;
  let origin = "manual";
  if (p.briefId != null) {
    const brief = await TM.getBrief(p.briefId);
    const topic = brief?.topics[p.topicIdx ?? -1];
    if (!brief || !topic) throw new SocialError("Trend topic not found.", 404);
    t = { topic: topic.title, why: topic.why, keyword: topic.keyword, sources: topic.sources.map((s) => s.title), source: { brief_id: brief.id, topic_idx: p.topicIdx, urls: topic.sources.map((s) => s.url).filter(Boolean) } };
    origin = "trend";
  } else {
    const topic = String(p.topic ?? "").trim();
    if (topic.length < 5) throw new SocialError("Give a topic of a few words.", 400);
    t = { topic: topic.slice(0, 200), why: p.why ? String(p.why).slice(0, 600) : null };
  }
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const postOn = p.postOn && /^\d{4}-\d{2}-\d{2}$/.test(p.postOn) && p.postOn >= today ? p.postOn : today;
  const id = await makeDraft({ week: TR.weekOf(Date.parse(`${postOn}T06:00:00Z`)), group, channel: p.channel, slot: 0, origin, t, postOn, by: p.by, dedupeKey: `od|${randomUUID()}` });
  return { id };
}
