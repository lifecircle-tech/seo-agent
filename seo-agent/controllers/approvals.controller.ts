/**
 * Approvals controller — all MySQL query operations for the approvals table.
 * Routes in approvals.routes.ts call these functions; no HTTP objects here.
 */

import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { Approval, ApprovalJSON } from "../models/approval.model.js";
import { lc_pool, pool } from "../../db.js";
import {
  bulkUpdateCanonicalURL,
  getWPPageDetails,
  updatePageMeta,
} from "../services/wordpress.service.js";

import { runPageContentAgent } from "../services/page-content.service.js";
import { logger } from "../utils/logger.js";
import { isUrlRedirected } from "../../libs/functions.js";
import { recordChange } from "../services/change-impact.service.js";
import { GBP_TYPES, publishGbp } from "../gbp/gbp.publish.js";

/**
 * created_at / actioned_at are written with NOW(), which is IST on our database, but the pool reads them
 * as if they were UTC (timezone "Z"). Say IST, or the browser shows them 5:30 hours ahead.
 */
export const istIso = (v: unknown): string => (v instanceof Date ? v.toISOString().replace("Z", "+05:30") : String(v));

// ── Row serialiser ────────────────────────────────────────────────────
function toJSON(row: Approval): ApprovalJSON {
  return {
    ...row,
    original_content:
      typeof row.original_content === "string"
        ? (JSON.parse(row.original_content) as Record<string, unknown>)
        : row.original_content,
    updated_content:
      row.updated_content === null || typeof row.updated_content === "object"
        ? row.updated_content
        : (JSON.parse(row.updated_content) as Record<string, unknown>),
    reason: row.reason ?? null,
    update_page: Boolean(row.update_page),
    created_at: istIso(row.created_at),
    actioned_at: row.actioned_at ? istIso(row.actioned_at) : null,
  };
}

// ── CREATE ────────────────────────────────────────────────────────────
export async function createApproval(
  data: Pick<
    Approval,
    | "id"
    | "site_id"
    | "module"
    | "type"
    | "priority"
    | "title"
    | "original_content"
    | "updated_content"
    | "reason"
    | "update_page"
    | "preview_url"
  >,
): Promise<ApprovalJSON> {
  await pool.query<ResultSetHeader>(
    `INSERT INTO approvals
      (id, site_id, module, type, priority, title, original_content, updated_content, reason, update_page, preview_url, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NOW(3))`,
    [
      data.id,
      data.site_id,
      data.module,
      data.type,
      data.priority,
      data.title,
      JSON.stringify(data.original_content),
      JSON.stringify(data.updated_content),
      data.reason ?? null,
      data.update_page ? 1 : 0,
      data.preview_url ?? null,
    ],
  );
  const approval = await getApprovalById(data.id);
  return approval!;
}

// ── SORT ──────────────────────────────────────────────────────────────
const SORTABLE_COLUMNS = new Set([
  "title",
  "priority",
  "created_at",
  "actioned_at",
]);

// ── LIST ──────────────────────────────────────────────────────────────
export async function listApprovals(filters: {
  status?: string;
  site_id?: number;
  limit?: number;
  offset?: number;
  sort_by?: string;
  sort_order?: "asc" | "desc";
}): Promise<{
  approvals: ApprovalJSON[];
  total: number;
  limit: number;
  offset: number;
}> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters.status) {
    conditions.push("a.status = ?");
    params.push(filters.status);
  }
  if (filters.site_id) {
    conditions.push("a.site_id = ?");
    params.push(filters.site_id);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const sortBy =
    filters.sort_by && SORTABLE_COLUMNS.has(filters.sort_by)
      ? "a." + filters.sort_by
      : "a.created_at";
  const sortDir = filters.sort_order === "asc" ? "ASC" : "DESC";
  const order = `ORDER BY ${sortBy} ${sortDir}`;

  const limit = Math.min(filters.limit ?? 10, 100);
  const offset = filters.offset ?? 0;

  const [[countRow], [rows]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS count FROM approvals a ${where}`,
      params,
    ),
    pool.query<Approval[]>(
      `SELECT a.*, s.brand_name as site_name, s.domain
      FROM approvals a 
      LEFT JOIN sites_config s ON a.site_id = s.site_id
      ${where} ${order} LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    ),
  ]);

  const userIds = new Set();
  rows.forEach((row) => {
    if (row.actioned_by) {
      userIds.add(row.actioned_by);
    }
  });

  const userMap = {} as Record<string, string>;
  if (userIds.size > 0) {
    const [users] = await lc_pool.query<any[]>(
      `SELECT emp_name, det_id from life_emp_details WHERE det_id IN (?)`,
      [[...userIds]],
    );

    users.forEach((user) => {
      userMap[user.det_id] = user.emp_name;
    });
  }

  const total = Number((countRow as RowDataPacket[])[0].count);
  const approvals = (rows as Approval[]).map(toJSON).map((approval) => {
    return {
      ...approval,
      actioned_user_name: approval.actioned_by
        ? userMap[approval.actioned_by]
        : null,
    };
  });
  return { approvals, total, limit, offset };
}

// ── GET BY ID ─────────────────────────────────────────────────────────
export async function getApprovalById(
  id: string,
): Promise<ApprovalJSON | null> {
  const [rows] = await pool.query<Approval[]>(
    "SELECT * FROM approvals WHERE id = ?",
    [id],
  );
  return rows.length ? toJSON(rows[0]) : null;
}

// ── APPROVE ───────────────────────────────────────────────────────────
/**
 * Step 0 (29-Dec-2026): approving is safe against double clicks and honest about failures.
 *  - The row is claimed first (status 'publishing', only from pending / deferred / publish_failed),
 *    so two clicks publish once.
 *  - Deferred items can still be approved later (the status decides, not actioned_by).
 *  - A WordPress write that fails leaves the item in 'publish_failed' with the error in remark;
 *    Retry (retryApproval) publishes the stored content again. Change tracking starts only on success.
 */
export const APPROVABLE = ["pending", "deferred"];
const RETRYABLE = ["publish_failed"];

export async function approveApproval(
  id: string,
  actionedBy: string,
  editedContent?: Record<string, unknown>,
): Promise<ApprovalJSON | null> {
  return publishApproval(id, actionedBy, APPROVABLE, editedContent);
}

/** Retry a 'publish_failed' item with the content stored when it was approved. */
export async function retryApproval(id: string, actionedBy: string): Promise<ApprovalJSON | null> {
  return publishApproval(id, actionedBy, RETRYABLE);
}

async function publishApproval(
  id: string,
  actionedBy: string,
  fromStatuses: string[],
  editedContent?: Record<string, unknown>,
): Promise<ApprovalJSON | null> {
  const approval = await getApprovalById(id);
  if (!approval) return null;
  if (!fromStatuses.includes(approval.status)) return approval;
  const previous = approval.status;

  // GBP items (L5) publish to Google BEFORE they are marked approved: if Google refuses or a rule
  // blocks it (claims check, privacy check, 1-2 star reply waiting for the CM) the item goes back
  // to where it was and publishGbp throws ApprovalBlockedError for the route to show.
  if (GBP_TYPES.includes(approval.type)) {
    const [claim] = await pool.query<ResultSetHeader>(
      "UPDATE approvals SET status = 'publishing' WHERE id = ? AND status = ?",
      [id, previous],
    );
    if (claim.affectedRows === 0) return getApprovalById(id);
    // The edit modal sends only the edited fields (reply, summary, title): keep the rest (profile, review).
    const merged = { ...(approval.updated_content ?? {}), ...(editedContent ?? {}) } as Record<string, any>;
    try {
      const note = await publishGbp(approval.type, merged);
      await pool.query(
        `UPDATE approvals SET status = 'approved', actioned_at = NOW(3), actioned_by = ?, updated_content = ?, remark = ?
         WHERE id = ? AND status = 'publishing'`,
        [actionedBy, JSON.stringify(merged), note, id],
      );
    } catch (err) {
      await pool.query("UPDATE approvals SET status = ? WHERE id = ? AND status = 'publishing'", [previous, id]);
      throw err;
    }
    return getApprovalById(id);
  }

  // Use editedContent if provided, otherwise the stored (AI or earlier edited) content
  const contentToStore = (editedContent ?? approval.updated_content) as Record<string, any> | null;
  const [claim] = await pool.query<ResultSetHeader>(
    `UPDATE approvals SET status = 'publishing', actioned_at = NOW(3), actioned_by = ?, updated_content = ?
     WHERE id = ? AND status = ?`,
    [actionedBy, JSON.stringify(contentToStore), id, previous],
  );
  if (claim.affectedRows === 0) return getApprovalById(id);

  let failure: string | null = null;
  try {
    failure = await publishToSite(approval, contentToStore ?? undefined);
  } catch (err: any) {
    failure = `Publishing failed: ${String(err?.message ?? err)}`;
  }

  if (failure) {
    logger.error(`[approveApproval] publish failed for approval ${id}: ${failure}`);
    await pool.query(
      "UPDATE approvals SET status = 'publish_failed', remark = ? WHERE id = ? AND status = 'publishing'",
      [failure.slice(0, 250), id],
    );
    return getApprovalById(id);
  }

  await pool.query(
    "UPDATE approvals SET status = 'approved', remark = NULL WHERE id = ? AND status = 'publishing'",
    [id],
  );

  // Track before/after results only for a change that really went live
  if (approval.type === "meta_rewrite" || approval.type === "canonical") {
    await recordChange({
      site_id: approval.site_id,
      source_type: "approval",
      source_id: approval.id,
      change_type: approval.type,
      urls:
        approval.type === "meta_rewrite"
          ? [contentToStore?.url ?? approval.original_content?.url]
          : [contentToStore?.recommended_primary_url, ...(contentToStore?.competing_urls ?? [])],
    });
  }
  return getApprovalById(id);
}

/**
 * Writes an approved item to WordPress. Returns null when done (or nothing to write), else the
 * reason it failed, for the 'publish_failed' remark.
 */
async function publishToSite(approval: ApprovalJSON, approvedContent?: Record<string, any>): Promise<string | null> {
  if (approval.type === "meta_rewrite") {
    const c = { ...(approval.original_content ?? {}), ...(approvedContent ?? {}) } as {
      url?: string;
      suggested_title?: string;
      suggested_description?: string;
    };
    const url = c.url || approval.original_content?.url;
    if (!url || !c.suggested_title || !c.suggested_description) {
      return "Nothing to publish: the page URL, title or description is missing.";
    }
    const wpResult = await updatePageMeta(approval.site_id, url, c.suggested_title, c.suggested_description);
    if (!wpResult.ok) return `WordPress: ${(wpResult as { error: string }).error}`;
    logger.info(`[approveApproval] WordPress meta updated for ${url} (approval ${approval.id})`);
    // Page copy review for the same page (as before), only once the meta is live
    if (approval.original_content?.url && !(await isUrlRedirected(approval.original_content.url))) {
      runPageContentAgent(approval.id);
    }
    return null;
  }

  if (approval.type === "canonical") {
    const canonical_url = approvedContent?.recommended_primary_url;
    const items: { id: number; canonical_url: string }[] = [];
    for (const url of approvedContent?.competing_urls ?? []) {
      const page = await getWPPageDetails(approval.site_id, url);
      if (!page?.id) return `WordPress: page not found for ${url}`;
      items.push({ id: Number(page.id), canonical_url });
    }
    if (!items.length || !canonical_url) return "Nothing to publish: no competing pages or no main page.";
    const out: any = await bulkUpdateCanonicalURL(approval.site_id, items);
    if (out?.ok === false) return `WordPress: ${out.error}`;
    const results: any[] = Array.isArray(out?.data) ? out.data : Array.isArray(out?.data?.results) ? out.data.results : [];
    const bad = results.filter((r) => !r?.success);
    if (!results.length) return "WordPress gave no result for the canonical update.";
    if (bad.length) return `WordPress: ${bad.length} of ${results.length} pages not updated (${bad[0]?.error ?? "error"})`;
    return null;
  }

  return null;
}

// ── REJECT ────────────────────────────────────────────────────────────
export async function rejectApproval(
  id: string,
  actionedBy: string,
  reason: string,
  remark?: string,
): Promise<ApprovalJSON | null> {
  const approval = await getApprovalById(id);
  if (!approval) return null;

  if (![...APPROVABLE, ...RETRYABLE].includes(approval.status)) return approval;

  const [result] = await pool.query<ResultSetHeader>(
    `UPDATE approvals
     SET status = 'rejected', actioned_at = NOW(3), actioned_by = ?, reject_reason = ?, remark = ?
     WHERE id = ? AND status IN ('pending', 'deferred', 'publish_failed')`,
    [actionedBy, reason, remark, id],
  );
  if (result.affectedRows === 0) return getApprovalById(id);
  return getApprovalById(id);
}

// ── GET BY URL ────────────────────────────────────────────────────────
export async function getMetaRewriteApprovedApprovalByUrl(
  url: string,
): Promise<ApprovalJSON | null> {
  const [rows] = await pool.query<Approval[]>(
    `SELECT * FROM approvals
     WHERE JSON_UNQUOTE(JSON_EXTRACT(original_content, '$.url')) = ?
       AND status = 'approved' AND type = 'meta_rewrite'
     ORDER BY actioned_at DESC
     LIMIT 1`,
    [url],
  );
  return rows.length ? toJSON(rows[0]) : null;
}

// ── DEFER ─────────────────────────────────────────────────────────────
export async function deferApproval(
  id: string,
  actionedBy: string,
): Promise<ApprovalJSON | null> {
  const [result] = await pool.query<ResultSetHeader>(
    "UPDATE approvals SET status = 'deferred', actioned_at = NOW(3), actioned_by = ? WHERE id = ? AND status = 'pending'",
    [actionedBy, id],
  );
  // Not pending (already actioned, or another click won): return it as it is
  if (result.affectedRows === 0) return getApprovalById(id);
  return getApprovalById(id);
}
