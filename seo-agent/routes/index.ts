import { Router } from "express";
import { Server as SocketIOServer } from "socket.io";

import { approvalsRouter } from "./approvals.routes.js";
import { alertsRouter } from "./alerts.routes.js";
import { configRouter } from "./config.routes.js";
import { sitesRouter } from "./sites.routes.js";
import { pageContentRouter } from "./page-content.routes.js";
import { dashboardRouter } from "./dashboard.routes.js";
import { seoReportRouter } from "./seo-report.routes.js";
import { keywordsRouter } from "./keywords.routes.js";
import { opportunitiesRouter } from "./opportunities.routes.js";
import { backlinksRouter } from "./backlinks.routes.js";
import { pagesRouter } from "./pages.routes.js";
import { paaRouter } from "./paa.routes.js";
import { changeImpactRouter } from "./change-impact.routes.js";
import { rankHistoryRouter } from "./rank-history.routes.js";
import { gbpRouter } from "../gbp/gbp.routes.js";
import { leadGapRouter } from "../lead-gap/lead-gap.routes.js";
import { trendsRouter } from "../trends/trends.routes.js";
import { socialRouter } from "../social/social.routes.js";
import { communityRouter } from "../community/community.routes.js";
import { learnRouter } from "../learn/learn.routes.js";
import { jobsRouter } from "../jobs/jobs.routes.js";

export function seoAgentRouter (io: SocketIOServer): Router {
    const router = Router();
    router.use("/approvals", approvalsRouter(io));
    router.use("/alerts", alertsRouter(io));
    router.use("/contents", pageContentRouter(io));
    router.use("/config", configRouter);
    router.use("/sites", sitesRouter);
    router.use("/dashboard", dashboardRouter);
    router.use("/report", seoReportRouter);
    router.use("/keywords", keywordsRouter(io));
    router.use("/opportunities", opportunitiesRouter(io));
    router.use("/backlinks", backlinksRouter(io));
    router.use("/pages", pagesRouter);
    router.use("/paa", paaRouter);
    router.use("/change-impact", changeImpactRouter);
    router.use("/rank-history", rankHistoryRouter);
    router.use("/gbp", gbpRouter());
    router.use("/lead-gap", leadGapRouter());
    router.use("/trends", trendsRouter());
    router.use("/social", socialRouter());
    router.use("/community", communityRouter());
    router.use("/learn", learnRouter());
    router.use("/jobs", jobsRouter());

    return router;
}