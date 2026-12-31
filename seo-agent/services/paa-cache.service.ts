/**
 * Step 1 (F11): People Also Ask questions are reused from paa_questions when this site already fetched them
 * for the keyword in the last PAA_REUSE_DAYS (90) days, instead of paying DataForSEO again on every draft.
 * Fresh results are stored when the keyword is in the keywords table.
 */
import { randomUUID } from "node:crypto";
import { pool } from "../../db.js";
import { getPaaQuestions, type PaaResult } from "./dataForSEO.service.js";
import { logger } from "../utils/logger.js";

type Db = { query: (sql: string, params?: unknown[]) => Promise<any> };
type Fetch = (keyword: string) => Promise<PaaResult[]>;
let db: Db = pool as unknown as Db;
let fetchPaa: Fetch = getPaaQuestions;
/** Tests swap in fakes. */
export function usePaaDeps(d: Db, f: Fetch) {
  db = d;
  fetchPaa = f;
}

const reuseDays = () => {
  const n = Number(process.env.PAA_REUSE_DAYS);
  return Number.isFinite(n) && n >= 0 ? n : 90;
};

export async function paaFor(siteId: number, keyword: string): Promise<PaaResult[]> {
  const kw = String(keyword || "").trim();
  if (!kw) return [];
  let keywordId: string | null = null;
  try {
    const [rows] = await db.query(
      `SELECT k.id AS keyword_id, q.question, q.answer, q.source_url, q.created_at
         FROM keywords k
         LEFT JOIN paa_questions q ON q.keyword_id = k.id AND q.created_at >= UTC_TIMESTAMP() - INTERVAL ? DAY
        WHERE k.site_id = ? AND k.keyword = ?`,
      [reuseDays(), siteId, kw],
    );
    const list = rows as Array<{ keyword_id: string; question: string | null; answer: string | null; source_url: string | null }>;
    keywordId = list[0]?.keyword_id ?? null;
    const stored = list.filter((r) => r.question);
    if (stored.length) return stored.map((r) => ({ question: r.question as string, answer: r.answer, source_url: r.source_url }));
  } catch (err: any) {
    logger.warn(`[paa-cache] lookup failed for "${kw}" (${err?.message}); fetching`);
  }
  const fresh = await fetchPaa(kw);
  if (keywordId && fresh.length) {
    const items = fresh.filter((r) => r.question).map((r) => [randomUUID(), siteId, keywordId, r.question, r.answer ?? null, r.source_url ?? null]);
    try {
      await db.query(
        `INSERT INTO paa_questions (id, site_id, keyword_id, question, answer, source_url, category, used_in_content)
         VALUES ${items.map(() => "(?, ?, ?, ?, ?, ?, NULL, false)").join(", ")}
         ON DUPLICATE KEY UPDATE answer = COALESCE(VALUES(answer), answer), source_url = COALESCE(VALUES(source_url), source_url), updated_at = NOW(3)`,
        items.flat(),
      );
    } catch (err: any) {
      logger.warn(`[paa-cache] could not store PAA for "${kw}" (${err?.message})`);
    }
  }
  return fresh;
}
