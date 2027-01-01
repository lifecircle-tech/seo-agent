/**
 * Social queue (L7a) — API mounted at /seo-agent/social (requireAuth). Posting is always by hand:
 * a person copies the text, posts it and pastes the post URL back.
 *
 *   GET   /status                         { installed, today, enabled, channels, cities, counts }
 *   GET   /posts?week_of=&city_key=&status=&open=1   posts (+ due state, enquiries per post)
 *   POST  /posts                          { city_key, channel, topic?, why?, brief_id?, topic_idx?, post_on? } draft one now
 *   PATCH /posts/:id                      { text, title?, hashtags, post_on, poster_id? } edit → checks → back to draft
 *   POST  /posts/:id/approve              no blocks needed; self-approve allowed (user's decision)
 *   POST  /posts/:id/posted               { url } (WhatsApp Channel: { ticked: true }) → posted
 *   POST  /posts/:id/skip                 { reason }
 *   POST  /run                            { week_of? } the Monday batch now
 */
import { replyWithin, STILL_RUNNING } from "../services/reply-within.js";
import { Router, Request, Response } from "express";
import { AuthRequest, requireAuth } from "../../middleware/auth.middleware.js";
import { logger } from "../utils/logger.js";
import { CapReached } from "../trends/trends.rules.js";
import { cityGroups } from "../trends/trends.job.js";
import * as R from "./social.rules.js";
import * as M from "./social.model.js";
import { SocialError, draftOnDemand, runWeek } from "./social.service.js";

const userOf = (req: Request) => String((req as AuthRequest).user?.userId ?? "operator");
const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const isDay = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const fail = (res: Response, where: string, err: any) => {
  if (err instanceof CapReached) return res.status(409).json({ success: false, error: err.message });
  if (err instanceof SocialError) return res.status(err.status).json({ success: false, error: err.message });
  if (M.notInstalled(err)) return res.status(409).json({ success: false, error: "The social queue is not installed yet (seo_agent SQL 008 not run)." });
  logger.error(`[social ${where}] ${err?.message}`);
  res.status(500).json({ success: false, error: "Internal error" });
};
const idOf = (req: Request) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new SocialError("Bad post id.", 400);
  return id;
};
async function mustGet(id: number) {
  const p = await M.getPost(id);
  if (!p) throw new SocialError("Post not found.", 404);
  return p;
}
const withState = (p: M.PostRow, today: string, enq?: Map<number, number>) => ({
  ...p,
  label: R.CHANNELS[p.channel]?.label ?? p.channel,
  due: R.dueState(p.post_on, today, p.status),
  full_text: R.fullText(p.body),
  needs_url: (R.CHANNELS[p.channel]?.domains.length ?? 0) > 0,
  enquiries: enq?.get(p.id) ?? 0,
});

export function socialRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get("/status", async (_req, res) => {
    try {
      const installed = await M.installed();
      const today = todayIst();
      res.json({
        success: true,
        data: {
          installed,
          today,
          enabled: process.env.SOCIAL_QUEUE === "on",
          channels: R.CHANNEL_KEYS.map((k) => ({ key: k, ...R.CHANNELS[k] })),
          cities: await cityGroups().catch(() => []),
          counts: installed ? await M.counts(today) : [],
        },
      });
    } catch (err) {
      fail(res, "status", err);
    }
  });

  router.get("/posts", async (req, res) => {
    try {
      const today = todayIst();
      const q = req.query as Record<string, string | undefined>;
      const rows = await M.listPosts({
        week: isDay(q.week_of) ? q.week_of : null,
        cityKey: q.city_key ? String(q.city_key).slice(0, 60) : null,
        status: q.status && ["draft", "approved", "posted", "skipped"].includes(q.status) ? q.status : null,
        open: q.open === "1",
        today,
      });
      const enq = await M.enquiriesFor(rows.filter((r) => r.status === "posted").map((r) => r.id));
      res.json({ success: true, data: { today, posts: rows.map((p) => withState(p, today, enq)) } });
    } catch (err) {
      fail(res, "posts", err);
    }
  });

  router.post("/posts", async (req, res) => {
    try {
      const b = req.body ?? {};
      if (!R.CHANNEL_KEYS.includes(b.channel)) throw new SocialError("Pick a channel.", 400);
      const r = await draftOnDemand({
        cityKey: String(b.city_key ?? ""),
        channel: b.channel,
        topic: b.topic,
        why: b.why,
        briefId: b.brief_id != null ? Number(b.brief_id) : undefined,
        topicIdx: b.topic_idx != null ? Number(b.topic_idx) : undefined,
        postOn: b.post_on,
        by: userOf(req),
      });
      if (!r.id) throw new SocialError("The draft could not be saved.", 500);
      res.json({ success: true, data: withState((await M.getPost(r.id))!, todayIst()) });
    } catch (err) {
      fail(res, "draft", err);
    }
  });

  router.patch("/posts/:id", async (req, res) => {
    try {
      const id = idOf(req);
      const p = await mustGet(id);
      if (p.status === "posted" || p.status === "skipped") throw new SocialError("A posted or skipped post can't be edited.", 409);
      const b = req.body ?? {};
      const body = R.cleanBody(p.channel, { text: b.text ?? p.body.text, title: b.title ?? p.body.title, hashtags: b.hashtags ?? p.body.hashtags });
      const postOn = b.post_on === undefined ? p.post_on : b.post_on;
      if (!isDay(postOn)) throw new SocialError("Give the date as YYYY-MM-DD.", 400);
      const posterId = b.poster_id === undefined ? p.poster_id : b.poster_id == null || b.poster_id === "" ? null : Number(b.poster_id);
      if (posterId != null && (!Number.isInteger(posterId) || posterId <= 0)) throw new SocialError("Bad poster id.", 400);
      const checks = R.checkPost(p.channel, body, p.wa_code);
      if (!(await M.updatePost(id, { body, postOn, posterId, checks }, userOf(req)))) throw new SocialError("The post changed meanwhile: reload.", 409);
      res.json({ success: true, data: withState((await M.getPost(id))!, todayIst()) });
    } catch (err) {
      fail(res, "edit", err);
    }
  });

  router.post("/posts/:id/approve", async (req, res) => {
    try {
      const id = idOf(req);
      const p = await mustGet(id);
      if (p.status !== "draft") throw new SocialError("Only a draft can be approved.", 409);
      // Re-check now: the rules may have changed since the draft was made.
      const checks = R.checkPost(p.channel, p.body, p.wa_code);
      if (checks.blocks.length) return res.status(422).json({ success: false, error: "Fix the blocked items first.", blocks: checks.blocks });
      if (!(await M.approve(id, userOf(req)))) throw new SocialError("The post changed meanwhile: reload.", 409);
      res.json({ success: true, data: withState((await M.getPost(id))!, todayIst()) });
    } catch (err) {
      fail(res, "approve", err);
    }
  });

  router.post("/posts/:id/posted", async (req, res) => {
    try {
      const id = idOf(req);
      const p = await mustGet(id);
      if (p.status !== "approved") throw new SocialError("Approve the post before marking it posted.", 409);
      const needsUrl = R.CHANNELS[p.channel].domains.length > 0;
      let url: string | null = null;
      if (needsUrl) {
        url = String(req.body?.url ?? "").trim();
        if (!url || url.length > 500 || !R.postedUrlOk(p.channel, url))
          throw new SocialError(`Paste the https link of the post on ${R.CHANNELS[p.channel].label} (${R.CHANNELS[p.channel].domains.join(" / ")}).`, 400);
      } else if (req.body?.ticked !== true) {
        throw new SocialError("Tick that the update was posted on the WhatsApp Channel.", 400);
      }
      if (!(await M.markPosted(id, url, userOf(req)))) throw new SocialError("The post changed meanwhile: reload.", 409);
      res.json({ success: true, data: withState((await M.getPost(id))!, todayIst()) });
    } catch (err) {
      fail(res, "posted", err);
    }
  });

  router.post("/posts/:id/skip", async (req, res) => {
    try {
      const id = idOf(req);
      const reason = String(req.body?.reason ?? "").trim();
      if (reason.length < 3) throw new SocialError("Give a short reason.", 400);
      await mustGet(id);
      if (!(await M.skip(id, reason.slice(0, 300), userOf(req)))) throw new SocialError("Only a draft or approved post can be skipped.", 409);
      res.json({ success: true, data: withState((await M.getPost(id))!, todayIst()) });
    } catch (err) {
      fail(res, "skip", err);
    }
  });

  router.post("/run", async (req, res) => {
    try {
      const week = req.body?.week_of;
      const r = await replyWithin("social", () => runWeek(isDay(week) ? week : undefined, userOf(req)));
      res.json({ success: true, data: r.done ? r.result : { skipped_all: STILL_RUNNING } });
    } catch (err) {
      fail(res, "run", err);
    }
  });

  return router;
}
