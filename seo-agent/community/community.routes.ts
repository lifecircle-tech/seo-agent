/**
 * Community finder (L7b) — API mounted at /seo-agent/community (requireAuth). Posting is always by hand,
 * by a named staff profile that discloses it works at Life Circle (S1, S2).
 *
 *   GET   /status                          { installed, enabled, today, week_of, cities, week (vs target), open, runs, spend }
 *   GET   /threads?status=&city_key=&site=  open list by default (new / drafted / approved) + enquiries on posted
 *   POST  /threads                         { url, text, city_key, group_id? } paste a post found by hand → drafted
 *   POST  /threads/:id/draft               { profile_id? } draft / redraft
 *   PATCH /threads/:id                     { answer, profile_id? } edit → checks → drafted
 *   POST  /threads/:id/approve             no blocks needed; self-approve allowed
 *   POST  /threads/:id/posted              { url } on the site's own domain
 *   POST  /threads/:id/skip                { reason }
 *   GET   /profiles  POST /profiles  PATCH /profiles/:id
 *   GET   /groups    POST /groups    PATCH /groups/:id
 *   POST  /run                             { day? } today's search now
 */
import { replyWithin, STILL_RUNNING } from "../services/reply-within.js";
import { Router, Request, Response } from "express";
import { AuthRequest, requireAuth } from "../../middleware/auth.middleware.js";
import { logger } from "../utils/logger.js";
import { CapReached, weekOf, monthOf } from "../trends/trends.rules.js";
import { spentThisMonth } from "../trends/trends.model.js";
import { CAP_INR, cityGroups } from "../trends/trends.job.js";
import { enquiriesFor } from "../social/social.model.js";
import * as R from "./community.rules.js";
import * as M from "./community.model.js";
import { CommunityError, draftThread, pasteThread, runDay, todayIst } from "./community.service.js";

const userOf = (req: Request) => String((req as AuthRequest).user?.userId ?? "operator");
const fail = (res: Response, where: string, err: any) => {
  if (err instanceof CapReached) return res.status(409).json({ success: false, error: err.message });
  if (err instanceof CommunityError) return res.status(err.status).json({ success: false, error: err.message });
  if (M.notInstalled(err)) return res.status(409).json({ success: false, error: "The community finder is not installed yet (seo_agent SQL 009 not run)." });
  logger.error(`[community ${where}] ${err?.message}`);
  res.status(500).json({ success: false, error: "Internal error" });
};
const idOf = (req: Request) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new CommunityError("Bad id.", 400);
  return id;
};
async function mustGet(id: number) {
  const t = await M.getThread(id);
  if (!t) throw new CommunityError("Thread not found.", 404);
  return t;
}
const withMeta = (t: M.ThreadRow | null, enq?: Map<number, number>) => t && { ...t, site_label: R.SITES[t.site]?.label ?? t.site, enquiries: enq?.get(t.id) ?? 0 };
const httpsOrNull = (v: unknown) => {
  const s = String(v ?? "").trim();
  if (!s) return null;
  return /^https:\/\/\S{4,490}$/.test(s) ? s : undefined;
};

function profileInput(b: any, partial: boolean): Record<string, unknown> | string {
  const out: Record<string, unknown> = {};
  if (b.site !== undefined || !partial) {
    if (!R.SITE_KEYS.includes(b.site)) return "Pick Quora, Reddit or Facebook.";
    out.site = b.site;
  }
  if (b.name !== undefined || !partial) {
    const n = String(b.name ?? "").trim();
    if (n.length < 2 || n.length > 80) return "Enter the person's real name.";
    out.name = n;
  }
  if (b.role_line !== undefined || !partial) {
    const r = String(b.role_line ?? "").trim();
    if (r.length < 10 || r.length > 200 || !/life\s?circle/i.test(r)) return 'The affiliation line must say Life Circle, e.g. "I lead care operations at Life Circle."';
    out.role_line = r;
  }
  if (b.profile_url !== undefined) {
    const u = httpsOrNull(b.profile_url);
    if (u === undefined) return "The profile link must start with https://";
    out.profile_url = u;
  }
  if (b.active !== undefined) out.active = b.active ? 1 : 0;
  return out;
}
function groupInput(b: any, partial: boolean, keys: string[]): Record<string, unknown> | string {
  const out: Record<string, unknown> = {};
  if (b.city_key !== undefined || !partial) {
    if (!keys.includes(String(b.city_key))) return "Pick a city.";
    out.city_key = String(b.city_key);
  }
  if (b.name !== undefined || !partial) {
    const n = String(b.name ?? "").trim();
    if (n.length < 2 || n.length > 160) return "Enter the group's name.";
    out.name = n;
  }
  if (b.url !== undefined) {
    const u = httpsOrNull(b.url);
    if (u === undefined) return "The group link must start with https://";
    out.url = u;
  }
  if (b.rules_note !== undefined) out.rules_note = String(b.rules_note ?? "").trim().slice(0, 500) || null;
  if (b.active !== undefined) out.active = b.active ? 1 : 0;
  return out;
}

export function communityRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get("/status", async (_req, res) => {
    try {
      const installed = await M.installed();
      const today = todayIst();
      const week = weekOf();
      const cities = await cityGroups().catch(() => []);
      const month = monthOf();
      const spent = await spentThisMonth(month).catch(() => ({ total: 0, by: [] }));
      res.json({
        success: true,
        data: {
          installed,
          enabled: process.env.COMMUNITY_FINDER === "on",
          today,
          week_of: week,
          cities,
          sites: R.SITE_KEYS.map((k) => ({ key: k, ...R.SITES[k] })),
          target: R.WEEK_TARGET,
          week: installed ? R.weekProgress(await M.postedSince(week), cities.map((c) => c.key)) : [],
          open: installed ? await M.openCounts() : {},
          runs: installed ? await M.listRuns(7) : [],
          spend: { month, cap_inr: CAP_INR, spent_inr: spent.total },
        },
      });
    } catch (err) {
      fail(res, "status", err);
    }
  });

  router.get("/threads", async (req, res) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const statuses = ["new", "drafted", "approved", "posted", "skipped", "expired"];
      const status = q.status && statuses.includes(q.status) ? q.status : null;
      const rows = await M.listThreads({
        open: !status,
        status,
        cityKey: q.city_key ? String(q.city_key).slice(0, 60) : null,
        site: q.site && R.SITE_KEYS.includes(q.site as R.Site) ? q.site : null,
      });
      const enq = await enquiriesFor(rows.filter((r) => r.status === "posted").map((r) => r.id), "cf");
      res.json({ success: true, data: rows.map((t) => withMeta(t, enq)) });
    } catch (err) {
      fail(res, "threads", err);
    }
  });

  router.post("/threads", async (req, res) => {
    try {
      const b = req.body ?? {};
      const r = await pasteThread({ url: String(b.url ?? ""), text: String(b.text ?? ""), cityKey: String(b.city_key ?? ""), groupId: b.group_id ? Number(b.group_id) : null, by: userOf(req) });
      res.json({ success: true, data: { existed: r.existed, thread: withMeta(r.thread) } });
    } catch (err) {
      fail(res, "paste", err);
    }
  });

  router.post("/threads/:id/draft", async (req, res) => {
    try {
      const pid = req.body?.profile_id ? Number(req.body.profile_id) : null;
      res.json({ success: true, data: withMeta(await draftThread(idOf(req), userOf(req), pid)) });
    } catch (err) {
      fail(res, "draft", err);
    }
  });

  router.patch("/threads/:id", async (req, res) => {
    try {
      const id = idOf(req);
      const t = await mustGet(id);
      if (!["new", "drafted", "approved"].includes(t.status)) throw new CommunityError("This thread is closed.", 409);
      const answer = String(req.body?.answer ?? "").replace(/\r/g, "").trim().slice(0, 6000);
      let profileId = t.profile_id;
      if (req.body?.profile_id !== undefined) {
        profileId = req.body.profile_id ? Number(req.body.profile_id) : null;
        if (profileId) {
          const p = await M.getProfile(profileId);
          if (!p || !p.active || p.site !== t.site) throw new CommunityError(`Pick an active ${R.SITES[t.site].label} profile.`, 400);
        }
      }
      const checks = R.checkAnswer(t.site, answer, t.wa_code);
      if (!profileId) checks.notes.push("No profile assigned: pick who will post it");
      if (!(await M.saveDraft(id, { answer, checks, profileId, link: null }, userOf(req)))) throw new CommunityError("The thread changed meanwhile: reload.", 409);
      res.json({ success: true, data: withMeta(await M.getThread(id)) });
    } catch (err) {
      fail(res, "edit", err);
    }
  });

  router.post("/threads/:id/approve", async (req, res) => {
    try {
      const id = idOf(req);
      const t = await mustGet(id);
      if (t.status !== "drafted") throw new CommunityError("Only a drafted answer can be approved.", 409);
      const checks = R.checkAnswer(t.site, t.answer ?? "", t.wa_code);
      if (checks.blocks.length) return res.status(422).json({ success: false, error: "Fix the blocked items first.", blocks: checks.blocks });
      if (!t.profile_id) throw new CommunityError("Assign the profile that will post it first.", 409);
      if (!(await M.approve(id, userOf(req)))) throw new CommunityError("The thread changed meanwhile: reload.", 409);
      res.json({ success: true, data: withMeta(await M.getThread(id)) });
    } catch (err) {
      fail(res, "approve", err);
    }
  });

  router.post("/threads/:id/posted", async (req, res) => {
    try {
      const id = idOf(req);
      const t = await mustGet(id);
      if (t.status !== "approved") throw new CommunityError("Approve the answer before marking it posted.", 409);
      const url = String(req.body?.url ?? "").trim();
      if (!url || url.length > 1000 || !R.postedUrlOk(t.site, url))
        throw new CommunityError(`Paste the https link of your answer on ${R.SITES[t.site].label} (${R.SITES[t.site].domains.join(" / ")}).`, 400);
      if (!(await M.markPosted(id, url, userOf(req)))) throw new CommunityError("The thread changed meanwhile: reload.", 409);
      res.json({ success: true, data: withMeta(await M.getThread(id)) });
    } catch (err) {
      fail(res, "posted", err);
    }
  });

  router.post("/threads/:id/skip", async (req, res) => {
    try {
      const id = idOf(req);
      const reason = String(req.body?.reason ?? "").trim();
      if (reason.length < 3) throw new CommunityError("Give a short reason.", 400);
      await mustGet(id);
      if (!(await M.skip(id, reason.slice(0, 300), userOf(req)))) throw new CommunityError("This thread is already closed.", 409);
      res.json({ success: true, data: withMeta(await M.getThread(id)) });
    } catch (err) {
      fail(res, "skip", err);
    }
  });

  router.get("/profiles", async (_req, res) => {
    try {
      res.json({ success: true, data: await M.listProfiles() });
    } catch (err) {
      fail(res, "profiles", err);
    }
  });
  router.post("/profiles", async (req, res) => {
    try {
      const d = profileInput(req.body ?? {}, false);
      if (typeof d === "string") throw new CommunityError(d, 400);
      res.json({ success: true, data: { id: await M.saveProfile(null, d, userOf(req)) } });
    } catch (err) {
      fail(res, "profile add", err);
    }
  });
  router.patch("/profiles/:id", async (req, res) => {
    try {
      const d = profileInput(req.body ?? {}, true);
      if (typeof d === "string") throw new CommunityError(d, 400);
      if (!(await M.saveProfile(idOf(req), d, userOf(req)))) throw new CommunityError("Profile not found.", 404);
      res.json({ success: true, data: { ok: true } });
    } catch (err) {
      fail(res, "profile edit", err);
    }
  });

  router.get("/groups", async (_req, res) => {
    try {
      res.json({ success: true, data: await M.listGroups() });
    } catch (err) {
      fail(res, "groups", err);
    }
  });
  router.post("/groups", async (req, res) => {
    try {
      const keys = (await cityGroups()).map((c) => c.key);
      const d = groupInput(req.body ?? {}, false, keys);
      if (typeof d === "string") throw new CommunityError(d, 400);
      res.json({ success: true, data: { id: await M.saveGroup(null, d, userOf(req)) } });
    } catch (err) {
      fail(res, "group add", err);
    }
  });
  router.patch("/groups/:id", async (req, res) => {
    try {
      const keys = (await cityGroups()).map((c) => c.key);
      const d = groupInput(req.body ?? {}, true, keys);
      if (typeof d === "string") throw new CommunityError(d, 400);
      if (!(await M.saveGroup(idOf(req), d, userOf(req)))) throw new CommunityError("Group not found.", 404);
      res.json({ success: true, data: { ok: true } });
    } catch (err) {
      fail(res, "group edit", err);
    }
  });

  router.post("/run", async (req, res) => {
    try {
      const day = req.body?.day;
      const r = await replyWithin("community", () => runDay(typeof day === "string" ? day : undefined, userOf(req)));
      res.json({ success: true, data: r.done ? r.result : { skipped_all: STILL_RUNNING } });
    } catch (err) {
      fail(res, "run", err);
    }
  });

  return router;
}
