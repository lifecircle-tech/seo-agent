/**
 * Step 0: safe approve. Fake DB (pool.query patched before the controller is loaded) and a fake
 * WordPress (global fetch). No real database or site is touched.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../../db.js";

// Safety: if anything here ever pulls in server.ts again, its cron jobs stay off.
process.env.CRON_ENABLED = "false";
process.env.JWT_SECRET ??= "test-only-secret"; // auth middleware loads with the controller
process.env.CMS_API_URL_SITE_9 = "https://wp.example.test/wp-json/wp/v2";
process.env.CMS_API_KEY_SITE_9 = "agent:app-password";

type Row = Record<string, any>;
const rows = new Map<string, Row>();
const sqlLog: string[] = [];
let wpOk = true;
let wpCalls = 0;

(pool as any).query = async (sql: string, params: any[] = []) => {
  sqlLog.push(sql.replace(/\s+/g, " ").trim());
  const s = sql.replace(/\s+/g, " ").trim();
  if (s.startsWith("SELECT * FROM approvals WHERE id = ?")) {
    const r = rows.get(params[0]);
    return [r ? [{ ...r }] : [], []];
  }
  if (s.startsWith("UPDATE approvals SET status = 'publishing', actioned_at")) {
    const [by, content, id, from] = params;
    const r = rows.get(id);
    if (!r || r.status !== from) return [{ affectedRows: 0 }, []];
    Object.assign(r, { status: "publishing", actioned_by: by, updated_content: JSON.parse(content) });
    return [{ affectedRows: 1 }, []];
  }
  if (s.startsWith("UPDATE approvals SET status = 'publish_failed'")) {
    const r = rows.get(params[1]);
    if (r?.status !== "publishing") return [{ affectedRows: 0 }, []];
    Object.assign(r, { status: "publish_failed", remark: params[0] });
    return [{ affectedRows: 1 }, []];
  }
  if (s.startsWith("UPDATE approvals SET status = 'approved', remark = NULL")) {
    const r = rows.get(params[0]);
    if (r?.status !== "publishing") return [{ affectedRows: 0 }, []];
    Object.assign(r, { status: "approved", remark: null });
    return [{ affectedRows: 1 }, []];
  }
  if (s.startsWith("UPDATE approvals SET status = 'deferred'")) {
    const r = rows.get(params[1]);
    if (r?.status !== "pending") return [{ affectedRows: 0 }, []];
    Object.assign(r, { status: "deferred", actioned_by: params[0] });
    return [{ affectedRows: 1 }, []];
  }
  if (s.startsWith("UPDATE approvals SET status = 'rejected'")) {
    const r = rows.get(params[3]);
    if (!r || !["pending", "deferred", "publish_failed"].includes(r.status)) return [{ affectedRows: 0 }, []];
    Object.assign(r, { status: "rejected", reject_reason: params[1] });
    return [{ affectedRows: 1 }, []];
  }
  if (s.startsWith("INSERT IGNORE INTO change_impact")) return [{ affectedRows: 1 }, []];
  throw new Error(`unexpected SQL in test: ${s.slice(0, 80)}`);
};

(globalThis as any).fetch = async (url: string) => {
  if (String(url).includes("/claude-seo/v1/bulk-meta-update")) {
    wpCalls += 1;
    await new Promise((r) => setTimeout(r, 5));
    const body = wpOk ? { updated: 1, errors: [] } : { updated: 0, errors: [{ url: "x", error: "Page not found for URL: x" }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }
  // isUrlRedirected: report a redirect so the page-copy agent is not started in the test
  return { url: `${url}?redirected` } as any;
};

let C: typeof import("./approvals.controller.js");
before(async () => {
  C = await import("./approvals.controller.js");
});

const meta = (id: string, status = "pending"): Row => ({
  id, site_id: 9, module: "seo", type: "meta_rewrite", priority: 2, title: "t", status,
  original_content: { url: "https://lifecircle.in/home-nursing-pune/" },
  updated_content: { suggested_title: "Home nursing in Pune", suggested_description: "Nurses at home in Pune." },
  reason: null, update_page: 0, created_at: new Date(), actioned_at: null, actioned_by: null, remark: null,
});

test("loading the controller does not start the app", () => {
  assert.ok(!sqlLog.includes("SELECT 1"), "server.ts was loaded (it runs SELECT 1 at startup)");
});

test("double click publishes once", async () => {
  rows.set("a1", meta("a1"));
  wpOk = true;
  wpCalls = 0;
  const [x, y] = await Promise.all([C.approveApproval("a1", "7"), C.approveApproval("a1", "8")]);
  assert.equal(wpCalls, 1);
  assert.equal(rows.get("a1")!.status, "approved");
  assert.ok([x?.status, y?.status].includes("approved"));
});

test("a failed WordPress write is publish_failed with the error, and Retry publishes it", async () => {
  rows.set("a2", meta("a2"));
  wpOk = false;
  const failed = await C.approveApproval("a2", "7");
  assert.equal(failed?.status, "publish_failed");
  assert.match(String(failed?.remark), /Page not found/);
  assert.ok(!sqlLog.some((q) => q.includes("change_impact") && q.includes("a2")));
  // approve again does nothing; retry does
  assert.equal((await C.approveApproval("a2", "7"))?.status, "publish_failed");
  wpOk = true;
  const ok = await C.retryApproval("a2", "7");
  assert.equal(ok?.status, "approved");
});

test("deferred items can be approved later; actioned items are left alone", async () => {
  rows.set("a3", meta("a3"));
  assert.equal((await C.deferApproval("a3", "7"))?.status, "deferred");
  wpOk = true;
  assert.equal((await C.approveApproval("a3", "8"))?.status, "approved");
  assert.equal((await C.rejectApproval("a3", "8", "too generic"))?.status, "approved");
  assert.equal((await C.deferApproval("a3", "8"))?.status, "approved");
});

test("missing title or description fails instead of showing approved", async () => {
  const r = meta("a4");
  r.updated_content = { suggested_title: "Only a title" };
  rows.set("a4", r);
  const out = await C.approveApproval("a4", "7");
  assert.equal(out?.status, "publish_failed");
  assert.match(String(out?.remark), /missing/);
});

test("approval times go out as IST, not UTC", async () => {
  // NOW() = 12:42 IST in the table; the "Z" pool hands it over as 12:42 UTC
  const fromDb = new Date("2027-01-02T12:42:10.123Z");
  rows.set("ist-1", { id: "ist-1", original_content: "{}", updated_content: "{}", status: "deferred", created_at: fromDb, actioned_at: fromDb });
  const a = await C.getApprovalById("ist-1");
  assert.equal(a?.created_at, "2027-01-02T12:42:10.123+05:30");
  assert.equal(a?.actioned_at, "2027-01-02T12:42:10.123+05:30");
  assert.equal(new Date(a!.created_at).toISOString(), "2027-01-02T07:12:10.123Z");

  rows.set("ist-2", { id: "ist-2", original_content: "{}", updated_content: "{}", status: "pending", created_at: fromDb, actioned_at: null });
  assert.equal((await C.getApprovalById("ist-2"))?.actioned_at, null);
});
