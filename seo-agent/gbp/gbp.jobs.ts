/**
 * GBP engine (L5) — scheduled jobs (server.ts schedules them when CRON_ENABLED and GBP_ENGINE=on;
 * review asks additionally need GBP_REVIEW_ASKS=on because they message clients).
 *
 *   syncProfiles     daily   every profile the Google login sees → n_gbp_location; health flags;
 *                            a proposed clean name for a stuffed one (queue item gbp_profile_fix)
 *   syncInsights     daily   last 30 days of Performance metrics per profile → n_gbp_daily
 *                            (also on the page's Sync button); 30 so the 28-day totals are whole after one run
 *   syncReviews      hourly  reviews → n_gbp_review; reply drafts (last 30 days) → queue;
 *                            1-2 star (last 7 days) → Slack DM + mail to the gbp_low_review owners
 *   draftWeeklyPosts Monday  2 post drafts per mapped active profile → queue
 *   runReviewAsks    daily   day-15 and closure review asks + 3-day reminders (10:00-19:00 IST)
 *
 * Every job logs a one-line summary and never throws (one failing profile doesn't stop the rest).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { RowDataPacket } from "mysql2/promise";
import { pool } from "../../db.js";
import { createApproval } from "../controllers/approvals.controller.js";
import { isPhoneOptedOut } from "../../madhavi/models/lc-opt-out.model.js";
import { logger } from "../utils/logger.js";
import * as R from "./gbp.rules.js";
import * as model from "./gbp.model.js";
import * as google from "./gbp.google.js";
import * as drafts from "./gbp.drafts.js";
import * as notify from "./gbp.notify.js";
import { insightPackFor } from "../lead-gap/insights.js";

const SITE_ID = 1; // Life Circle in seo_agent.sites
const MODULE = "gbp-manager";
const LOW_QUEUE = "gbp_low_review";
const DRAFT_WINDOW_DAYS = 30;
const ALERT_WINDOW_DAYS = 7;
const screenUrl = () => `${(process.env.WEB_APP_URL || "https://mylifecircle.cloud").replace(/\/+$/, "")}/digital-marketing/gbp`;

const log = (job: string, summary: unknown) => console.log(`[gbp ${job}] ${JSON.stringify(summary)}`);

/** An open (pending/deferred, or rejected in the last 30 days) queue item of this type for this key. */
async function hasQueueItem(type: string, jsonPath: string, value: string, recentDays = 30): Promise<boolean> {
  const [r] = await pool.query<RowDataPacket[]>(
    `SELECT 1 FROM approvals
      WHERE type = ? AND JSON_UNQUOTE(JSON_EXTRACT(original_content, ?)) = ?
        AND (status IN ('pending', 'deferred', 'publishing') OR created_at >= NOW(3) - INTERVAL ? DAY)
      LIMIT 1`,
    [type, jsonPath, value, recentDays],
  );
  return r.length > 0;
}

async function queue(type: string, title: string, original: Record<string, unknown>, suggested: Record<string, unknown>, reason: string, priority = 2) {
  return createApproval({
    id: randomUUID(),
    site_id: SITE_ID,
    module: MODULE,
    type,
    priority,
    title: title.slice(0, 250),
    original_content: original,
    updated_content: suggested,
    reason,
    update_page: false,
    preview_url: null,
  } as any);
}

// ── Profiles + health ────────────────────────────────────────────────

export async function syncProfiles() {
  const out: { profiles: number; flagged: number; name_proposals: number; errors: number; error?: string } = { profiles: 0, flagged: 0, name_proposals: 0, errors: 0 };
  try {
    const now = R.istNow();
    const [locs, words, callNo] = await Promise.all([google.listAllLocations(), model.cityWords(), model.siteCallNumber()]);
    if (!locs.length) throw new Error("The Google login works but it sees no Business Profiles. Check that this Google account manages them.");
    for (const l of locs) {
      try {
        await model.upsertLocation(l, now);
        const flags = R.healthFlags(l, { siteCallNumber: callNo, cityWords: words });
        await model.setHealth(l.location_name, flags, now);
        out.profiles += 1;
        if (flags.length) out.flagged += 1;
        const active = /life\s*circle/i.test(l.title);
        if (active && flags.some((f) => f.code === "stuffed_name") && !(await hasQueueItem("gbp_profile_fix", "$.location_name", l.location_name))) {
          const title = R.cleanName(l.title, words);
          await queue(
            "gbp_profile_fix",
            `GBP name — ${l.locality || l.title}: "${title}"`,
            { location_name: l.location_name, title: l.title },
            { location_name: l.location_name, title },
            "Google may suspend a profile whose name carries keywords or a city. Approving renames the profile through the API; Google may review the change and ask to re-verify.",
          );
          out.name_proposals += 1;
        }
      } catch (err: any) {
        out.errors += 1;
        logger.error(`[gbp syncProfiles] ${l.location_name}:`, err?.message);
      }
    }
  } catch (err: any) {
    out.errors += 1;
    out.error = String(err?.message ?? err).slice(0, 300);
    logger.error("[gbp syncProfiles]", out.error);
  }
  log("syncProfiles", out);
  return out;
}

// ── Insights ─────────────────────────────────────────────────────────

export async function syncInsights(days = 30, fetchDaily = google.fetchDailyMetrics) {
  const out: { profiles: number; rows: number; errors: number; error?: string } = { profiles: 0, rows: 0, errors: 0 };
  const now = R.istNow();
  const to = R.addDays(R.istDay(), -1);
  const from = R.addDays(to, -(days - 1));
  try {
    for (const l of await model.listLocations()) {
      try {
        const resp = await fetchDaily(l.location_name, Object.keys(R.DAILY_METRICS), from, to);
        const rows = R.splitDaily(resp);
        await model.upsertDaily(l.location_name, rows, now);
        out.profiles += 1;
        out.rows += rows.length;
      } catch (err: any) {
        out.errors += 1;
        out.error ??= String(err?.message ?? err).slice(0, 300);
        logger.error(`[gbp syncInsights] ${l.location_name}:`, err?.message);
      }
    }
  } catch (err: any) {
    out.errors += 1;
    out.error ??= String(err?.message ?? err).slice(0, 300);
    logger.error("[gbp syncInsights]", err?.message);
  }
  log("syncInsights", out);
  return out;
}

// ── Reviews ──────────────────────────────────────────────────────────

export async function syncReviews() {
  const out = { profiles: 0, new_reviews: 0, drafted: 0, alerts: 0, errors: 0 };
  const now = R.istNow();
  const today = R.istDay();
  try {
    for (const l of (await model.listLocations()).filter((x) => Number(x.is_active) === 1)) {
      try {
        for (const g of await google.listReviews(l.account_name, l.location_name, 100)) {
          const reviewedOn = R.googleTimeToIst(g.createTime);
          if (!g.name || !reviewedOn) continue;
          const { isNew } = await model.upsertReview(
            {
              review_name: g.name,
              location_name: l.location_name,
              rating: R.STAR_TO_INT[g.starRating ?? ""] ?? 0,
              comment: g.comment ?? null,
              reviewer: g.reviewer?.isAnonymous ? "Anonymous" : (g.reviewer?.displayName ?? null),
              reviewed_on: reviewedOn,
              reply_text: g.reviewReply?.comment ?? null,
              replied_on: R.googleTimeToIst(g.reviewReply?.updateTime),
            },
            now,
          );
          if (isNew) out.new_reviews += 1;
        }
        out.profiles += 1;
      } catch (err: any) {
        out.errors += 1;
        logger.error(`[gbp syncReviews] ${l.location_name}:`, err?.message);
      }
    }

    // Reply drafts for recent unanswered reviews.
    for (const r of await model.reviewsToDraft(R.addDays(today, -DRAFT_WINDOW_DAYS))) {
      if (!(r.rating >= 1 && r.rating <= 5)) continue;
      try {
        const reply = await drafts.draftReply({ rating: r.rating, comment: r.comment });
        const flags = [...R.replyPrivacyLint(reply), ...R.claimsLint(reply)];
        const low = R.isLowRating(r.rating) && !r.cm_noted_on;
        const a = await queue(
          "gbp_review_reply",
          `GBP reply — ${r.rating}★ ${r.reviewer || "Anonymous"}`,
          { review_name: r.review_name, location_name: r.location_name, rating: r.rating, comment: r.comment, reviewer: r.reviewer },
          { review_name: r.review_name, reply, checks: flags },
          low
            ? "1-2 star review: the CM must save what was done on the GBP screen before this reply can be approved."
            : flags.length ? `Check before approving: ${flags.join("; ")}` : "Approving posts this reply on Google.",
          low ? 1 : 2,
        );
        await model.setDraft(r.review_name, a.id, low ? "waiting_cm" : "drafted", R.istNow());
        out.drafted += 1;
      } catch (err: any) {
        out.errors += 1;
        logger.error(`[gbp draftReply] ${r.review_name}:`, err?.message);
      }
    }

    // 1-2 star alerts.
    const lows = await model.lowReviewsToAlert(R.addDays(today, -ALERT_WINDOW_DAYS));
    if (lows.length) {
      const owners = await model.queueOwners(LOW_QUEUE, today);
      for (const r of lows) {
        const text = notify.lowReviewText(r, screenUrl());
        let reached = 0;
        for (const o of owners) {
          const sid = await model.slackIdFor(o.emp_id);
          if (sid && (await notify.slackDm(sid, text)) === "sent") reached += 1;
          if (o.email && (await notify.sendMail(o.email, `${r.rating}★ Google review — ${r.cities || r.title}`, notify.lowReviewMail(text))) === "sent") reached += 1;
        }
        // Marked even when nobody was reachable: the Pending Actions queue and digest still carry it.
        await model.markAlerted(r.review_name, R.istNow());
        out.alerts += reached ? 1 : 0;
        if (!owners.length) console.warn(`[gbp syncReviews] no owners for ${LOW_QUEUE}: set them on the Pending Actions owners screen`);
      }
    }
  } catch (err: any) {
    out.errors += 1;
    logger.error("[gbp syncReviews]", err?.message);
  }
  log("syncReviews", out);
  return out;
}

// ── Weekly posts ─────────────────────────────────────────────────────

function withUtm(url: string | null, city: string): string | null {
  if (!url || !/^https:\/\//i.test(url)) return null;
  try {
    const u = new URL(url);
    u.searchParams.set("utm_source", "gbp");
    u.searchParams.set("utm_medium", "organic");
    u.searchParams.set("utm_campaign", city.toLowerCase().replace(/[^a-z]+/g, "-"));
    return u.toString();
  } catch (_) {
    return null;
  }
}

/** Monday: 2 drafts per mapped, active profile (Hyderabad + Secunderabad share one profile → one set). */
export async function draftWeeklyPosts(weekStart = R.istDay()) {
  const out = { profiles: 0, drafted: 0, skipped: 0, errors: 0 };
  try {
    const map = await model.cityMap();
    const byLoc = new Map<string, string[]>();
    for (const c of map) if (c.location_name && Number(c.is_active) === 1) byLoc.set(c.location_name, [...(byLoc.get(c.location_name) ?? []), c.city]);
    let slot = 0;
    for (const [locationName, cities] of byLoc) {
      slot += 1;
      if (await hasQueueItem("gbp_post", "$.week_of", `${weekStart}|${locationName}`, 6)) { out.skipped += 1; continue; }
      const loc = await model.getLocation(locationName);
      if (!loc) continue;
      const city = cities[0];
      const url = withUtm(loc.website, city);
      out.profiles += 1;
      for (const topic of R.weekTopics(weekStart, slot)) {
        try {
          const summary = await drafts.draftPost({ city, topic: topic.brief, pageUrl: url, insightPack: await insightPackFor([topic.brief], city) });
          const flags = R.claimsLint(summary);
          const body: Record<string, unknown> = { languageCode: "en", topicType: "STANDARD", summary };
          if (url) body.callToAction = { actionType: "LEARN_MORE", url };
          await queue(
            "gbp_post",
            `GBP post — ${cities.join(" + ")}: ${topic.key.replace(/_/g, " ")}`,
            { week_of: `${weekStart}|${locationName}`, location_name: locationName, city, topic: topic.key },
            { account_name: loc.account_name, location_name: locationName, summary, post_body: body, checks: flags },
            flags.length ? `Edit before approving: ${flags.join("; ")}` : "Approving publishes this update on the profile.",
            3,
          );
          out.drafted += 1;
        } catch (err: any) {
          out.errors += 1;
          logger.error(`[gbp draftPost] ${locationName}:`, err?.message);
        }
      }
    }
  } catch (err: any) {
    out.errors += 1;
    logger.error("[gbp draftWeeklyPosts]", err?.message);
  }
  log("draftWeeklyPosts", out);
  return out;
}

/**
 * Trend watch (L7t) "Draft it → GBP post": one post draft for the first mapped, active profile of the
 * city group, into the same GBP queue (approving publishes). Deduped per trend topic for 30 days.
 */
export async function queueTrendPost(p: { cities: string[]; label: string; title: string; why: string; trendKey: string }): Promise<{ id: string } | { error: string }> {
  if (await hasQueueItem("gbp_post", "$.trend_topic", p.trendKey, 30)) return { error: "A GBP post for this topic is already in the queue." };
  const wanted = p.cities.map((c) => c.toLowerCase());
  const row = (await model.cityMap()).find((c) => c.location_name && Number(c.is_active) === 1 && wanted.includes(c.city.toLowerCase()));
  if (!row?.location_name) return { error: `No active Google profile is mapped for ${p.label}.` };
  const loc = await model.getLocation(row.location_name);
  if (!loc) return { error: `No active Google profile is mapped for ${p.label}.` };
  const url = withUtm(loc.website, row.city);
  const summary = await drafts.draftPost({ city: row.city, topic: `${p.title}. ${p.why}`, pageUrl: url, insightPack: await insightPackFor([p.title], row.city) });
  const flags = R.claimsLint(summary);
  const body: Record<string, unknown> = { languageCode: "en", topicType: "STANDARD", summary };
  if (url) body.callToAction = { actionType: "LEARN_MORE", url };
  const a = await queue(
    "gbp_post",
    `GBP post — ${p.label}: ${p.title}`,
    { trend_topic: p.trendKey, location_name: row.location_name, city: row.city, topic: "trend" },
    { account_name: loc.account_name, location_name: row.location_name, summary, post_body: body, checks: flags },
    flags.length ? `Edit before approving: ${flags.join("; ")}` : "From the trend brief. Approving publishes this update on the profile.",
    3,
  );
  return { id: String(a.id) };
}

// ── Review asks ──────────────────────────────────────────────────────

export async function runReviewAsks(nowArg?: string) {
  const now = nowArg ?? R.istNow();
  const today = now.slice(0, 10);
  const out = { candidates: 0, sent: 0, skipped: 0, waiting: 0, failed: 0, reminders: 0, errors: 0 };
  if (!R.inSendHours(now)) {
    log("runReviewAsks", { ...out, note: "outside 10:00-19:00 IST" });
    return out;
  }
  try {
    const cityName = new Map((await model.cityMap()).map((c) => [c.city_id, c.city]));
    const candidates = [...(await model.dueDay15(today)), ...(await model.dueClosures(today))];
    out.candidates = candidates.length;
    for (const c of candidates) {
      try {
        const loc = await model.locationForCity(c.city_id);
        const link = loc ? R.reviewUrl(loc) : null;
        const phone = R.waNumber(c.phone);
        const email = R.validEmail(c.email);
        const facts = await model.ratingFacts(c.user_id, c.term_id);
        // A closure waits up to 7 days for the exit feedback before the older rating decides.
        if (c.kind === "closure" && !facts.exit && c.term_day && c.term_day > R.addDays(today, -R.ASK.exitWaitDays)) {
          out.waiting += 1;
          continue;
        }
        const rating = c.kind === "closure" && facts.exit ? facts.exit : facts.latest;
        const optedOut = phone ? await isPhoneOptedOut(phone) : false;
        const decision = R.askDecision({
          hasProfile: Boolean(link),
          phone,
          email,
          optedOut,
          asksLast90Days: await model.asksLast90Days(c.user_id, now),
          openAction: facts.openAction,
          score5: rating?.score_5 ?? null,
          wouldRecommend: rating?.would_recommend ?? null,
        });
        const base = {
          source_key: c.source_key, kind: c.kind, user_id: c.user_id, booking_id: c.booking_id, term_id: c.term_id,
          city_id: c.city_id, location_name: loc?.location_name ?? null, token: randomBytes(16).toString("hex"), created_on: now,
        };
        if (!decision.send) {
          await model.insertAsk({ ...base, status: "skipped", skip_reason: decision.reason, wa_status: null, mail_status: null, sent_on: null });
          out.skipped += 1;
          continue;
        }
        await model.insertAsk({ ...base, status: "failed", skip_reason: null, wa_status: "pending", mail_status: "pending", sent_on: null });
        const p = { firstName: R.firstName(c.first_name), city: cityName.get(Number(c.city_id)) || "your city", link: notify.askLink(base.token, link!) };
        const wa = phone && !optedOut ? await notify.sendAskWhatsapp(phone, p) : "not_sent";
        const m = email ? notify.askMailHtml(p) : null;
        const mail = email && m ? await notify.sendMail(email, m.subject, m.html) : "not_sent";
        const ok = wa === "sent" || mail === "sent";
        await model.setAskResult(c.source_key, { status: ok ? "sent" : "failed", wa_status: wa, mail_status: mail, sent_on: ok ? R.istNow() : null });
        if (ok) out.sent += 1; else out.failed += 1;
      } catch (err: any) {
        out.errors += 1;
        logger.error(`[gbp runReviewAsks] ${c.source_key}:`, err?.message);
      }
    }

    // Reminders: 3 days after a sent ask whose link wasn't opened.
    for (const a of await model.remindersDue(now)) {
      if (!R.reminderDue(a, now)) continue;
      try {
        const loc = await model.getLocation(a.location_name);
        const link = loc ? R.reviewUrl(loc) : null;
        if (!link) continue;
        const p = { firstName: R.firstName(a.first_name), city: (loc?.cities || "").split(",")[0] || "your city", link: notify.askLink(a.token, link) };
        const phone = R.waNumber(a.phone);
        if (phone && a.wa_status === "sent" && !(await isPhoneOptedOut(phone))) await notify.sendAskWhatsapp(phone, p, true);
        const email = R.validEmail(a.email);
        if (email) {
          const m = notify.askMailHtml(p, true);
          await notify.sendMail(email, m.subject, m.html);
        }
        await model.markReminded(a.id, R.istNow());
        out.reminders += 1;
      } catch (err: any) {
        out.errors += 1;
        logger.error(`[gbp reminder] ${a.id}:`, err?.message);
      }
    }
  } catch (err: any) {
    out.errors += 1;
    logger.error("[gbp runReviewAsks]", err?.message);
  }
  log("runReviewAsks", out);
  return out;
}
