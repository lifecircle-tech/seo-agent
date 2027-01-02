/**
 * Approval Queue API — Express + Socket.io entry point.
 * Routes  → src/api/routes/
 * DB logic → src/api/controllers/
 */

import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import { createServer } from "node:http";
import { Server as SocketIOServer } from "socket.io";
import cors from "cors";
import { defineJob, startWatchdog } from "./seo-agent/jobs/runner.js";
import "./seo-agent/jobs/budget.js"; // registers the Claude spend counter

// Lifecircle MCPs
import { mountMcpRoutes } from "./MCPs/server/httpTransport";
import { requireInternalToken, verifyWebToken } from "./middleware/auth.middleware.js";
import { hasForm, SEO_ACCESS } from "./middleware/seo-access.js";
import { madhavi_server } from "./madhavi/server";
    
import { seoAgentRouter } from "./seo-agent/routes/index";
import { approvalsRouter } from "./seo-agent/routes/approvals.routes.js";
import { alertsRouter } from "./seo-agent/routes/alerts.routes.js";
import { configRouter } from "./seo-agent/routes/config.routes.js";
import { sitesRouter } from "./seo-agent/routes/sites.routes.js";
import { pageContentRouter } from "./seo-agent/routes/page-content.routes.js";
import { initSEOModels } from "./seo-agent/models/index.js";
import { pool } from "./db.js";
import { maltiRouter, initMalti } from "./malti/index.js";
import madhaviRouter from "./madhavi/routes/index";

// Daily orchestrators
import { dailyTechnicalAudit } from "./seo-agent/orchestrators/daily.js";
import { dailyOpportunityTasks } from "./seo-agent/orchestrators/daily_opportunity_tasks.js";

// Weekly orchestrators
import { weeklyTasks } from "./seo-agent/orchestrators/weekly.js";
import { weeklyPageChecker } from "./seo-agent/orchestrators/weekly_page_checker.js";
import { weeklyBacklinksMonitorTasks } from "./seo-agent/orchestrators/weekly_backlinks_monitor.js";
import { weeklySitemapAdsTasks } from "./seo-agent/orchestrators/weekly_sitemaps_ads_tasks.js";
import { weeklyPerformanceCheck } from "./seo-agent/orchestrators/weekly_performance_check";

// Monthly orchestrators
import { monthlyDiscovery } from "./seo-agent/orchestrators/monthly-discovery.js";
import { monthlyAudit } from "./seo-agent/orchestrators/monthly_audit.js";
import { opportunityContentGeneration } from "./seo-agent/orchestrators/monthly_opportunity_content";

// Quaterly orchestrators
import { dailyWPPagesTasks } from "./seo-agent/orchestrators/daily_wp_pages_analyser.js";

// Services
import {
  checkPageContents,
  updateNewKeywordsToFalse,
} from "./seo-agent/services/schedulers.service.js";
import { measureDueChanges } from "./seo-agent/services/change-impact.service.js";
import { weeklyConsolidationSuggestions } from "./seo-agent/orchestrators/weekly_consolidation.js";
import { snapshotKeywordRanks } from "./seo-agent/services/rank-history.service.js";
import { syncProfiles, syncInsights, syncReviews, draftWeeklyPosts, runReviewAsks } from "./seo-agent/gbp/gbp.jobs.js";
import { runWeek as runTrendWeek } from "./seo-agent/trends/trends.job.js";
import { runWeek as runSocialWeek } from "./seo-agent/social/social.service.js";
import { runDay as runCommunityDay } from "./seo-agent/community/community.service.js";
import { runWeekly as runLearnWeekly } from "./seo-agent/learn/learn.service.js";

// ── Scheduled jobs ────────────────────────────────────────────────────
// These call Claude, DataForSEO and publish to WordPress. Set CRON_ENABLED=false
// on QA / local copies so starting the server does not run them.
const CRON_ENABLED = process.env.CRON_ENABLED !== "false";
console.log(`[startup] scheduled jobs ${CRON_ENABLED ? "ENABLED" : "disabled (CRON_ENABLED=false)"}`);

// Every job goes through the Step 0b runner (seo-agent/jobs/runner.ts): MySQL lock per job (one run across
// instances), noOverlap, a seo_job_run row per run, Slack alert on failure or a missed run, and the monthly
// Claude / DataForSEO caps (SEO_CAP_CLAUDE_INR, SEO_CAP_DFS_INR). Times are IST. A job that is off is still
// listed on the Jobs page with the reason.
const OFF_CRON = "CRON_ENABLED=false";
const flag = (name: string) => process.env[name] === "on";
const job = (key: string, name: string, expr: string, fn: () => Promise<unknown>, needs?: string) =>
  defineJob(key, name, expr, fn, {
    on: CRON_ENABLED && (!needs || flag(needs)),
    off: !CRON_ENABLED ? OFF_CRON : needs ? `${needs} is not on` : null,
  });

// 07:15, not 08:00: on the 1st it ran together with Monthly Audit, and on 1 Jan 2027 WordPress lost its database then
job("wp_pages_meta", "Daily WP Pages Meta Checker", "15 7 * 1,4,7,10 1,3,5", () => dailyWPPagesTasks());
job("weekly_tasks", "Weekly Tasks", "30 8 * * 1", () => weeklyTasks());
job("weekly_sitemaps_ads", "Weekly Sitemaps-Ads Tasks", "45 7 * * 1", () => weeklySitemapAdsTasks());
job("weekly_backlinks", "Weekly Backlink Monitor Tasks", "0 10 * * 1", () => weeklyBacklinksMonitorTasks());
job("monthly_discovery", "Monthly Discovery", "0 7 1 * *", async () => {
  await updateNewKeywordsToFalse(); // before discovery marks this month's new keywords (was a race)
  await monthlyDiscovery();
});
// Page generation from opportunities (monthly_opportunity_content) stays off, as before.
void opportunityContentGeneration;
job("monthly_audit", "Monthly Audit", "0 8 1 * *", () => monthlyAudit());
job("weekly_page_performance", "Weekly Page and Performance Checker", "0 9 * * 1", async () => {
  await weeklyPageChecker();
  await weeklyPerformanceCheck();
  await weeklyConsolidationSuggestions();
});
job("daily_audit_opportunities", "Daily Technical SEO Audit and Opportunity Tasks", "0 10 * * *", async () => {
  await dailyTechnicalAudit();
  await dailyOpportunityTasks();
});
job("check_page_contents", "Check Page Contents", "0 18 * * *", () => checkPageContents());
// Weekly ranking history — after the Monday 08:30 weekly job has refreshed keyword positions
job("rank_snapshot", "Weekly Keyword Rank Snapshot", "0 12 * * 1", () => snapshotKeywordRanks());
// Before/after Search Console results for published changes (28 days after + GSC lag)
job("measure_change_impact", "Measure Change Impact", "30 6 * * *", () => measureDueChanges());

// ── Google Business Profile engine (L5) — needs server migration 20261229003; review asks message clients.
const GBP_REVIEW_ASKS = flag("GBP_ENGINE") && flag("GBP_REVIEW_ASKS");
console.log(`[startup] GBP engine ${flag("GBP_ENGINE") ? "on" : "off (GBP_ENGINE)"}, review asks ${GBP_REVIEW_ASKS ? "on" : "off (GBP_REVIEW_ASKS)"}`);
job("gbp_profiles", "GBP profile sync + health", "30 6 * * *", () => syncProfiles(), "GBP_ENGINE");
job("gbp_insights", "GBP daily insights", "0 7 * * *", () => syncInsights(), "GBP_ENGINE");
job("gbp_reviews", "GBP reviews, reply drafts, low-rating alerts", "15 8-21 * * *", () => syncReviews(), "GBP_ENGINE");
job("gbp_posts", "GBP weekly post drafts", "0 8 * * 1", () => draftWeeklyPosts(), "GBP_ENGINE");
defineJob("gbp_review_asks", "GBP review asks + reminders", "0 11 * * *", () => runReviewAsks(), {
  on: CRON_ENABLED && GBP_REVIEW_ASKS,
  off: !CRON_ENABLED ? OFF_CRON : "GBP_ENGINE and GBP_REVIEW_ASKS must both be on",
});

// Trend watch (L7t, SQL 007), social queue (L7a, SQL 008), community finder (L7b, SQL 009), learn weekly (L8, SQL 010).
job("trend_watch", "Trend watch weekly brief", "0 7 * * 1", () => runTrendWeek(), "TREND_WATCH");
job("social_queue", "Social queue weekly drafts", "30 7 * * 1", () => runSocialWeek(), "SOCIAL_QUEUE");
job("community_finder", "Community finder daily", "0 8 * * *", () => runCommunityDay(), "COMMUNITY_FINDER");
job("learn_weekly", "Learn weekly report", "0 9 * * 1", () => runLearnWeekly(), "LEARN_WEEKLY");

startWatchdog();

// ── CORS — allow DASHBOARD_URL explicitly; in dev allow any localhost port
//    so Next.js hot-reload port changes never break the dashboard
const DASHBOARD_ORIGIN = process.env.DASHBOARD_URL ?? "http://localhost:3001";

const EXTRA_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // server-to-server calls have no Origin header
  if (origin === DASHBOARD_ORIGIN) return true;
  if (EXTRA_ORIGINS.includes(origin)) return true;
  if (
    process.env.NODE_ENV !== "production" &&
    /^http:\/\/localhost:\d+$/.test(origin)
  )
    return true;
  return false;
}

const corsOptions = {
  origin: (
    origin: string | undefined,
    cb: (err: Error | null, allow?: boolean) => void,
  ) => cb(null, isAllowedOrigin(origin)),
  methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
};

// ── App + Socket.io ───────────────────────────────────────────────────
const app = express();
const httpServer = createServer(app);

const io = new SocketIOServer(httpServer, {
  cors: { ...corsOptions, methods: ["GET", "POST"] },
});

app.use(cors(corsOptions));
app.use(express.json());

app.use((req, _res, next) => {
  console.log(
    `[${new Date().toLocaleString()}] [${req.method}] ${req.originalUrl}, ${JSON.stringify(req.query)}`,
  );
  next();
});

mountMcpRoutes(app);

// ── Routes ────────────────────────────────────────────────────────────
app.use("/seo-agent", seoAgentRouter(io));
app.use("/approvals", approvalsRouter(io));
app.use("/alerts", alertsRouter(io));
app.use("/contents", pageContentRouter(io));
app.use("/config", configRouter);
app.use("/sites", sitesRouter);
app.use("/malti", maltiRouter);
app.use("/madhavi", madhaviRouter);

// ── Health ────────────────────────────────────────────────────────────
app.get("/health", async (_req: Request, res: Response) => {
  try {
    await pool.query("SELECT 1");
    res.json({
      success: true,
      status: "ok",
      service: "approvals-api",
      db: "mysql",
      clients: io.engine.clientsCount,
      uptime: process.uptime(),
    });
  } catch (err) {
    res.status(503).json({ success: false, status: "error", db: String(err) });
  }
});

// ── POST /emit — called by MCP servers / orchestrators ────────────────
// Server-to-server only (x-internal-token): without it anyone could broadcast to dashboards.
app.post("/emit", requireInternalToken, (req: Request, res: Response) => {
  const { event, data } = req.body as { event?: string; data?: unknown };
  if (!event) {
    res.status(400).json({ success: false, error: "event is required" });
    return;
  }
  io.emit(event, data ?? {});
  res.json({ success: true, ok: true, event, clients: io.engine.clientsCount });
});

// ── Socket.io ─────────────────────────────────────────────────────────
// Step 0 (G2, 29-Dec-2026): a connection needs a valid web login token (handshake auth.token,
// an Authorization: Bearer header, or the web "token" cookie) AND SEO dashboard access
// (read from user access, read only; ADMIN always). Otherwise it is refused.
io.use(async (socket, next) => {
  try {
    const h = socket.handshake;
    const bearer = String(h.headers.authorization ?? "").startsWith("Bearer ") ? String(h.headers.authorization).slice(7) : null;
    const cookie = /(?:^|;\s*)token=([^;]+)/.exec(String(h.headers.cookie ?? ""))?.[1];
    const raw = (typeof h.auth?.token === "string" && h.auth.token) || bearer || (cookie ? decodeURIComponent(cookie) : null);
    const user = verifyWebToken(raw);
    if (!user) return next(new Error("unauthorized"));
    if (!(await hasForm(user, SEO_ACCESS))) return next(new Error("forbidden"));
    socket.data.userId = user.userId;
    next();
  } catch {
    next(new Error("unauthorized"));
  }
});
io.on("connection", (socket) => {
  console.log(`[socket] connected: ${socket.id}`);
  socket.on("disconnect", () =>
    console.log(`[socket] disconnected: ${socket.id}`),
  );
});

// ── Global error handler ──────────────────────────────────────────────
// body-parser / raw-body throws "BadRequestError: request aborted" when the
// browser drops the connection before the body is fully received (tab close,
// navigate-away, React StrictMode double-fetch cleanup, etc.).
// Without this middleware Express logs a full stack trace for every one.
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === "request.aborted" || err?.message === "request aborted") {
    // Client closed the connection — nothing to respond to, just swallow it.
    return;
  }
  console.error("[express error]", err?.message ?? err);
  if (!res.headersSent) {
    res
      .status(err?.status ?? 500)
      .json({ success: false, error: err?.message ?? "Internal server error" });
  }
});

// ── Start ─────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT ?? 3002);
console.log(
  `[startup] CORS: DASHBOARD_URL=${DASHBOARD_ORIGIN}, dev-localhost wildcard=${process.env.NODE_ENV !== "production"}`,
);

if (process.env.NODE_ENV !== "test") {
  // Run each table init separately so we can log exactly which step fails.
  // These run CREATE TABLE on DATABASE_URL; set DB_AUTO_INIT=false to skip them
  // when the schema is managed elsewhere or the database must not be written to.
  const DB_AUTO_INIT = process.env.DB_AUTO_INIT !== "false";
  const initSteps: Array<[string, () => Promise<void>]> = DB_AUTO_INIT
    ? [
        ["seo-agent table", initSEOModels],
        ["malti tables", initMalti],
      ]
    : [];
  if (!DB_AUTO_INIT) console.log("[startup] table init skipped (DB_AUTO_INIT=false)");

  (async () => {
    // Startup DB reachability check — log before any table work
    try {
      await pool.query("SELECT 1");
      console.log(
        `[startup] ✓ DB connected → ${process.env.DATABASE_URL?.replace(/:[^@]+@/, ":***@") ?? "mysql://localhost/seo_agent"}`,
      );
    } catch (err) {
      console.error(
        "[startup] ✗ DB connection FAILED:",
        (err as Error).message,
      );
      console.error("[startup]   → Check DATABASE_URL env var");
      process.exit(1);
    }

    for (const [label, fn] of initSteps) {
      try {
        await fn();
        console.log(`[startup] ✓ ${label} ready`);
      } catch (err) {
        console.error(
          `[startup] ✗ ${label} init FAILED:`,
          (err as Error).message,
        );
        process.exit(1);
      }
    }

    console.log("[db] tables ready");
    httpServer.listen(PORT, () => {
      madhavi_server(app);
      console.log(`[approvals-api] listening on port ${PORT}`);
    });
  })();
}

export { app, httpServer, io };
