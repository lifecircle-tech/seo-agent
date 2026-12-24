import { Router } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { requireAuth } from "../../middleware/auth.middleware.js";
import {
  getConversationMessages,
  getConversations,
  getOverview,
} from "../controllers/lc-agent-log.controller.js";

const router = Router();

// base path - '/madhavi/agent-log'
// Staff only: these return people's WhatsApp messages. The web app sends its
// login token here, as it does to the SEO routes.
router.use(requireAuth);

router.get("/overview", asyncHandler(getOverview));
router.get("/conversations", asyncHandler(getConversations));
router.get("/conversations/:key/messages", asyncHandler(getConversationMessages));

export default router;
