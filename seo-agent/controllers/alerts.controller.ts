/**
 * Alerts controller — all MySQL query operations for the alerts table.
 * Routes in alerts.routes.ts call these functions; no HTTP objects here.
 */

import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { Alert, AlertJSON } from "../models/alert.model.js";
import { lc_pool, pool } from "../../db.js";
import { logger } from "../utils/logger.js";

// ── Row serialiser ────────────────────────────────────────────────────
function toJSON(row: Alert): AlertJSON {
  return {
    ...row,
    details:
      typeof row.details === "string" ? JSON.parse(row.details) : row.details,
    created_at:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    resolved_at: row.resolved_at
      ? row.resolved_at instanceof Date
        ? row.resolved_at.toISOString()
        : String(row.resolved_at)
      : null,
    closed_at: row.closed_at
      ? row.closed_at instanceof Date
        ? row.closed_at.toISOString()
        : String(row.closed_at)
      : null,
    closed_by: row.closed_by ?? null,
  };
}

// ── CREATE ────────────────────────────────────────────────────────────
export async function createAlert(
  data: Pick<
    Alert,
    "id" | "site_id" | "module" | "severity" | "title" | "detail"
  >,
): Promise<AlertJSON> {
  await pool.query<ResultSetHeader>(
    `INSERT INTO alerts
       (id, site_id, module, severity, title, detail, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', NOW(3))`,
    [
      data.id,
      data.site_id,
      data.module,
      data.severity,
      data.title,
      data.detail,
    ],
  );
  const alert = await getAlertById(data.id);
  return alert!;
}

// ── BULK CREATE ───────────────────────────────────────────────────────
const alertKey = (a: { site_id: number; module: string; title: string }) => `${a.site_id}|${a.module}|${String(a.title).trim().toLowerCase()}`;

async function withoutOpenDuplicates<T extends { site_id: number; module: string; title: string }>(items: T[]): Promise<T[]> {
  const seen = new Set<string>();
  try {
    const siteIds = [...new Set(items.map((i) => i.site_id))];
    const [rows] = await pool.query<any[]>(
      `SELECT site_id, module, title FROM alerts WHERE status = 'open' AND site_id IN (${siteIds.map(() => "?").join(",")})`,
      siteIds,
    );
    for (const r of rows as any[]) seen.add(alertKey(r));
  } catch (err: any) {
    logger.warn(`[alerts] duplicate check skipped: ${err?.message}`);
  }
  return items.filter((i) => {
    const k = alertKey(i);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
export async function bulkCreateAlerts(
  items: Pick<
    Alert,
    "id" | "site_id" | "module" | "severity" | "title" | "details"
  >[],
): Promise<{ inserted: number; ids: string[] }> {
  if (items.length === 0) return { inserted: 0, ids: [] };

  // Step 9c (G14): the daily checks raised the same alert again every day. An alert whose site, module and
  // title match one that is still open is not inserted again (nor twice in one batch).
  items = await withoutOpenDuplicates(items);
  if (items.length === 0) return { inserted: 0, ids: [] };

  const placeholders = items
    .map(() => "(?, ?, ?, ?, ?, ?, 'open', NOW(3))")
    .join(", ");
  const params: unknown[] = [];

  for (const item of items) {
    params.push(
      item.id,
      item.site_id,
      item.module,
      item.severity,
      item.title,
      JSON.stringify(item.details),
    );
  }

  try {
    const [result] = await pool.query<ResultSetHeader>(
      `INSERT INTO alerts (id, site_id, module, severity, title, details, status, created_at)
      VALUES ${placeholders}`,
      params,
    );
    return { inserted: result.affectedRows, ids: items.map((i) => i.id) };
  } catch (err: any) {
    logger.error("[bulk create alert] Error ", err);

    return { inserted: 0, ids: [] };
  }
}

// ── LIST ──────────────────────────────────────────────────────────────
export async function listAlerts(filters: {
  status?: string;
  severity?: string;
  module?: string;
  site_id?: number;
  limit?: number;
  offset?: number;
}): Promise<{
  alerts: AlertJSON[];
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
  if (filters.severity) {
    conditions.push("a.severity = ?");
    params.push(filters.severity);
  }
  if (filters.module) {
    conditions.push("a.module = ?");
    params.push(filters.module);
  }
  if (filters.site_id) {
    conditions.push("a.site_id = ?");
    params.push(filters.site_id);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = Math.min(filters.limit ?? 10, 100);
  const offset = filters.offset ?? 0;

  const [[countRow], [rows]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS count FROM alerts a ${where}`,
      params,
    ),
    pool.query<Alert[]>(
      `SELECT a.*, s.brand_name as site_name, s.domain
      FROM alerts a
      LEFT JOIN sites_config s ON a.site_id = s.site_id
      ${where}
      ORDER BY closed_at DESC, resolved_at DESC, created_at ASC
      LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    ),
  ]);

  const userIds = new Set();
  const closedByIds = new Set();
  rows.forEach((row) => {
    if (row.actioned_by) {
      userIds.add(row.actioned_by);
    }
    if (row.closed_by) {
      closedByIds.add(row.closed_by);
    }
  });

  const userMap = {} as Record<string, string>;
  const userMap2 = {} as Record<string, string>;
  if (userIds.size > 0) {
    const [users] = await lc_pool.query<any[]>(
      `SELECT emp_name, det_id from life_emp_details WHERE det_id IN (?)`,
      [[...userIds]],
    );

    users.forEach((user) => {
      userMap[user.det_id] = user.emp_name;
    });
  }

  if (closedByIds.size > 0) {
    const [users2] = await lc_pool.query<any[]>(
      `SELECT emp_name, det_id from life_emp_details WHERE det_id IN (?)`,
      [[...closedByIds]],
    );
    users2.forEach((user) => {
      userMap2[user.det_id] = user.emp_name;
    });
  }

  const total = Number((countRow as RowDataPacket[])[0].count);
  const alerts = (rows as Alert[]).map(toJSON).map((approval) => {
    return {
      ...approval,
      actioned_user_name: approval.actioned_by
        ? userMap[approval.actioned_by]
        : null,
      closed_by_user: approval.closed_by ? userMap2[approval.closed_by] : null,
    };
  });
  return { alerts, total, limit, offset };
}

// ── GET BY ID ─────────────────────────────────────────────────────────
export async function getAlertById(id: string): Promise<AlertJSON | null> {
  const [rows] = await pool.query<Alert[]>(
    "SELECT * FROM alerts WHERE id = ?",
    [id],
  );
  return rows.length ? toJSON(rows[0]) : null;
}

// ── ACKNOWLEDGE ───────────────────────────────────────────────────────
export async function acknowledgeAlert(
  id: string,
  actionedBy: string,
): Promise<AlertJSON | null> {
  const [result] = await pool.query<ResultSetHeader>(
    "UPDATE alerts SET status = 'acknowledged', actioned_by = ? WHERE id = ?",
    [actionedBy, id],
  );
  if (result.affectedRows === 0) return null;
  return getAlertById(id);
}

// ── RESOLVE ───────────────────────────────────────────────────────────
export async function resolveAlert(
  id: string,
  actionedBy: string,
): Promise<AlertJSON | null> {
  const [result] = await pool.query<ResultSetHeader>(
    "UPDATE alerts SET status = 'resolved', resolved_at = NOW(3), actioned_by = ? WHERE id = ?",
    [actionedBy, id],
  );
  if (result.affectedRows === 0) return null;
  return getAlertById(id);
}

// ── CLOSE ─────────────────────────────────────────────────────────────
export async function closeAlert(
  id: string,
  closedBy: string,
): Promise<AlertJSON | null> {
  const [result] = await pool.query<ResultSetHeader>(
    "UPDATE alerts SET status = 'closed', closed_at = NOW(3), closed_by = ? WHERE id = ?",
    [closedBy, id],
  );
  if (result.affectedRows === 0) return null;
  return getAlertById(id);
}

// ── CONTROLLERS FOR ORCHESTRATORS ─────────────────────────────────────

export async function getOpenIndexedAlert(site_id: number) {
  const [rows] = await pool.query<Alert[]>(
    "SELECT * from alerts WHERE site_id = ? AND module = 'index_error' AND status = 'open'",
    [site_id],
  );

  return rows.map(toJSON);
}

export async function getResolvedIndexedAlert(site_id: number) {
  const [rows] = await pool.query<Alert[]>(
    "SELECT * from alerts WHERE site_id = ? AND module = 'index_error' AND status = 'resolved'",
    [site_id],
  );

  return rows.map(toJSON);
}

export async function updateAlertsStatusToResolved(ids: string[]) {
  if (ids.length === 0) return 0;
  const [result] = await pool.query<ResultSetHeader>(
    "UPDATE alerts SET status = 'resolved', actioned_by = ?, resolved_at = NOW(3) WHERE id IN (?)",
    ["agent", ids],
  );

  return result.affectedRows;
}

export async function updateAlertsStatusToClosed(ids: string[]) {
  if (ids.length === 0) return 0;
  const [result] = await pool.query<ResultSetHeader>(
    "UPDATE alerts SET status = 'closed', closed_by = ?, closed_at = NOW(3) WHERE id IN (?)",
    ["agent", ids],
  );

  return result.affectedRows;
}
