/**
 * GBP engine (L5) — SQL on lifecirclefamily (PULSE_DATABASE_URL). Tables from server migration
 * 20261229003_create_gbp_tables.sql. Every DATETIME written here is IST wall-clock (rules.istNow),
 * like the rest of lifecirclefamily; the pool runs with timezone "Z", so DATE/DATETIME values are
 * read back with DATE_FORMAT to keep them as the wall-clock strings they are.
 */
import { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import pulsePool from "../../db-pulse.js";
import type { DailyRow, HealthFlag } from "./gbp.rules.js";

type Db = Pick<typeof pulsePool, "query">;
let db: Db = pulsePool;
/** Tests swap the pool for a fake. */
export function useDb(fake: Db) {
  db = fake;
}

const rows = async <T = any>(sql: string, params: unknown[] = []): Promise<T[]> =>
  (await db.query<RowDataPacket[]>(sql, params))[0] as unknown as T[];
const exec = async (sql: string, params: unknown[] = []) => (await db.query<ResultSetHeader>(sql, params))[0];

const DT = (col: string, as = col.split(".").pop()) => `DATE_FORMAT(${col}, '%Y-%m-%d %H:%i:%s') AS ${as}`;

// ── Locations and the city map ───────────────────────────────────────

export interface LocationRow {
  location_name: string;
  account_name: string;
  title: string;
  place_id: string | null;
  locality: string | null;
  address: string | null;
  phone: string | null;
  website: string | null;
  review_url: string | null;
  is_active: number;
  health: HealthFlag[] | null;
  health_checked_on: string | null;
  cities: string | null; // "Hyderabad, Secunderabad"
  city_ids: string | null;
}

/** New profiles start active only when they are Life Circle's (CareVidya shares the Google login); later syncs never change is_active. */
export async function upsertLocation(
  l: Omit<LocationRow, "review_url" | "is_active" | "health" | "health_checked_on" | "cities" | "city_ids">,
  now: string,
) {
  await exec(
    `INSERT INTO n_gbp_location (location_name, account_name, title, place_id, locality, address, phone, website, last_seen_on, created_on, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE account_name = VALUES(account_name), title = VALUES(title), place_id = VALUES(place_id),
       locality = VALUES(locality), address = VALUES(address), phone = VALUES(phone), website = VALUES(website),
       last_seen_on = VALUES(last_seen_on)`,
    [l.location_name, l.account_name, l.title, l.place_id, l.locality, l.address, l.phone, l.website, now, now,
      /life\s*circle/i.test(l.title) ? 1 : 0],
  );
}

export async function setHealth(locationName: string, flags: HealthFlag[], now: string) {
  await exec(`UPDATE n_gbp_location SET health = ?, health_checked_on = ? WHERE location_name = ?`, [
    JSON.stringify(flags), now, locationName,
  ]);
}

export async function listLocations(): Promise<LocationRow[]> {
  const out = await rows<LocationRow>(
    `SELECT l.location_name, l.account_name, l.title, l.place_id, l.locality, l.address, l.phone, l.website,
            l.review_url, l.is_active, l.health, ${DT("l.health_checked_on")}, ${DT("l.last_seen_on")},
            GROUP_CONCAT(c.name ORDER BY c.id SEPARATOR ', ') AS cities,
            GROUP_CONCAT(c.id ORDER BY c.id) AS city_ids
       FROM n_gbp_location l
       LEFT JOIN n_gbp_city_map m ON m.location_name = l.location_name
       LEFT JOIN n_master_cities c ON c.id = m.city_id
      GROUP BY l.location_name
      ORDER BY l.title`,
  );
  return out.map((r) => ({ ...r, health: typeof r.health === "string" ? JSON.parse(r.health) : r.health }));
}

export async function getLocation(locationName: string): Promise<LocationRow | undefined> {
  return (await listLocations()).find((l) => l.location_name === locationName);
}

/** Open cities with their mapped profile (or none). */
export async function cityMap(): Promise<
  Array<{ city_id: number; city: string; location_name: string | null; title: string | null; is_active: number | null }>
> {
  return rows(
    `SELECT c.id AS city_id, TRIM(c.name) AS city, m.location_name, l.title, l.is_active
       FROM n_master_cities c
       LEFT JOIN n_gbp_city_map m ON m.city_id = c.id
       LEFT JOIN n_gbp_location l ON l.location_name = m.location_name
      WHERE c.status <> 4
      ORDER BY c.id`,
  );
}

export async function setCityMap(cityId: number, locationName: string | null, userId: number | null, now: string) {
  if (!locationName) {
    await exec(`DELETE FROM n_gbp_city_map WHERE city_id = ?`, [cityId]);
    return;
  }
  await exec(
    `INSERT INTO n_gbp_city_map (city_id, location_name, updated_by, updated_on) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE location_name = VALUES(location_name), updated_by = VALUES(updated_by), updated_on = VALUES(updated_on)`,
    [cityId, locationName, userId, now],
  );
}

export async function setLocationFields(locationName: string, f: { review_url?: string | null; is_active?: boolean }) {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (f.review_url !== undefined) { sets.push("review_url = ?"); params.push(f.review_url || null); }
  if (f.is_active !== undefined) { sets.push("is_active = ?"); params.push(f.is_active ? 1 : 0); }
  if (!sets.length) return 0;
  const r = await exec(`UPDATE n_gbp_location SET ${sets.join(", ")} WHERE location_name = ?`, [...params, locationName]);
  return r.affectedRows;
}

/** The profile for a city id, if mapped and active. */
export async function locationForCity(cityId: number | null): Promise<LocationRow | undefined> {
  if (!cityId) return undefined;
  const [m] = await rows<{ location_name: string }>(`SELECT location_name FROM n_gbp_city_map WHERE city_id = ?`, [cityId]);
  if (!m) return undefined;
  const loc = await getLocation(m.location_name);
  return loc && Number(loc.is_active) === 1 ? loc : undefined;
}

// ── Insights ─────────────────────────────────────────────────────────

export async function upsertDaily(locationName: string, days: DailyRow[], now: string) {
  for (const d of days) {
    await exec(
      `INSERT INTO n_gbp_daily (location_name, day, impressions_search, impressions_maps, calls, website_clicks, directions, conversations, updated_on)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE impressions_search = VALUES(impressions_search), impressions_maps = VALUES(impressions_maps),
         calls = VALUES(calls), website_clicks = VALUES(website_clicks), directions = VALUES(directions),
         conversations = VALUES(conversations), updated_on = VALUES(updated_on)`,
      [locationName, d.day, d.impressions_search, d.impressions_maps, d.calls, d.website_clicks, d.directions, d.conversations, now],
    );
  }
}

export async function dailyTotals(from: string, to: string) {
  return rows(
    `SELECT location_name, SUM(calls) AS calls, SUM(website_clicks) AS website_clicks, SUM(directions) AS directions,
            SUM(conversations) AS conversations, SUM(impressions_search + impressions_maps) AS impressions,
            DATE_FORMAT(MAX(day), '%Y-%m-%d') AS last_day
       FROM n_gbp_daily WHERE day BETWEEN ? AND ? GROUP BY location_name`,
    [from, to],
  );
}

// ── Reviews ──────────────────────────────────────────────────────────

export interface ReviewRow {
  review_name: string;
  location_name: string;
  rating: number;
  comment: string | null;
  reviewer: string | null;
  reviewed_on: string;
  reply_text: string | null;
  replied_on: string | null;
  status: "new" | "drafted" | "waiting_cm" | "replied";
  approval_id: string | null;
  cm_note: string | null;
  cm_emp_id: number | null;
  cm_noted_on: string | null;
  alert_sent_on: string | null;
}

const REVIEW_COLS = `r.review_name, r.location_name, r.rating, r.comment, r.reviewer, ${DT("r.reviewed_on")},
  r.reply_text, ${DT("r.replied_on")}, r.status, r.approval_id, r.cm_note, r.cm_emp_id, ${DT("r.cm_noted_on")}, ${DT("r.alert_sent_on")}`;

/** Insert a review seen on Google, or refresh it. A reply made on Google itself marks it replied. */
export async function upsertReview(
  r: { review_name: string; location_name: string; rating: number; comment: string | null; reviewer: string | null; reviewed_on: string; reply_text: string | null; replied_on: string | null },
  now: string,
): Promise<{ isNew: boolean }> {
  const res = await exec(
    `INSERT IGNORE INTO n_gbp_review (review_name, location_name, rating, comment, reviewer, reviewed_on, reply_text, replied_on, status, first_seen_on, updated_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [r.review_name, r.location_name, r.rating, r.comment, r.reviewer, r.reviewed_on, r.reply_text, r.replied_on, r.reply_text ? "replied" : "new", now, now],
  );
  if (res.affectedRows === 1) return { isNew: true };
  await exec(
    `UPDATE n_gbp_review
        SET rating = ?, comment = ?, reply_text = COALESCE(?, reply_text), replied_on = COALESCE(?, replied_on),
            status = IF(? IS NOT NULL, 'replied', status), updated_on = ?
      WHERE review_name = ?`,
    [r.rating, r.comment, r.reply_text, r.replied_on, r.reply_text, now, r.review_name],
  );
  return { isNew: false };
}

export async function getReview(reviewName: string): Promise<ReviewRow | undefined> {
  return (await rows<ReviewRow>(`SELECT ${REVIEW_COLS} FROM n_gbp_review r WHERE r.review_name = ?`, [reviewName]))[0];
}

/** Unanswered reviews since `from` with no draft yet (older ones stay listed, undrafted: no flood on the first sync). */
export async function reviewsToDraft(from: string, limit = 50): Promise<ReviewRow[]> {
  return rows(
    `SELECT ${REVIEW_COLS} FROM n_gbp_review r
       JOIN n_gbp_location l ON l.location_name = r.location_name AND l.is_active = 1
      WHERE r.status = 'new' AND r.reply_text IS NULL AND r.approval_id IS NULL AND r.reviewed_on >= ?
      ORDER BY r.reviewed_on LIMIT ?`,
    [`${from} 00:00:00`, limit],
  );
}

export async function setDraft(reviewName: string, approvalId: string, status: "drafted" | "waiting_cm", now: string) {
  await exec(`UPDATE n_gbp_review SET approval_id = ?, status = ?, updated_on = ? WHERE review_name = ? AND status = 'new'`, [
    approvalId, status, now, reviewName,
  ]);
}

export async function lowReviewsToAlert(from: string): Promise<Array<ReviewRow & { title: string; cities: string | null }>> {
  return rows(
    `SELECT ${REVIEW_COLS}, l.title,
            (SELECT GROUP_CONCAT(TRIM(c.name) SEPARATOR ', ') FROM n_gbp_city_map m JOIN n_master_cities c ON c.id = m.city_id
              WHERE m.location_name = r.location_name) AS cities
       FROM n_gbp_review r
       JOIN n_gbp_location l ON l.location_name = r.location_name AND l.is_active = 1
      WHERE r.rating BETWEEN 1 AND 2 AND r.alert_sent_on IS NULL AND r.reply_text IS NULL AND r.reviewed_on >= ?`,
    [`${from} 00:00:00`],
  );
}

export async function markAlerted(reviewName: string, now: string) {
  await exec(`UPDATE n_gbp_review SET alert_sent_on = ? WHERE review_name = ?`, [now, reviewName]);
}

/** The CM's note on a 1-2 star review; frees its reply draft for approval. */
export async function setCmNote(reviewName: string, note: string, empId: number | null, now: string) {
  const r = await exec(
    `UPDATE n_gbp_review SET cm_note = ?, cm_emp_id = ?, cm_noted_on = ?, updated_on = ?,
            status = IF(status = 'waiting_cm', 'drafted', status)
      WHERE review_name = ?`,
    [note, empId, now, now, reviewName],
  );
  return r.affectedRows;
}

export async function markReplied(reviewName: string, text: string, now: string) {
  await exec(`UPDATE n_gbp_review SET reply_text = ?, replied_on = ?, status = 'replied', updated_on = ? WHERE review_name = ?`, [
    text, now, now, reviewName,
  ]);
}

export async function listReviews(f: { from: string; location?: string; low?: boolean; limit?: number }) {
  const where = ["r.reviewed_on >= ?"];
  const params: unknown[] = [`${f.from} 00:00:00`];
  if (f.location) { where.push("r.location_name = ?"); params.push(f.location); }
  if (f.low) where.push("r.rating <= 2");
  return rows(
    `SELECT ${REVIEW_COLS}, l.title FROM n_gbp_review r JOIN n_gbp_location l ON l.location_name = r.location_name
      WHERE ${where.join(" AND ")} ORDER BY r.reviewed_on DESC LIMIT ?`,
    [...params, Math.min(500, f.limit ?? 200)],
  );
}

export async function reviewStats() {
  return rows(
    `SELECT location_name, COUNT(*) AS reviews, ROUND(AVG(rating), 2) AS avg_rating,
            SUM(reply_text IS NULL) AS unanswered, SUM(rating <= 2 AND reply_text IS NULL) AS low_open
       FROM n_gbp_review GROUP BY location_name`,
  );
}

// ── Review asks ──────────────────────────────────────────────────────

export interface AskCandidate {
  source_key: string;
  kind: "day15" | "closure";
  user_id: number;
  booking_id: number | null;
  term_id: number | null;
  term_day: string | null;
  city_id: number | null;
  first_name: string | null;
  phone: string | null;
  email: string | null;
}

const CONTACT = `u.first_name, u.phone_number AS phone, u.email`;

/** In-service bookings on day 15-17 of service (17 catches up a missed run) with no ask yet. */
export async function dueDay15(today: string): Promise<AskCandidate[]> {
  return rows(
    `SELECT CONCAT('day15:b:', b.id) AS source_key, 'day15' AS kind, b.usr_id AS user_id, b.id AS booking_id,
            NULL AS term_id, NULL AS term_day, sc.city_id, ${CONTACT}
       FROM n_bookings b
       JOIN n_master_status s ON s.id = b.status AND s.code = '10'
       JOIN n_service_city sc ON sc.id = b.service_city_id
       JOIN n_user u ON u.id = b.usr_id
      WHERE DATEDIFF(?, b.service_start_date) BETWEEN 15 AND 17
        AND NOT EXISTS (SELECT 1 FROM n_gbp_review_ask a WHERE a.source_key = CONCAT('day15:b:', b.id))`,
    [today],
  );
}

/** Terminations 2-10 days ago with no ask yet; city from the client's latest booking. */
export async function dueClosures(today: string): Promise<AskCandidate[]> {
  return rows(
    `SELECT CONCAT('closure:t:', t.term_id) AS source_key, 'closure' AS kind, c.usr_id AS user_id, NULL AS booking_id,
            t.term_id, DATE_FORMAT(t.term_date, '%Y-%m-%d') AS term_day,
            (SELECT sc.city_id FROM n_bookings b JOIN n_service_city sc ON sc.id = b.service_city_id
              WHERE b.usr_id = c.usr_id ORDER BY b.id DESC LIMIT 1) AS city_id, ${CONTACT}
       FROM life_clnt_termination t
       JOIN life_client c ON c.clnt_id = t.clnt_id
       JOIN n_user u ON u.id = c.usr_id
      WHERE t.term_date BETWEEN DATE_SUB(?, INTERVAL 10 DAY) AND DATE_SUB(?, INTERVAL 2 DAY)
        AND NOT EXISTS (SELECT 1 FROM n_gbp_review_ask a WHERE a.source_key = CONCAT('closure:t:', t.term_id))`,
    [today, today],
  );
}

/** The rating that decides an ask (see rules.askDecision). */
export async function ratingFacts(userId: number, termId: number | null) {
  const exit = termId
    ? (await rows<{ score_5: number | null; would_recommend: number | null }>(
        `SELECT score_5, would_recommend FROM n_customer_feedback
          WHERE source = 'exit' AND termination_id = ? AND exclude_from_reports = 0 ORDER BY collected_on DESC LIMIT 1`,
        [termId],
      ))[0]
    : undefined;
  const latest = (await rows<{ score_5: number | null; would_recommend: number | null }>(
    `SELECT score_5, would_recommend FROM n_customer_feedback
      WHERE client_user_id = ? AND subject_type = 'company' AND exclude_from_reports = 0
      ORDER BY collected_on DESC LIMIT 1`,
    [userId],
  ))[0];
  const [open] = await rows<{ n: number }>(
    `SELECT COUNT(*) AS n FROM n_feedback_action a
       LEFT JOIN n_customer_feedback f ON a.feedback_table = 'customer' AND f.id = a.feedback_id
       LEFT JOIN n_exit_review e ON a.feedback_table = 'exit_review' AND e.id = a.feedback_id
      WHERE a.status IN ('open', 'in_progress') AND (f.client_user_id = ? OR e.client_user_id = ?)`,
    [userId, userId],
  );
  return { exit: exit ?? null, latest: latest ?? null, openAction: Number(open?.n) > 0 };
}

export async function asksLast90Days(userId: number, now: string): Promise<number> {
  const [r] = await rows<{ n: number }>(
    `SELECT COUNT(*) AS n FROM n_gbp_review_ask WHERE user_id = ? AND status = 'sent' AND sent_on >= DATE_SUB(?, INTERVAL 90 DAY)`,
    [userId, now],
  );
  return Number(r?.n) || 0;
}

export async function insertAsk(a: {
  source_key: string; kind: string; user_id: number; booking_id: number | null; term_id: number | null; city_id: number | null;
  location_name: string | null; token: string; status: "sent" | "skipped" | "failed"; skip_reason: string | null;
  wa_status: string | null; mail_status: string | null; sent_on: string | null; created_on: string;
}) {
  await exec(
    `INSERT IGNORE INTO n_gbp_review_ask (source_key, kind, user_id, booking_id, term_id, city_id, location_name, token, status,
       skip_reason, wa_status, mail_status, sent_on, created_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [a.source_key, a.kind, a.user_id, a.booking_id, a.term_id, a.city_id, a.location_name, a.token, a.status, a.skip_reason,
      a.wa_status, a.mail_status, a.sent_on, a.created_on],
  );
}

/** Record the ask before sending (a crash can't send twice), then its result. */
export async function setAskResult(sourceKey: string, r: { status: "sent" | "failed"; wa_status: string; mail_status: string; sent_on: string | null }) {
  await exec(`UPDATE n_gbp_review_ask SET status = ?, wa_status = ?, mail_status = ?, sent_on = ? WHERE source_key = ?`, [
    r.status, r.wa_status, r.mail_status, r.sent_on, sourceKey,
  ]);
}

export async function remindersDue(now: string) {
  return rows<{
    id: number; token: string; status: string; location_name: string; sent_on: string; clicked_on: string | null;
    reminder_on: string | null; first_name: string | null; phone: string | null; email: string | null; wa_status: string | null;
  }>(
    `SELECT a.id, a.token, a.status, a.location_name, ${DT("a.sent_on")}, ${DT("a.clicked_on")}, ${DT("a.reminder_on")}, a.wa_status, ${CONTACT}
       FROM n_gbp_review_ask a JOIN n_user u ON u.id = a.user_id
      WHERE a.status = 'sent' AND a.clicked_on IS NULL AND a.reminder_on IS NULL
        AND a.sent_on <= DATE_SUB(?, INTERVAL 3 DAY) AND a.sent_on >= DATE_SUB(?, INTERVAL 14 DAY)`,
    [now, now],
  );
}

export async function markReminded(id: number, now: string) {
  await exec(`UPDATE n_gbp_review_ask SET reminder_on = ? WHERE id = ? AND reminder_on IS NULL`, [now, id]);
}

export async function askStats(from: string) {
  return rows(
    `SELECT location_name, status, skip_reason, COUNT(*) AS n, SUM(clicked_on IS NOT NULL) AS clicked
       FROM n_gbp_review_ask WHERE created_on >= ? GROUP BY location_name, status, skip_reason`,
    [`${from} 00:00:00`],
  );
}

// ── People to alert ──────────────────────────────────────────────────

const ACTIVE_EMP = "(e.det_status = 1 AND (e.new_role = 1 OR e.assigned = 1))";

/**
 * Who gets a queue's alert, as the Pending Actions digest decides it (hp-backend
 * pendingActions.queueOwners): My TODO duty holders of the queue when My TODO is in use, else the
 * per-queue owners (n_pending_action_owner). Active employees only.
 */
export async function queueOwners(queueKey: string, today: string) {
  type Owner = { emp_id: number; emp_name: string; email: string | null };
  try {
    const holders = await rows<Owner>(
      `SELECT DISTINCT e.det_id AS emp_id, e.emp_name, NULLIF(e.det_email, '') AS email
         FROM n_todo_duty_queue q
         JOIN n_todo_duty d ON d.id = q.duty_id AND d.active = 1
         JOIN n_todo_assignment a ON a.duty_id = d.id AND a.from_date <= ? AND (a.to_date IS NULL OR a.to_date >= ?)
         JOIN life_emp_details e ON e.det_id = a.emp_id
        WHERE q.queue_key = ? AND ${ACTIVE_EMP}`,
      [today, today, queueKey],
    );
    if (holders.length) return holders;
  } catch (_) {
    // My TODO tables not created on this database: fall through to the owners table.
  }
  return rows<Owner>(
    `SELECT o.emp_id, e.emp_name, NULLIF(e.det_email, '') AS email
       FROM n_pending_action_owner o JOIN life_emp_details e ON e.det_id = o.emp_id
      WHERE o.queue_key = ? AND ${ACTIVE_EMP}`,
    [queueKey],
  );
}

/** Cached Slack user id (n_emp_slack_user, filled by hp-backend pendingActions.slackIdOf). */
export async function slackIdFor(empId: number): Promise<string | null> {
  const [r] = await rows<{ slack_user_id: string | null }>(
    `SELECT slack_user_id FROM n_emp_slack_user WHERE emp_id = ? AND status = 'found'`,
    [empId],
  );
  return r?.slack_user_id ?? null;
}

// ── Site facts ───────────────────────────────────────────────────────

/** The website's call number (server n_pca_setting site_cta, L4), for the phone check. */
export async function siteCallNumber(): Promise<string | null> {
  try {
    const [r] = await rows<{ setting_value: any }>(`SELECT setting_value FROM n_pca_setting WHERE setting_key = 'site_cta'`);
    const v = typeof r?.setting_value === "string" ? JSON.parse(r.setting_value) : r?.setting_value;
    return v?.call_number ? String(v.call_number) : null;
  } catch (_) {
    return null;
  }
}

/** Open city names plus the other spellings URLs and profile names use. */
export async function cityWords(): Promise<string[]> {
  const ALSO: Record<string, string[]> = { bengaluru: ["Bangalore"], gurugram: ["Gurgaon"], vizag: ["Visakhapatnam", "Vishakhapatnam"], mysore: ["Mysuru"], mumbai: ["Navi Mumbai"] };
  const list = await rows<{ name: string }>(`SELECT TRIM(name) AS name FROM n_master_cities WHERE status <> 4`);
  return list.flatMap((c) => [c.name, ...(ALSO[c.name.toLowerCase()] ?? [])]);
}
