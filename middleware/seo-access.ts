/**
 * SEO dashboard permissions (step 0 lock-down, decisions 29-Dec-2026).
 *
 *   SEO_APPROVE  /digital-marketing/seo-approve   Approve / Edit & approve / Retry / Reject / Defer on
 *                                                  Approvals, and Mark published on Page Contents.
 *   SEO_ACCESS   /digital-marketing/seo-dashboard  socket connections (live updates).
 *
 * Read from the same user-access rows the web app uses (n_role_permission → n_permissions, webapp
 * NEWANGULAR), in lifecirclefamily, read only, like lifecircle-hp-backend formAccess.hasAnyForm:
 *   ADMIN token        every form
 *   LIFE_EMPLOYEE      life_emp_details.det_role
 *   EMPLOYEE           n_emp_details.role_id (permission ids as a comma list)
 * Fails closed: if the permission query fails, access is refused (and logged).
 * Server-to-server calls with INTERNAL_API_TOKEN (req.internal) pass.
 */
import { Response, NextFunction } from "express";
import { RowDataPacket } from "mysql2/promise";
import pulsePool from "../db-pulse.js";
import { AuthRequest } from "./auth.middleware.js";

export const SEO_APPROVE = "/digital-marketing/seo-approve";
export const SEO_ACCESS = "/digital-marketing/seo-dashboard";

type Db = Pick<typeof pulsePool, "query">;
let lc: Db = pulsePool;
const cache = new Map<string, { at: number; resources: string[] }>();
const TTL_MS = 60_000;
/** Tests swap the pool for a fake. */
export function useDb(fake: Db) {
  lc = fake;
  cache.clear();
}

const norm = (p: unknown) => {
  const s = String(p ?? "").trim().split("?")[0].replace(/^\/web(?=\/)/, "");
  return s.startsWith("/") ? s : `/${s}`;
};

export interface SeoUser {
  userId: number;
  type?: string;
}

async function resourcesOf(u: SeoUser): Promise<string[]> {
  const key = `${u.type}:${u.userId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.resources;
  let rows: RowDataPacket[] = [];
  if (u.type === "LIFE_EMPLOYEE") {
    [rows] = await lc.query<RowDataPacket[]>(
      `SELECT np.resource FROM life_emp_details emp
         JOIN n_role_permission rp ON rp.role_id = emp.det_role AND rp.status = 2
         JOIN n_permissions np ON np.id = rp.permission_id AND np.status = 2 AND np.webapp = 'NEWANGULAR'
        WHERE emp.det_id = ?`,
      [u.userId],
    );
  } else if (u.type === "EMPLOYEE") {
    [rows] = await lc.query<RowDataPacket[]>(
      `SELECT np.resource FROM n_emp_details emp
         JOIN n_role_permission perm ON perm.role_id = emp.role_id
         JOIN n_permissions np ON FIND_IN_SET(np.id, REPLACE(perm.permission_id, ' ', ''))
        WHERE emp.id = ? AND np.status = 2 AND np.webapp = 'NEWANGULAR'`,
      [u.userId],
    );
  }
  const resources = rows.map((r) => norm(r.resource));
  cache.set(key, { at: Date.now(), resources });
  return resources;
}

/** Pure: does any held resource grant `path` (same rule as the web app: equal, or a parent path)? */
export function grants(resources: string[], path: string): boolean {
  const p = norm(path);
  return resources.some((r) => p === r || p.startsWith(`${r}/`));
}

/** True when the user holds the form. ADMIN always; unknown types and query failures → false. */
export async function hasForm(u: SeoUser | null | undefined, path: string): Promise<boolean> {
  if (!u?.userId) return false;
  if (u.type === "ADMIN") return true;
  try {
    return grants(await resourcesOf(u), path);
  } catch (err: any) {
    console.error(`[seo-access] could not read permissions for ${u.type} ${u.userId} (access refused): ${err?.message}`);
    return false;
  }
}

const MESSAGES: Record<string, string> = {
  [SEO_APPROVE]: "You need the SEO approve permission for this. Ask the marketing head or an admin.",
  [SEO_ACCESS]: "You need SEO dashboard access for this.",
};

/** Express middleware: requireAuth must run first. */
export function requireForm(path: string) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (req.internal) return next();
    if (await hasForm(req.user ?? null, path)) return next();
    res.status(403).json({ success: false, error: MESSAGES[path] ?? "You do not have access to this." });
  };
}
