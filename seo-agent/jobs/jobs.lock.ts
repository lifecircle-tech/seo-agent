/**
 * One run per job across every server instance: MySQL GET_LOCK on a connection held for the whole run.
 * If the lock is held elsewhere the run is skipped ("running elsewhere"). If the process dies, MySQL drops
 * the connection and the lock with it.
 */
import { logger } from "../utils/logger.js";
import { currentDb } from "./jobs.model.js";

export type Release = () => Promise<void>;
const noop: Release = async () => undefined;

/** A release function when the lock is ours, null when another instance holds it. */
export async function acquire(key: string): Promise<Release | null> {
  const name = `seo_job:${key}`.slice(0, 64);
  const db = currentDb();
  if (!db.getConnection) return noop;
  let conn: any;
  try {
    conn = await db.getConnection();
    const [rows] = await conn.query("SELECT GET_LOCK(?, 0) AS got", [name]);
    if (Number(rows?.[0]?.got) !== 1) {
      conn.release();
      return null;
    }
  } catch (err: any) {
    // The DB is not reachable: run without the lock rather than not at all (the job will need the DB anyway).
    logger.warn(`[jobs] lock for ${key} not taken (${err?.message}); running without it`);
    try {
      conn?.release();
    } catch {
      /* already gone */
    }
    return noop;
  }
  return async () => {
    try {
      await conn.query("SELECT RELEASE_LOCK(?)", [name]);
    } catch (err: any) {
      logger.warn(`[jobs] lock for ${key} not released cleanly (${err?.message})`);
    } finally {
      try {
        conn.release();
      } catch {
        /* already gone */
      }
    }
  };
}
