import { Router, type NextFunction, type Response } from "express";
import { requireAuth, type AuthRequest } from "../../middleware/auth.middleware.js";
import tenantRoutes from "./tenant.routes.js";
import employeeRoutes from "./employee.routes.js";
import caregiverRoutes from "./caregiver.routes.js";
import credentialsRoutes from "./credentials.routes.js";
import agentRoutes from "./agent.routes.js";
import agentPromptRoutes from "./agent_prompt.routes.js";
import agentToolAccessRoutes from "./agent_tool_access.routes.js";
import agentDocumentToolsRoutes from "./agent_document_tools.routes.js";
import agentSkillToolsRoutes from "./agent_skill_tools.routes.js";
import agentDocumentsAccessRoutes from "./agent_documents_access.routes.js";
import agentSkillsAccessRoutes from "./agent_skills_access.routes.js";
import tenantAgentPromptRoutes from "./tenant_agent_prompt.routes.js";
import tenantAgentAccessRoutes from "./tenant_agent_access.routes.js";
import tenantAgentToolAccessRoutes from "./tenant_agent_tool_access.routes.js";
import tenantAgentTokensUsageRoutes from "./tenant_agent_tokens_usage.routes.js";
import mcpToolsRoutes from "./mcp_tools.routes.js";
import agentAuditRoutes from "./lc-agent-audit.routes.js";
import agentLogRoutes from "./lc-agent-log.routes.js";
import recruitmentRoutes from "./lc-recruitment.routes.js";
import agentsTriggerRoutes from "./agents_trigger.routes.js";

// Note: only the active-tools list is exposed for mcp_tools by design.
const router = Router();

// Security review 2026-12-30 (C3): only /agent-log checked for a login. The guard is on each mount, not
// on the whole router: /madhavi/agents/* is server-to-server, with its own tokens (agents_trigger.routes
// and madhavi/server.ts), and a router-wide guard would refuse those calls.
// A web login always carries user and company; other tokens signed with the same secret do not.
function requireStaff(req: AuthRequest, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    if (req.internal || (req.user?.userId && req.user?.companyId)) return next();
    res.status(401).json({ success: false, logout: true, error: "Authentication required. Please log in." });
  });
}

router.use("/tenant", requireStaff, tenantRoutes);
router.use("/employees", requireStaff, employeeRoutes);
router.use("/caregivers", requireStaff, caregiverRoutes);
router.use("/credentials", requireStaff, credentialsRoutes);
router.use("/agent", requireStaff, agentRoutes);
router.use("/agent-prompt", requireStaff, agentPromptRoutes);
router.use("/agent-tool-access", requireStaff, agentToolAccessRoutes);
router.use("/agent-document-tools", requireStaff, agentDocumentToolsRoutes);
router.use("/agent-skill-tools", requireStaff, agentSkillToolsRoutes);
router.use("/agent-documents-access", requireStaff, agentDocumentsAccessRoutes);
router.use("/agent-skills-access", requireStaff, agentSkillsAccessRoutes);
router.use("/tenant-agent-prompt", requireStaff, tenantAgentPromptRoutes);
router.use("/tenant-agent-access", requireStaff, tenantAgentAccessRoutes);
router.use("/tenant-agent-tool-access", requireStaff, tenantAgentToolAccessRoutes);
router.use("/tenant-agent-tokens-usage", requireStaff, tenantAgentTokensUsageRoutes);
router.use("/mcp-tool", requireStaff, mcpToolsRoutes);
router.use("/agent-audit", requireStaff, agentAuditRoutes);
router.use("/agent-log", agentLogRoutes);
router.use("/recruitment", requireStaff, recruitmentRoutes);
router.use("/agents", agentsTriggerRoutes);

export default router;
