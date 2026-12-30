/**
 * Learn weekly (L8) — jobs and helpers.
 *
 *  measureLeads()      leads per tracked page change (28 days before / after), oldest first, so older
 *                      changes are backfilled wherever the lead data exists.
 *  parkCheck()         parks a city × topic group for 90 days after two failed changes in a row.
 *  buildReport()       the "What worked" report: top / bottom 10 by leads, per city, per channel (S7), GBP weeks.
 *  runWeekly()         Monday 09:00 IST (LEARN_WEEKLY=on): all of the above + the mail to LEARN_MAIL_TO.
 *  pastResultsFor()    the PAST RESULTS block for content prompts.
 *  learnRank()         priority factor and park check for the opportunity order.
 */
import { logger } from "../utils/logger.js";
import { verdict as clicksVerdict } from "../services/change-impact.service.js";
import { openCities } from "../lead-gap/lead-gap.model.js";
import { tagCity } from "../lead-gap/lead-gap.rules.js";
import { cityGroups } from "../trends/trends.job.js";
import { sendMail } from "../gbp/gbp.notify.js";
import { CHANNELS as SOCIAL_CHANNELS } from "../social/social.rules.js";
import { SITES as COMMUNITY_SITES } from "../community/community.rules.js";
import * as R from "./learn.rules.js";
import * as M from "./learn.model.js";

export const MAIN_SITE_ID = Number(process.env.LEARN_SITE_ID || 1);
const REPORT_DAYS = 90;
const CHANNEL_DAYS = R.MIN_EFFORT_WEEKS * 7;

const urlWords = (u: string | null | undefined) => String(u ?? "").replace(/^https?:\/\/[^/]+/i, "").replace(/[/_\-.?=&]+/g, " ");

async function cityNames(): Promise<string[]> {
  return (await openCities().catch(() => [])).map((c) => c.name);
}
export function cityOfUrl(url: string | null | undefined, open: string[], hints: Array<string | null | undefined> = []): string | null {
  return [url, ...hints].map((h) => tagCity(urlWords(h), open)).find(Boolean) ?? null;
}

// ── Leads per page change ────────────────────────────────────────────

export async function measureLeads(limit = 300): Promise<{ measured: number; qualified: number; leads: number; clicks_only: number }> {
  const out = { measured: 0, qualified: 0, leads: 0, clicks_only: 0 };
  const due = await M.dueForLeads(R.addDays(R.istDay(), -3), limit);
  if (!due.length) return out;

  const from = due.reduce((m, r) => (R.dayOf(r.before_start) < m ? R.dayOf(r.before_start) : m), R.dayOf(due[0].before_start));
  const to = due.reduce((m, r) => (R.dayOf(r.after_end) > m ? R.dayOf(r.after_end) : m), R.dayOf(due[0].after_end));
  const toEx = R.addDays(to, 1);
  const forms = (await M.formsBetween(from, toEx)).map((f) => ({ day: f.day, path: R.pathOf(f.page_url), q: Number(f.qualified) || 0 }));
  const taps = (await M.tapsBetween(from, toEx)).map((t) => ({ day: t.day, path: R.pathOf(t.path), n: Number(t.taps) || 0 }));
  const open = await cityNames();

  for (const row of due) {
    try {
      const path = R.pathOf(row.url);
      const inW = (day: string, a: unknown, b: unknown) => day >= R.dayOf(a) && day <= R.dayOf(b);
      const f = forms.filter((x) => x.path && x.path === path);
      const t = taps.filter((x) => x.path && x.path === path);
      const n: R.LeadNumbers = {
        before_leads: f.filter((x) => inW(x.day, row.before_start, row.before_end)).length,
        after_leads: f.filter((x) => inW(x.day, row.after_start, row.after_end)).length,
        before_qualified: f.filter((x) => x.q && inW(x.day, row.before_start, row.before_end)).length,
        after_qualified: f.filter((x) => x.q && inW(x.day, row.after_start, row.after_end)).length,
        before_taps: t.filter((x) => inW(x.day, row.before_start, row.before_end)).reduce((s, x) => s + x.n, 0),
        after_taps: t.filter((x) => inW(x.day, row.after_start, row.after_end)).reduce((s, x) => s + x.n, 0),
      };
      const cv = clicksVerdict(row as any);
      const v = R.leadVerdict(n, cv);
      await M.saveLeads(row.id, {
        ...n,
        city: row.city ?? cityOfUrl(row.url, open),
        topic: row.topic ?? R.topicOf([urlWords(row.url)]),
        lead_verdict: v.verdict,
        lead_basis: v.basis,
      });
      out.measured += 1;
      if (v.basis === "qualified") out.qualified += 1;
      else if (v.basis === "leads") out.leads += 1;
      else out.clicks_only += 1;
    } catch (err: any) {
      logger.warn(`[learn] lead numbers failed for change ${row.id}: ${err.message}`);
    }
  }
  logger.info(`[learn] lead numbers for ${out.measured} change(s): ${out.qualified} on qualified, ${out.leads} on leads, ${out.clicks_only} clicks only`);
  return out;
}

// ── Park rule ────────────────────────────────────────────────────────

export async function parkCheck(siteId = MAIN_SITE_ID): Promise<number> {
  const today = R.istDay();
  await M.expireParks(today);
  const judged = await M.judgedChanges(siteId);
  const parks = await M.listParks(siteId);
  const toPark = R.groupsToPark(
    judged.map((c) => ({ id: c.id, city: c.city, topic: c.topic ?? "general", changed_at: new Date(c.changed_at as any).toISOString(), lead_verdict: c.lead_verdict, lead_basis: c.lead_basis })),
    parks,
  );
  for (const g of toPark) {
    await M.insertPark({
      site_id: siteId,
      city: g.city,
      topic: g.topic,
      reason: `The last ${R.PARK_AFTER_FAILS} page changes in ${R.groupLabel(g.city, g.topic)} brought no more leads.`,
      change_ids: g.ids,
      park_until: R.addDays(today, R.PARK_DAYS),
    });
  }
  if (toPark.length) logger.info(`[learn] parked ${toPark.length} keyword group(s) for ${R.PARK_DAYS} days`);
  return toPark.length;
}

// ── Feedback into the agent ──────────────────────────────────────────

/** {{past_results}}: never throws; NO_PAST when nothing is known or the SQL hasn't run. */
export async function pastResultsFor(siteId: number, url: string | null | undefined, hints: Array<string | null | undefined> = []): Promise<string> {
  try {
    const open = await cityNames();
    const city = cityOfUrl(url, open, hints);
    const topic = R.topicOf([urlWords(url), ...hints]);
    const changes = await M.pastChanges(siteId, url || null, city, topic);
    const path = R.pathOf(url);
    const past: R.PastChange[] = changes.map((c) => ({
      changed_at: new Date(c.changed_at as any).toISOString(),
      change_type: c.change_type,
      url: c.url,
      before_leads: c.before_leads,
      after_leads: c.after_leads,
      before_qualified: c.before_qualified,
      after_qualified: c.after_qualified,
      before_taps: c.before_taps,
      after_taps: c.after_taps,
      before_clicks: c.before_clicks,
      after_clicks: c.after_clicks,
      lead_verdict: c.lead_verdict ?? (c.status === "measured" ? clicksVerdict(c as any) : null),
      lead_basis: c.lead_basis ?? (c.status === "measured" ? "clicks" : null),
      same_page: !!path && R.pathOf(c.url) === path,
    }));
    const reasons = url ? await M.reasonsFor(siteId, url) : [];
    return R.pastResultsText(past, reasons);
  } catch (err: any) {
    logger.warn(`[learn] past results unavailable: ${err.message}`);
    return R.NO_PAST;
  }
}

export interface LearnRanker {
  /** 0 when the group is parked (skip), else the priority factor (0.75 – 1.25). */
  factor(o: { opportunity_type: string; url?: string | null; hints?: Array<string | null | undefined> }): Promise<number>;
}
/** One ranker per listing: loads the parks once and caches the city results. Neutral (1) on any failure. */
export async function learnRanker(siteId: number): Promise<LearnRanker> {
  try {
    const today = R.istDay();
    const parks = (await M.listParks(siteId, "parked")).filter((p) => p.park_until >= today);
    const open = await cityNames();
    const cache = new Map<string, number>();
    return {
      async factor(o) {
        try {
          const city = cityOfUrl(o.url, open, o.hints ?? []);
          const topic = R.topicOf([urlWords(o.url), ...(o.hints ?? [])]);
          if (R.isParked(parks, city, topic, today)) return 0;
          if (!city) return 1;
          const key = `${city}|${o.opportunity_type}`;
          if (!cache.has(key)) cache.set(key, R.priorityFactor(await M.cityResults(siteId, city, R.changeTypesFor(o.opportunity_type))));
          return cache.get(key) ?? 1;
        } catch {
          return 1;
        }
      },
    };
  } catch {
    return { factor: async () => 1 };
  }
}

// ── Report ───────────────────────────────────────────────────────────

const channelLabel = (k: string) => R.CHANNEL_LABELS[k] ?? (SOCIAL_CHANNELS as any)[k]?.label ?? (COMMUNITY_SITES as any)[k]?.label ?? k;

export async function buildReport(weekOf: string, by = "job", siteId = MAIN_SITE_ID) {
  const end = weekOf; // report covers up to the Sunday before this Monday
  const reportFrom = R.addDays(end, -REPORT_DAYS);
  const groups = await cityGroups().catch(() => []);
  const groupOfCity = (name: string | null | undefined) => {
    const n = String(name ?? "").toLowerCase();
    return groups.find((g) => g.cities.some((c) => c.toLowerCase() === n)) ?? null;
  };
  const items: R.ScoredItem[] = [];

  // 1. Page changes judged in the window
  const judged = (await M.judgedChanges(siteId, reportFrom)).filter((c) => R.dayOf(c.after_end) < end);
  for (const c of judged) {
    const qualified = c.lead_basis === "qualified" ? (c.after_qualified ?? 0) - (c.before_qualified ?? 0) : 0;
    const leads = (c.after_leads ?? 0) + (c.after_taps ?? 0) - (c.before_leads ?? 0) - (c.before_taps ?? 0);
    items.push({
      kind: "page",
      id: c.id,
      label: `${c.change_type.replace(/^opportunity:/, "")} ${R.pathOf(c.url) ?? c.url}`,
      city: c.city,
      channel: "website",
      qualified,
      leads,
      basis: c.lead_basis ?? "clicks",
      detail:
        c.lead_basis === "clicks"
          ? `clicks only ${c.before_clicks ?? 0} → ${c.after_clicks ?? 0} (${c.lead_verdict ?? "n/a"})`
          : `${c.lead_basis}: before ${c.lead_basis === "qualified" ? c.before_qualified : (c.before_leads ?? 0) + (c.before_taps ?? 0)}, after ${c.lead_basis === "qualified" ? c.after_qualified : (c.after_leads ?? 0) + (c.after_taps ?? 0)} (${c.lead_verdict})`,
    });
  }

  // 2. Social posts and community answers posted in the window (at least 7 days old)
  const yearFrom = R.addDays(end, -365);
  const social = await M.socialPosted(yearFrom, end);
  const community = await M.communityPosted(yearFrom, end);
  const gbp = await M.gbpPosted(yearFrom, end);
  const recent = (d: string) => d >= reportFrom && d <= R.addDays(end, -7);
  const sp = await M.enquiriesWithQualified(social.filter((p) => recent(p.posted_day)).map((p) => p.id), "sp");
  const cf = await M.enquiriesWithQualified(community.filter((p) => recent(p.posted_day)).map((p) => p.id), "cf");
  for (const p of social.filter((x) => recent(x.posted_day))) {
    const e = sp.get(p.id) ?? { n: 0, q: 0 };
    items.push({ kind: "social", id: String(p.id), label: `${channelLabel(p.channel)}: ${p.topic}`, city: p.city_label, channel: p.channel, qualified: e.q, leads: e.n, basis: "utm", detail: `posted ${p.posted_day}` });
  }
  for (const p of community.filter((x) => recent(x.posted_day))) {
    const e = cf.get(p.id) ?? { n: 0, q: 0 };
    items.push({ kind: "community", id: String(p.id), label: `${channelLabel(p.channel)}: ${p.topic}`, city: p.city_label, channel: p.channel, qualified: e.q, leads: e.n, basis: "utm", detail: `posted ${p.posted_day}` });
  }

  // 3. Leads by source per day (channels and GBP), GBP calls
  const leadRows = await M.leadsBySource(R.addDays(end, -Math.max(REPORT_DAYS, CHANNEL_DAYS) - 7), R.addDays(end, 7));
  const calls = await M.gbpCalls(R.addDays(end, -REPORT_DAYS - 7), R.addDays(end, 7));

  // GBP: per city, per posting week — 7 days from the first post vs the 7 days before
  const gbpWeeks = new Map<string, { city: string; first: string; posts: number }>();
  for (const p of gbp.filter((x) => x.city && x.posted_day >= reportFrom && x.posted_day <= R.addDays(end, -7))) {
    const g = groupOfCity(p.city);
    const key = `${g?.key ?? p.city}|${R.weekOf(Date.parse(`${p.posted_day}T06:30:00Z`))}`;
    const cur = gbpWeeks.get(key);
    if (!cur) gbpWeeks.set(key, { city: p.city as string, first: p.posted_day, posts: 1 });
    else { cur.posts += 1; if (p.posted_day < cur.first) cur.first = p.posted_day; }
  }
  const gbpCityRows: any[] = [];
  for (const [key, w] of gbpWeeks) {
    const g = groupOfCity(w.city);
    const cities = (g?.cities ?? [w.city]).map((c) => c.toLowerCase());
    const win = R.gbpWindows(w.first);
    const sum = (from: string, to: string) => {
      const ls = leadRows.filter((r) => r.day >= from && r.day <= to && cities.includes(String(r.city).toLowerCase()) && R.channelOfSource(r.source) === "gbp");
      return {
        calls: calls.filter((r) => r.day >= from && r.day <= to && cities.includes(String(r.city).toLowerCase())).reduce((s, r) => s + (Number(r.calls) || 0), 0),
        leads: ls.reduce((s, r) => s + (Number(r.leads) || 0), 0),
        qualified: ls.reduce((s, r) => s + (Number(r.qualified) || 0), 0),
      };
    };
    const before = sum(win.before_from, win.before_to);
    const after = sum(win.after_from, win.after_to);
    const row = { key, city_label: g?.label ?? w.city, week_first_post: w.first, posts: w.posts, before, after };
    gbpCityRows.push(row);
    items.push({
      kind: "gbp",
      id: key,
      label: `GBP posts (${w.posts}) week of ${w.first}`,
      city: row.city_label,
      channel: "gbp",
      qualified: after.qualified - before.qualified,
      leads: after.calls + after.leads - before.calls - before.leads,
      basis: "week",
      detail: `calls ${before.calls} → ${after.calls}, GBP leads ${before.leads} → ${after.leads}`,
    });
  }

  // 4. Channels per city (S7): items posted vs qualified leads from that source, last 8 weeks
  const chFrom = R.addDays(end, -CHANNEL_DAYS);
  const cells = new Map<string, R.ChannelCell & { city_label: string }>();
  const cell = (cityKey: string, cityLabel: string, channel: string) => {
    const k = `${cityKey}|${channel}`;
    if (!cells.has(k)) cells.set(k, { city_key: cityKey, city_label: cityLabel, channel, items: 0, qualified: 0, leads: 0, first_item_day: null });
    return cells.get(k)!;
  };
  const addItem = (cityKey: string, cityLabel: string, channel: string, day: string) => {
    const c = cell(cityKey, cityLabel, channel);
    if (!c.first_item_day || day < c.first_item_day) c.first_item_day = day;
    if (day >= chFrom && day < end) c.items += 1;
  };
  for (const p of social) addItem(p.city_key, p.city_label, p.channel, p.posted_day);
  for (const p of community) addItem(p.city_key, p.city_label, p.channel, p.posted_day);
  for (const p of gbp) {
    const g = groupOfCity(p.city);
    if (g) addItem(g.key, g.label, "gbp", p.posted_day);
  }
  for (const r of leadRows.filter((x) => x.day >= chFrom && x.day < end)) {
    const ch = R.channelOfSource(r.source);
    const g = groupOfCity(r.city);
    if (!ch || !g) continue;
    const c = cell(g.key, g.label, ch);
    c.leads += Number(r.leads) || 0;
    c.qualified += Number(r.qualified) || 0;
  }
  const today = R.addDays(end, -1);
  const channels = [...cells.values()]
    .map((c) => ({ ...R.channelScore(c, today), city_label: c.city_label, channel_label: channelLabel(c.channel) }))
    .sort((a, b) => a.city_label.localeCompare(b.city_label) || b.qualified - a.qualified);

  // 5. Per city roll-up
  const cityRows = groups.map((g) => {
    const mine = items.filter((i) => i.city && (g.cities.some((c) => c.toLowerCase() === String(i.city).toLowerCase()) || i.city === g.label));
    const pages = mine.filter((i) => i.kind === "page");
    const pageJudged = judged.filter((c) => c.city && g.cities.some((x) => x.toLowerCase() === String(c.city).toLowerCase()));
    return {
      key: g.key,
      label: g.label,
      page_changes: pages.length,
      page_improved: pageJudged.filter((c) => c.lead_verdict === "improved").length,
      page_failed: pageJudged.filter((c) => R.isFailure(c.lead_verdict, c.lead_basis)).length,
      posts: mine.filter((i) => i.kind === "social" || i.kind === "community").length,
      post_leads: mine.filter((i) => i.kind === "social" || i.kind === "community").reduce((s, i) => s + i.leads, 0),
      post_qualified: mine.filter((i) => i.kind === "social" || i.kind === "community").reduce((s, i) => s + i.qualified, 0),
      top: R.topBottom(mine, 3).top,
    };
  });

  const parks = await M.listParks(siteId, "parked");
  const newParks = parks.filter((p) => p.parked_at.slice(0, 10) >= R.addDays(end, -7));
  const tb = R.topBottom(items, 10);
  return {
    week_of: weekOf,
    site_id: siteId,
    range: { from: reportFrom, to: R.addDays(end, -1) },
    built_by: by,
    counts: {
      page_changes: judged.length,
      on_qualified: judged.filter((c) => c.lead_basis === "qualified").length,
      on_leads: judged.filter((c) => c.lead_basis === "leads").length,
      clicks_only: judged.filter((c) => c.lead_basis === "clicks").length,
      social: items.filter((i) => i.kind === "social").length,
      community: items.filter((i) => i.kind === "community").length,
      gbp_weeks: gbpCityRows.length,
    },
    top: tb.top,
    bottom: tb.bottom,
    cities: cityRows,
    channels,
    min_effort: channels.filter((c) => c.min_effort).map((c) => ({ city_label: c.city_label, channel: c.channel_label })),
    gbp: gbpCityRows,
    parked: parks.map((p) => ({ id: p.id, label: R.groupLabel(p.city, p.topic), until: p.park_until, reason: p.reason })),
    parked_new: newParks.length,
  };
}

export async function mailReport(weekOf: string, report: Awaited<ReturnType<typeof buildReport>>, siteId = MAIN_SITE_ID): Promise<string> {
  const to = String(process.env.LEARN_MAIL_TO || "").split(",").map((s) => s.trim()).filter((s) => /^[^@\s]+@[^@\s]+$/.test(s));
  if (!to.length) return "no_recipients";
  const html = R.mailHtml({
    week_of: weekOf,
    top: report.top.slice(0, 5),
    bottom: report.bottom.slice(0, 5),
    parked_new: report.parked_new,
    min_effort: report.min_effort,
    link: process.env.LEARN_DASHBOARD_URL || null,
  });
  let sent = 0;
  for (const addr of to) if ((await sendMail(addr, `What worked — week of ${weekOf}`, html)) === "sent") sent += 1;
  if (sent) await M.markMailed(siteId, weekOf, to.join(","));
  return sent ? `sent to ${sent}` : "failed";
}

export async function runWeekly(by = "job", weekArg?: string, mail = true) {
  const week = weekArg && R.isMonday(weekArg) ? weekArg : R.weekOf();
  const out: Record<string, unknown> = { week };
  try {
    if (!(await M.installed())) {
      logger.warn("[learn] not installed (seo_agent SQL 010 not run): skipped");
      return { ...out, skipped: "not_installed" };
    }
    out.leads = await measureLeads();
    out.parked = await parkCheck();
    const report = await buildReport(week, by);
    await M.saveReport(MAIN_SITE_ID, week, report, by);
    out.top = report.top.length;
    if (mail) out.mail = await mailReport(week, report);
    logger.info(`[learn] week ${week}: ${JSON.stringify(out)}`);
  } catch (err: any) {
    logger.error(`[learn] weekly run failed: ${err.message}`);
    out.error = "failed";
  }
  return out;
}
