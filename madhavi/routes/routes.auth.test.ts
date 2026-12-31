/**
 * Security review 2026-12-30 (C3): every Madhavi admin route needs a staff login; /agents/registration
 * needs a server token. Allowed calls use a path that does not exist (404), so no database is touched.
 *   npx tsx --test madhavi/routes/routes.auth.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import jwt from "jsonwebtoken";

// Set before the router is loaded; dotenv never replaces a value that is already set.
process.env.JWT_SECRET = "test-only-secret-test-only-secret";
process.env.INTERNAL_API_TOKEN = "test-internal";
process.env.MADHAVI_TRIAGE_TOKEN = "test-triage";
// With the AI registration agent on, /registration answers "skipped" and calls nothing.
process.env.REG_AGENT_ENABLED = "1";
process.env.REG_AGENT_HP_URL = "http://127.0.0.1:1";
process.env.REG_AGENT_TOKEN = "test-reg";

const ADMIN = ["tenant", "employees", "caregivers", "credentials", "agent", "agent-prompt", "agent-tool-access",
  "agent-document-tools", "agent-skill-tools", "agent-documents-access", "agent-skills-access", "tenant-agent-prompt",
  "tenant-agent-access", "tenant-agent-tool-access", "tenant-agent-tokens-usage", "mcp-tool", "agent-audit", "agent-log", "recruitment"];

let server: Server;
let base = "";
before(async () => {
  const { default: router } = await import("./index.js");
  const app = express();
  app.use(express.json());
  app.use("/madhavi", router);
  // Registered after the router, as madhavi/server.ts does: must not be caught by the login check.
  app.get("/madhavi/agents/triage/ping", (_req, res) => { res.json({ ok: true }); });
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/madhavi`;
});
after(() => { server.close(); setTimeout(() => process.exit(), 200).unref(); });

const sign = (p: object) => `Bearer ${jwt.sign(p, process.env.JWT_SECRET as string)}`;
const status = async (path: string, headers: Record<string, string> = {}, method = "GET") =>
  (await fetch(base + path, { method, headers })).status;

test("admin routes: 401 without a login or without a staff id, reached with one", async () => {
  for (const m of ADMIN) {
    const path = `/${m}/no/such/path/here`;
    assert.equal(await status(path), 401, `${m} without a token`);
    if (m !== "agent-log") assert.equal(await status(path, { authorization: sign({ newuserid: 5 }) }), 401, `${m} non-staff token`);
    assert.notEqual(await status(path, { authorization: sign({ user_id: 1, company_id: 62, type: "ADMIN" }) }), 401, `${m} staff`);
  }
});

test("registration needs a server token; triage keeps its own check", async () => {
  assert.equal(await status("/agents/registration", {}, "POST"), 401);
  assert.equal(await status("/agents/registration", { authorization: "Bearer wrong" }, "POST"), 401);
  assert.equal(await status("/agents/registration", { authorization: "Bearer test-triage" }, "POST"), 200);
  assert.equal(await status("/agents/registration", { "x-internal-token": "test-internal" }, "POST"), 200);
  assert.equal(await status("/agents/triage/ping"), 200);
});
