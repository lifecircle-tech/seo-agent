# Deployment notes — SEO agent update (October 2026)

Changes to two codebases:

- **seo-agent** (this repo): security fixes, safety switches, prompt files, keyword fixes, before/after impact tracking, dismiss reasons, and **ranking fixes** (city-first keyword priority, rewrite cooldown, cannibalisation guard, weekly merge suggestions, weekly rank history, live-page check).
- **Template** (Angular ops app, Marketing → SEO screens): UI for the above, plus fixes.

Nothing here has been run against a real database or deployed. It was verified by:

- TypeScript type-check (`npx tsc --noEmit`). The only error is a pre-existing one in `MCPs/services/lc-client.service.ts` (missing types for `sample/sample.js`).
- Angular build.
- Unit checks for prompt rendering, keyword grounding, impact date windows, keyword prioritisation and week calculation.
- Every new SQL query was run read-only against the QA `seo_agent` data (MySQL 5.7).

Please test on QA before production.

---

## 1. Before you deploy — checklist

| # | Action | Why |
|---|---|---|
| 1 | Confirm **`JWT_SECRET`** is set on the server, and that it is the same secret the ops app signs its tokens with. | The hard-coded fallbacks (`"somesecret"`, `"malti_secret"`) were removed. **The server now refuses to start without it.** |
| 2 | Add **`INTERNAL_API_TOKEN`** (a long random string, e.g. `openssl rand -hex 32`). | `POST /approvals` now requires auth. `cms-connector` queues approvals by calling this API and sends the token in `x-internal-token`. **Without it, new approvals silently stop being created.** It also fixes `gbp-manager` and `reputation-manager`, which were already getting 401 from `GET /approvals/:id`. |
| 3 | Optional: **`SEO_AGENT_MODEL`**. | The model for the SEO generators. Defaults to `claude-sonnet-5`, which is the current behaviour. Deliberately separate from `CLAUDE_MODEL`, which Malti uses with a different default. |
| 4 | Production: leave **`CRON_ENABLED`** and **`DB_AUTO_INIT`** unset (or `true`). On **QA / local copies, set both to `false`.** | New switches. `CRON_ENABLED=false` stops the scheduled jobs (Claude, DataForSEO, WordPress publishing). `DB_AUTO_INIT=false` skips `CREATE TABLE` at startup. |
| 5 | Check whether anything other than the ops app calls `/config/*` or `/sites/*` (for example the old Next.js dashboard at `DASHBOARD_URL`). | These routes now require a login token. The ops app already sends one. |
| 6 | Run **`migrations/002_change_impact.sql`** on the seo-agent database (schema `seo_agent`). | Creates the `change_impact` table and backfills past changes (about 840 rows). Safe to re-run. `DB_AUTO_INIT` would also create the table, but not the backfill. |
| 7 | Run **`migrations/003_keyword_rank_history.sql`**. | Creates the `keyword_rank_history` table and seeds this week's positions as the baseline. Safe to re-run. |
| 8 | Optional: **`PAGE_MATCH_MIN`** (default `80`). | The minimum % of suggested content that must be on the live page before "Mark as created/updated" is accepted. |

`.env.example` documents all of these.

## 2. Deploy order

1. **seo-agent:** run `npm ci`, then `npm run build`. The build now also copies `seo-agent/prompts/*.md` into `dist/`. Then restart.
   - If you run from source with `tsx`, nothing extra is needed.
   - On startup, check the log for `[startup] scheduled jobs ENABLED` (prod) and that there are no `[prompts]` errors.
2. Run the SQL (steps 6 and 7 above) if it hasn't been run yet.
3. **Template:** build and deploy as usual. It is backward compatible: until the backend is live, the new "Result" columns show "Not tracked", the rank-history views show "No weekly history yet", and nothing breaks.

## 3. What changed in seo-agent

### Security
- `requireAuth` added to all `/config/*` routes, the `/sites/*` routes and `POST /approvals` (`seo-agent/routes/*.routes.ts`).
- `middleware/auth.middleware.ts` also accepts `x-internal-token` = `INTERNAL_API_TOKEN` for server-to-server calls. The comparison is constant-time, and it is disabled when the variable is unset.
- `JWT_SECRET` fallbacks removed in `middleware/auth.middleware.ts`, `malti/middleware/auth.js` and `malti/controllers/authController.js`.

### Safety switches (`server.ts`)
- `CRON_ENABLED`: all `cron.schedule(...)` calls now go through `scheduleJob(...)`.
- `DB_AUTO_INIT`: the startup table creation is skipped when this is `false`.

### Bug fixes
- **Edit & Approve published the unedited AI text.** `approveApproval` saved the edited content but sent `approval.updated_content`, which was read before the update, to WordPress. It now publishes the approved (edited) content, for both meta rewrites and canonicals. (`controllers/approvals.controller.ts`)
- **Primary Rank Math keyword was dropped.** `daily_wp_pages_analyser.ts` read `page.primary_keyword`, but `getWPPageDetails` returns `primary_keywords`. Fixed with a `rankMathKeywords()` helper.
- **`getAcknowledgedPageByUrl`** had `WHERE url = ? AND status = 21 OR status = 22`, which matched any updated page. Changed to `status IN (21, 22)`.
- **`optimize_content` and `content_gap` opportunities** were created but never processed. `daily_opportunity_tasks.ts` now handles them with the same handler as `refresh_content`.
  - **Expect a one-off backlog:** up to 5 of each type per site per day until it clears.
- **Meta-title prompt contradicted itself** (60–90 vs 50–60 characters). The writing rules now say title 50–60 and description 150–160.

### Keyword grounding (`seo-agent/utils/grounding.ts`)
- Monthly discovery and the weekly performance check now keep only those `target_keywords` that appear in the data sent to Claude.
- Keywords Claude makes up are dropped and logged (`dropped N keyword(s) not present in the input data`).
- An opportunity left with no keywords is skipped. Expect slightly fewer opportunities.

### Prompts moved to files (`seo-agent/prompts/`)
- The 12 main generator prompts are now `.md` files, rendered with `renderPrompt(name, vars)` using `{{placeholder}}`.
- They were extracted automatically and verified to render **byte-identical** to the old template strings.
- To change a prompt, edit the `.md` file and keep the placeholders.
- Not moved yet: the prompts in `weekly.ts`, `monthly_audit.ts`, link-optimiser, page-generator and reputation-manager.

### Before/after impact tracking
- **New table:** `change_impact` (`models/change-impact.model.ts`, `migrations/002_change_impact.sql`).
- **Recording:** a change is recorded (one row per URL) when:
  - a `meta_rewrite` or `canonical` approval is approved
  - page content is marked created or updated
  - a person completes an opportunity that has a URL
- **Measuring:** a new daily job, **"Measure Change Impact" at 06:30 IST**, fills in Search Console clicks, impressions, CTR and position for the 28 days before and the 28 days after each change. It runs once the after-window plus a 3-day lag has passed, 300 rows per run, retrying up to 5 times.
  - The backfilled rows are all already due, so they fill in over about 3 days. That's about 600 Search Console queries a day.
- **API:**
  - `GET /seo-agent/change-impact?source_type=approval|page_content|opportunity&source_ids=a,b`
  - `GET /seo-agent/change-impact/summary?site_id=1&days=180`
- **Recording failures never fail** the approval or status change that triggered them; they are only logged.

### Opportunities
- `POST /opportunities/:id/ignore` accepts an optional `{ reason }`, stored as `opportunity_details.dismiss_reason`. No schema change.

### Ranking fixes (why rankings weren't moving)
Background: QA data showed 327 keywords with 3+ of our pages competing for them, the same
pages' titles rewritten up to 21 times in 3 months, and keyword selection dominated by
national search volume.

- **Keyword prioritisation rewritten** (`mcp-servers/keyword-researcher/server.ts` → `prioritiseKeywords`).
  - The old score was `volume × 0.4 + …`, so 301k-volume national terms always won. It also gave more points the worse we ranked.
  - The new score favours striking distance (positions 4–20), existing impressions, keywords naming a configured city, then log-scaled volume and ease.
  - Monthly discovery passes the site's cities.
- **Meta rewrite cooldown** (`services/seo-guards.service.ts`). A URL is not rewritten again when:
  - a rewrite is pending,
  - it was rewritten in the last 90 days, or
  - its last rewrite measurably improved clicks (180 days).
  - Applied in `daily_wp_pages_analyser.ts` (pages are filtered) and `daily_opportunity_tasks.ts` (the opportunity is dismissed with the reason).
  - As of the September data, about 325 URLs would have been held back.
- **Cannibalisation guard for new pages** (`daily_opportunity_tasks.ts` → `processNewContentOpportunity`).
  - If an existing page already ranks for the primary keyword (10+ impressions or top 30), the new-page opportunity is converted into a `refresh_content` opportunity for that page instead.
  - "Page already exists" opportunities are now dismissed instead of being retried every day.
- **Weekly merge suggestions** (`orchestrators/weekly_consolidation.ts`, added to the Monday 09:00 job).
  - Up to 10 keywords per site where 3+ pages compete become `consolidate_pages` opportunities: keep the strongest page, merge the others and 301 them.
  - These are for a person; the agent never executes them. They are de-duplicated for 90 days.
- **Weekly rank history** (`services/rank-history.service.ts`). A new **"Weekly Keyword Rank Snapshot" job runs Mondays at 12:00 IST**, after the 08:30 weekly job refreshes positions.
  - `GET /seo-agent/rank-history/keyword/:keyword_id`
  - `GET /seo-agent/rank-history/trend?site_id=1&weeks=12&scope=city|all`
- **"Mark as created/updated" now checks the live page.** `POST /contents/:id/created|updated` returns **409** with the match % when the live page contains less than `PAGE_MATCH_MIN`% of the suggested content.
  - If WordPress can't be reached, the action is allowed and logged.
- `consolidate_pages` opportunities use priority `"1"`/`"2"`. The UI now shows numeric priorities as High/Medium/Low.

## 4. What changed in Template (Marketing → SEO)

- **Approvals History** and **Page Contents (Published tab):** new Result column (click change vs the 28 days before) and a before/after table in the expanded row.
- **Site Overview:** new "Results of SEO changes" card per site (last 180 days).
- **Opportunities:** a Dismiss button with a reason; "Merge competing pages" suggestions; numeric priorities shown as High/Medium/Low.
- **Site Keywords:** a weekly position chart in each keyword's detail panel.
- **Site Overview:** a "City keyword rankings by week" table (top 3 / 4–10 / 11–20 / 20+, and the week-on-week change in top-10 count).
- **Fixes:**
  - The pending approvals queue now really sorts by priority (it sends `sort_by=priority&sort_dir=asc`; the old `sort=priority` was ignored).
  - The Backlinks "Removed" button calls `POST /backlinks/:id/removed` instead of `DELETE`, so history is kept.
  - Live updates are filtered to the site being viewed.

## 5. How to check it worked (after deploy)

1. Log in to the ops app and open Marketing → SEO → Config. The lists load, which confirms the token is accepted on `/config`.
2. Wait for the next `cms-connector` run, or check the logs: new approvals still appear, with no 401 in the logs for `POST /approvals`.
3. Edit & Approve a meta rewrite **on a test page**. WordPress shows the **edited** title. A `change_impact` row appears with `status='waiting'`.
4. The day after the SQL is run: `SELECT status, COUNT(*) FROM change_impact GROUP BY status;` shows `measured` rows. Approvals History shows Result values.
5. After the next weekly and monthly runs, search the log for `dropped` to see how often keywords were being invented.
6. **Cooldown:** on the next quarterly or daily meta-rewrite run, the log shows `[step1] N/M pages eligible for a meta rewrite` and `skip … cooldown until …` lines.
7. **Merge suggestions:** after the first Monday 09:00 run, Opportunities shows "Merge competing pages" items (`SELECT COUNT(*) FROM opportunities WHERE opportunity_type='consolidate_pages';`).
8. **Rank history:** `SELECT week_start, COUNT(*) FROM keyword_rank_history GROUP BY week_start;` shows the baseline week from the SQL, and a new week after each Monday 12:00 run. Site Overview → "City keyword rankings by week" fills in.
9. **Live-page check:** mark a page as updated **before** publishing it. It is refused with "The live page matches only N%…". After publishing, it is accepted.

## 6. Rollback

- **Code:** redeploy the previous build. The new tables, the `dismiss_reason` JSON key and the `consolidate_pages` opportunity type are all harmless to the old code.
- **Data:** `change_impact` and `keyword_rank_history` are only written by this update. If needed, `DROP TABLE change_impact; DROP TABLE keyword_rank_history;` removes them completely.
- **Partial rollback:** each ranking fix is self-contained. The cooldown is `getMetaRewriteBlocks`, the new-page guard is the block at the top of `processNewContentOpportunity`, merge suggestions are one line in the Monday 09:00 job in `server.ts`, and the priority formula is `prioritiseKeywords`.

## Step 0: security lock-down (29-Dec-2026)

What changed:
- **SEO approve permission:** these actions now need the form `/digital-marketing/seo-approve`:
  - Approve, Edit & approve, Retry, Reject and Defer on Approvals
  - Mark published (created / updated) and Reject on Page Contents

  ADMIN always passes. Checked read only against lifecirclefamily user access (PULSE_DATABASE_URL). If the check fails, access is refused.
- **Safe approve:**
  - The row is claimed first (`publishing`), so a double click publishes once.
  - A failed WordPress write becomes `publish_failed` with the error. The Approvals page shows it above the queue with Retry publish.
  - Deferred items can be approved later.
  - Change tracking starts only when the write succeeds.
- **Socket.io:** a connection needs a web login token (handshake `auth.token`, a Bearer header or the `token` cookie) and SEO dashboard access. The dashboard sends the token it already has.
- **Login on the 2 open routes:** `POST /contents` and `GET /seo-agent/report/weekly` now need login.
- `/mcp` and `/emit` were already locked in the Hotfix (INTERNAL_API_TOKEN).
- **WP plugin 1.3.0** (`wp-plugin/claude-seo.php`):
  - Adds the role "Claude SEO Agent" (`read` + `claude_seo_manage`).
  - Bulk meta update writes only the Rank Math title and description. It never changes the post title or status.
  - The agent role may use the core REST API with `context=edit` for GET requests only.
  - Administrators are still accepted.

Order to roll out:
1. Run `lifecircle-hp-backend/db/20261229g-seo-approve-permission.sql` (MIGRATIONS #78). Give the form to the marketing executive's and head's roles. Until then only ADMIN can approve.
2. Install plugin 1.3.0 on every site (upload over 1.2).
3. On each site, create a WP user with role "Claude SEO Agent" and an application password. Put `user:app-password` in `CMS_API_KEY_SITE_<id>` and restart the agent. Check one meta approve and one page read.
4. Remove the old administrator application password from the agent.
5. Deploy the agent and the dashboard together. The new socket check refuses old dashboard builds (they sent an empty token), but live badges simply stop until the page is reloaded.

## Step 0b: job runner and monthly caps (29-Dec-2026)

What changed:
- **Every scheduled job** now runs through `seo-agent/jobs/runner.ts` (20 jobs in `server.ts`; times unchanged, "IST" written as Asia/Kolkata):
  - **One run at a time:** a MySQL `GET_LOCK` per job across every instance. If another instance holds it, the run is recorded as skipped ("running elsewhere"). `noOverlap` is on as well.
  - **Run history:** a `seo_job_run` row per run. A run is ok, partial (it finished but logged errors), failed (it threw) or skipped.
  - **Slack (SEO channel):** a failed run, or a run 60+ min late that never started (checked every 30 min), is posted once per job per day.
  - **Monthly Discovery** now clears last month's "new" flags *before* discovery, instead of at the same time.
- **Monthly caps** (IST month):
  - Claude Rs 15,000 (`SEO_CAP_CLAUDE_INR`) and DataForSEO Rs 10,000 (`SEO_CAP_DFS_INR`), at `SEO_USD_INR` (86).
  - At the cap, **every** SEO Claude or DataForSEO call refuses with "Monthly SEO budget reached", dashboard buttons included. Madhavi is not affected.
  - Slack warns once at 80% and once at 100%. A job stopped by the cap is recorded as skipped, with no failure alert.
  - Claude cost is counted from token usage at list prices (`jobs.rules.ts` price table), whether or not `AI_USAGE_LOG` is off. DataForSEO cost is the `cost` its answer reports.
  - The trend-watch Rs 6,000 cap still applies on top, for trends, social and community.
- **Jobs page** (Marketing → SEO → History & setup → Jobs), view only: next run, last run and result, failures in 7 days, run history, and this month's spend against both caps.
- API: `GET /seo-agent/jobs/status` and `GET /seo-agent/jobs/runs`. Both need login and SEO dashboard access.

Order to roll out:
1. Run `migrations/011_job_runner.sql` on the `seo_agent` schema. Until then jobs run as before, but nothing is recorded and the caps do not stop anything (one log warning).
2. Optional env: `SEO_CAP_CLAUDE_INR`, `SEO_CAP_DFS_INR`, `SEO_USD_INR`, and `SEO_ALERT_SLACK_CHANNEL` (default `SLACK_CHANNEL_ID`). `SLACK_BOT_TOKEN` must be set for the alerts.
3. Deploy the agent and the dashboard. Check the Jobs page lists 20 jobs, with "Off: … is not on" against the flagged ones.

Limits:
- A missed run is caught only while the process is up. A restart that spans a scheduled time is not reported; pm2 restart alerts cover that case.
- A job that catches every error itself and logs nothing shows as ok.

## Steps 1, 2, 3, 9, 9c: fixes and clean-up (29-Dec-2026)

- **Step 1, cost (F11):**
  - **People Also Ask:** stored questions (`paa_questions`, last `PAA_REUSE_DAYS` = 90 days) are reused instead of a new DataForSEO call on every draft. Fresh answers are stored.
  - **Internal links:** content prompts carry the 60 most relevant site URLs (`LINK_CANDIDATES`) as plain lines, not every page as JSON.
  - The null-check bugs from F10 were already fixed in the code.
  - Prompt caching was not added. Each prompt is different per page, so there is little to cache.
- **Step 2, wiring (F1, F2):**
  - hp-backend reads `SEO_AGENT_URL` (old `MALTI_BACKEND_URL` still works). The hard-coded server IP fallback is gone: if neither is set, the proxies answer 502.
  - The unused `/approvals`, `/alerts`, `/contents`, `/api/config` and `/api/sites` mounts are removed.
  - The dashboard's dev socket now uses the same origin (`/web/malti/socket.io`), not the raw server IP.
  - Jobs work on `SEO_JOB_SITES` (default `1,2`, as before) instead of hard-coded site ids.
  - The config screens no longer send a hidden site 1 filter.
- **Step 3, keywords (F4, F5):**
  - Monthly discovery keeps each Search Console query's best page (most clicks), with clicks and impressions summed over pages.
  - Real Search Console queries that Planner did not suggest are kept: 10+ impressions, top 50.
  - An unknown difficulty counts as middling.
- **Step 9, schema (F9, G13):**
  - On **Mark published**, the agent reads the live page and builds FAQPage JSON-LD from its question headings (2 or more needed).
  - The schema is stored through plugin **1.4.0** (`POST /wp-json/claude-seo/v1/schema/<id>`), and the plugin prints it in `<head>` on that page or post.
  - `push_schema_to_page` uses the same route (pages and posts, any site).
- **Step 9c, technical audit (G10–G12, G14):**
  - The daily check is back on (PageSpeed, Core Web Vitals now with an INP alert over 200 ms, crawl errors). Site 2 is no longer skipped when site 1 is healthy.
  - Alerts matching an open alert (same site, module and title) are not inserted again.
  - Google's Indexing API is used only for URLs matching `INDEXING_API_JOB_PATHS` (unset = none); normal pages rely on the sitemap.

Roll-out:
1. Install plugin 1.4.0 on every site (over 1.3). The schema route answers 404 on older plugins, and the agent then logs "plugin is older than 1.4".
2. Set `SEO_AGENT_URL` in hp-backend `.env` (same value as `MALTI_BACKEND_URL`).
3. Deploy agent, hp-backend and dashboard together.

## Steps 10a and 10: testimonial consent and dashboard fixes (30-Dec-2026)

- **Step 10a, testimonial consent (R9):**
  - A media consent request can carry the person's quote and a "First name, City" attribution (hp-backend, Media consent screen).
  - The consent page (server/) shows the quote with the rule: "You may show my comment on the Life Circle website and social pages with my first name and city only. I can withdraw this any time by telling my care manager." The stored agreed text includes the quote. Text version is now `v2-2026-12-30`.
  - Poster studio, Testimonial template: a "Pick a consented quote" list fills quote and attribution. Submit is blocked unless the quote and attribution match an agreed, not-withdrawn consent. The ZIP download answers 409 if that consent was withdrawn after approval.
  - Quotes are used only on posters (your choice). Insight packs stay aggregates only.
  - Hindi and Telugu wording for the quote rule needs a native-speaker check.
- **Step 10, dashboard (F12):**
  - `GET /seo-agent/sites/overview` returns every site in one call: clicks total, average position, open alerts (one query), change markers (one query), impact summary and rank trend. Each part has its own ok / failed status, so a failure no longer looks like "no data".
  - Site overview uses it. Green dashed lines on the clicks chart mark days changes went live. The always-empty Rating / Local pack tiles are replaced by "Changes live".
  - The per-site and per-city overview routes now report Search Console errors (`gsc_error`, `error`) instead of answering with empty data.
  - Site Keywords: new filters for position band (1–3, 4–10, 11–20, 21+, not ranking), has page, and keyword text (also from `?q=`). "N pages compete" has a **Fix competing pages** button.
  - Dashboard home: **Plan page** on each missing service × city (creates one new_content opportunity per URL; `POST /seo-agent/sites/:id/page-plan`), and **Find** on each wasted keyword (opens it in Site Keywords).

Roll-out: run the changed hp SQL `20261229e` (it now also adds `quote`, `quote_attribution`; still unrun). Deploy agent, hp-backend, server and dashboard together.
