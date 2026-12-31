import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { Opportunity, OpportunityJSON } from "../models/opportunities.model.js";
import { lc_pool, pool } from "../../db.js";
import { leadGaps, openCities } from "../lead-gap/lead-gap.model.js";
import { cityWeight, opportunityRank, tagCity } from "../lead-gap/lead-gap.rules.js";
import { learnRanker } from "../learn/learn.service.js";

const PRIORITY: Record<number, string> = {
  1: "High",
  2: "Medium",
  3: "Low",
};

// ── Row serialiser ────────────────────────────────────────────────────
function toJSON(row: Opportunity): OpportunityJSON {
  return {
    ...row,
    priority: PRIORITY[row.priority],
    topic: row.topic ?? null,
    description: row.description ?? null,
    opportunity_details:
      typeof row.opportunity_details === "string"
        ? JSON.parse(row.opportunity_details)
        : row.opportunity_details,
    actioned_at: row.actioned_at
      ? row.actioned_at instanceof Date
        ? row.actioned_at.toISOString()
        : String(row.actioned_at)
      : null,
    created_at:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    updated_at:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

// ── CREATE ────────────────────────────────────────────────────────────
export async function createOpportunity(
  data: Pick<
    Opportunity,
    | "id"
    | "site_id"
    | "opportunity_type"
    | "priority"
    | "topic"
    | "description"
    | "reasoning"
    | "opportunity_details"
  >,
): Promise<OpportunityJSON> {
  await pool.query<ResultSetHeader>(
    `INSERT INTO opportunities
      (id, site_id, opportunity_type, priority, topic, description, reasoning, opportunity_details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.id,
      data.site_id,
      data.opportunity_type,
      data.priority ?? null,
      data.topic ?? null,
      data.description ?? null,
      data.reasoning ?? null,
      data.opportunity_details != null
        ? JSON.stringify(data.opportunity_details)
        : null,
    ],
  );
  return (await getOpportunityById(data.id))!;
}

// ── LIST ──────────────────────────────────────────────────────────────
export async function listOpportunities(filters: {
  site_id?: number;
  status?: string;
  opportunity_type?: string;
  priority?: string;
  limit?: number;
  offset?: number;
}): Promise<{
  opportunities: OpportunityJSON[];
  total: number;
  limit: number;
  offset: number;
}> {
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (filters.site_id !== undefined) {
    conditions.push("o.site_id = ?");
    params.push(filters.site_id);
  }
  if (filters.status) {
    conditions.push("o.status = ?");
    params.push(filters.status);
  }
  if (filters.opportunity_type) {
    conditions.push("o.opportunity_type = ?");
    params.push(filters.opportunity_type);
  }
  if (filters.priority) {
    conditions.push("o.priority = ?");
    params.push(filters.priority);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = Math.min(filters.limit ?? 20, 100);
  const offset = filters.offset ?? 0;

  const [[countRow], [rows]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS count FROM opportunities o ${where}`,
      params,
    ),
    pool.query<Opportunity[]>(
      `SELECT o.*, s.brand_name as site_name FROM opportunities o
      LEFT JOIN sites_config s ON o.site_id = s.site_id
      ${where} ORDER BY o.created_at DESC LIMIT ? OFFSET ?`,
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
  const opportunities = (rows as Opportunity[]).map(toJSON).map((approval) => {
    return {
      ...approval,
      actioned_user_name: approval.actioned_by
        ? userMap[approval.actioned_by]
        : null,
    };
  });

  return { opportunities, total, limit, offset };
}

// ── GET BY ID ─────────────────────────────────────────────────────────
export async function getOpportunityById(
  id: string,
): Promise<OpportunityJSON | null> {
  const [rows] = await pool.query<Opportunity[]>(
    "SELECT * FROM opportunities WHERE id = ?",
    [id],
  );
  return rows.length ? toJSON(rows[0]) : null;
}

// ── UPDATE ────────────────────────────────────────────────────────────
export async function updateOpportunity(
  id: string,
  data: Partial<
    Pick<
      Opportunity,
      | "opportunity_type"
      | "priority"
      | "topic"
      | "description"
      | "reasoning"
      | "opportunity_details"
    >
  >,
): Promise<OpportunityJSON | null> {
  const fields: string[] = [];
  const params: unknown[] = [];

  if (data.opportunity_type !== undefined) {
    fields.push("opportunity_type = ?");
    params.push(data.opportunity_type);
  }
  if (data.priority !== undefined) {
    fields.push("priority = ?");
    params.push(data.priority);
  }
  if (data.topic !== undefined) {
    fields.push("topic = ?");
    params.push(data.topic ?? null);
  }
  if (data.description !== undefined) {
    fields.push("description = ?");
    params.push(data.description ?? null);
  }
  if (data.reasoning !== undefined) {
    fields.push("reasoning = ?");
    params.push(data.reasoning);
  }
  if (data.opportunity_details !== undefined) {
    fields.push("opportunity_details = ?");
    params.push(
      data.opportunity_details != null
        ? JSON.stringify(data.opportunity_details)
        : null,
    );
  }

  if (fields.length === 0) return getOpportunityById(id);

  const [result] = await pool.query<ResultSetHeader>(
    `UPDATE opportunities SET ${fields.join(", ")} WHERE id = ?`,
    [...params, id],
  );

  if (result.affectedRows === 0) return null;
  return getOpportunityById(id);
}

// ── MARK COMPLETED ────────────────────────────────────────────────────
export async function completeOpportunity(
  id: string,
  actionedBy?: string,
): Promise<OpportunityJSON | null> {
  const opportunity = await getOpportunityById(id);
  if (!opportunity) return null;

  if (opportunity.actioned_by) return opportunity;

  const [result] = await pool.query<ResultSetHeader>(
    `UPDATE opportunities SET status = 'completed', actioned_by = ?, actioned_at = NOW(3) WHERE id = ?`,
    [actionedBy ?? null, id],
  );
  if (result.affectedRows === 0) return null;
  return getOpportunityById(id);
}

// ── MARK IGNORED ──────────────────────────────────────────────────────
export async function ignoreOpportunity(
  id: string,
  actionedBy?: string,
  reason?: string,
): Promise<OpportunityJSON | null> {
  const opportunity = await getOpportunityById(id);
  if (!opportunity) return null;

  if (opportunity.actioned_by) return opportunity;

  // The dismiss reason is kept in opportunity_details.dismiss_reason (no schema change)
  const [result] = await pool.query<ResultSetHeader>(
    `UPDATE opportunities
     SET status = 'ignore', actioned_by = ?, actioned_at = NOW(3),
         opportunity_details = IF(? IS NULL, opportunity_details,
           JSON_SET(COALESCE(opportunity_details, JSON_OBJECT()), '$.dismiss_reason', ?))
     WHERE id = ?`,
    [actionedBy ?? null, reason ?? null, reason ?? null, id],
  );
  if (result.affectedRows === 0) return null;
  return getOpportunityById(id);
}

// ── DELETE ────────────────────────────────────────────────────────────
export async function deleteOpportunity(id: string): Promise<boolean> {
  const [result] = await pool.query<ResultSetHeader>(
    "DELETE FROM opportunities WHERE id = ?",
    [id],
  );
  return result.affectedRows > 0;
}

// ── CONTROLLERS FOR ORCHESTRATORS ─────────────────────────────────────

export async function getNewOpportunities(filters: {
  site_id?: number;
  status?: string;
  opportunity_type?: string;
  priority?: string;
}): Promise<{
  opportunities: OpportunityJSON[];
  total: number;
}> {
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (filters.site_id !== undefined) {
    conditions.push("site_id = ?");
    params.push(filters.site_id);
  }
  if (filters.status) {
    conditions.push("status = ?");
    params.push(filters.status);
  }
  if (filters.opportunity_type) {
    conditions.push("opportunity_type = ?");
    params.push(filters.opportunity_type);
  }
  if (filters.priority) {
    conditions.push("priority = ?");
    params.push(filters.priority);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const [[countRow], [rows]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS count FROM opportunities ${where}`,
      params,
    ),
    pool.query<Opportunity[]>(
      `SELECT * FROM opportunities ${where} ORDER BY created_at DESC`,
      [...params],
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
  const opportunities = (rows as Opportunity[]).map(toJSON).map((approval) => {
    return {
      ...approval,
      actioned_user_name: approval.actioned_by
        ? userMap[approval.actioned_by]
        : null,
    };
  });

  return { opportunities, total };
}

export async function updateStatusToGenerated(id: string) {
  const [result] = await pool.query<ResultSetHeader>(
    `UPDATE opportunities SET status = 'generated' WHERE id = ?`,
    [id],
  );
  if (result.affectedRows === 0) return null;
  return getOpportunityById(id);
}

// ── MARK COMPLETED ────────────────────────────────────────────────────
export async function updateStatusToCompleted(
  id: string,
  actionedBy?: string,
): Promise<OpportunityJSON | null> {
  const opportunity = await getOpportunityById(id);
  if (!opportunity) return null;

  if (opportunity.actioned_by) return opportunity;

  const [result] = await pool.query<ResultSetHeader>(
    `UPDATE opportunities SET status = 'completed', actioned_by = ?, actioned_at = NOW(3) WHERE id = ?`,
    [actionedBy ?? null, id],
  );
  if (result.affectedRows === 0) return null;
  return getOpportunityById(id);
}

/**
 * The next planned opportunities to work on. Order (L6 R15, 29-Dec-2026): (4 − priority) × the
 * city's lead-gap weight, so a red city's work comes first; then oldest first. The city comes from
 * the opportunity's URL or target keywords. Without lead data every weight is 1 (old order).
 */
export async function getPlannedOpportunitiesByType(
  opportunity_type: string,
  site_id: number,
  limit: number = 5,
): Promise<OpportunityJSON[]> {
  const [rows] = await pool.query<Opportunity[]>(
    `SELECT * FROM opportunities
     WHERE opportunity_type = ? AND status = 'planned' AND site_id = ?
     ORDER BY priority ASC, created_at ASC
     LIMIT 300`,
    [opportunity_type, site_id],
  );
  const list = rows.map(toJSON);
  const rawPriority = rows.map((r) => Number(r.priority));
  const gaps = await leadGaps();
  // L8: parked keyword groups (two failed changes in a row) are skipped; change types that brought
  // leads in the city rank higher (factor 0.75 – 1.25). Neutral when the 010 SQL hasn't run.
  const ranker = await learnRanker(site_id);
  const factors = await Promise.all(
    list.map((o) => {
      const d: any = o.opportunity_details ?? {};
      return ranker.factor({ opportunity_type: o.opportunity_type, url: d.url, hints: [...(Array.isArray(d.target_keywords) ? d.target_keywords : []), o.topic] });
    }),
  );
  if (!gaps) return list.filter((_o, i) => factors[i] > 0).slice(0, limit);
  const open = (await openCities().catch(() => [])).map((c) => c.name);
  const cityOf = (o: OpportunityJSON) => {
    const d: any = o.opportunity_details ?? {};
    const hints = [d.url, ...(Array.isArray(d.target_keywords) ? d.target_keywords : []), o.topic];
    return hints.map((h) => tagCity(String(h ?? "").replace(/[/_-]+/g, " "), open)).find(Boolean) ?? null;
  };
  return list
    .map((o, i) => ({ o, i, rank: opportunityRank(rawPriority[i], cityWeight(cityOf(o), gaps)) * factors[i] }))
    .filter((x) => factors[x.i] > 0)
    .sort((x, y) => y.rank - x.rank || x.i - y.i)
    .slice(0, limit)
    .map((x) => x.o);
}

