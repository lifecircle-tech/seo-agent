# Learn weekly (L8): "What worked"

Every change is scored by the leads it brought in its city, and the results go back to the agent.

## What is scored

| Item | Lead numbers | Verdict |
|---|---|---|
| Page change (change_impact) | Website forms from that page (n_pca_intake.payload.page_url), how many became qualified (lead_user_id → n_user.lead_status = 1), Call + WhatsApp taps (n_site_page_stat). Same 28-day windows as the clicks. | Qualified leads when the two windows hold 3+; else forms + taps; else the clicks verdict ("clicks only"). Better / worse only past **2 leads and 30 %**. |
| Social post (sp<id>), community answer (cf<id>) | Enquiries from the post's link (utm_content) and qualified among them | Ranked by qualified, then enquiries |
| GBP posts | City level: GBP calls (n_gbp_daily) and leads with source "Google Maps / Business Profile", 7 days from the week's first post vs the 7 days before | Ranked by qualified change, then calls + leads change |
| Channels per city (S7) | Items posted in 8 weeks vs leads whose n_user source is that channel | Minimum effort: 8+ weeks, 8+ items, 0 qualified |

Older changes are backfilled, oldest first, wherever the lead data exists. The page-stats table only exists from server migration 20261229001. On QA, website forms carry the page URL, but few are linked to a lead (lead_user_id).

## Feedback into the agent

- **PAST RESULTS** (`{{past_results}}` in new_content, refresh_content, page_content_faq and page_content_post) holds:
  - the last 3 changes on the URL and its keyword group (type, numbers, verdict);
  - the last reject / dismiss reasons for that URL.
- **Priority:** in `getPlannedOpportunitiesByType`, rank = (lead-gap rank) × factor.
  - The factor runs from 0.75 to 1.25, depending on how the opportunity's change types did in that city.
  - At least 2 judged changes are needed, otherwise the factor is 1.
- **Parking:** the keyword group is city × topic (learn.rules `TOPICS`). If its last 2 judged page changes failed, it is parked for 90 days and its opportunities are skipped. Unpark is on the page.
  - "Failed" means declined, or unchanged when there were enough leads to judge.
  - "Unchanged" on clicks only does not count as a failure.

## Running

- Monday 09:00 IST, `LEARN_WEEKLY=on` (with CRON_ENABLED). The run:
  1. adds lead numbers to changes;
  2. expires old parks and parks failed groups;
  3. builds the report into `learn_report`;
  4. mails the top / bottom 5 to `LEARN_MAIL_TO` (comma list), using the GBP mailer (MAIL_SMTP_*).
- `LEARN_DASHBOARD_URL` (optional) adds a link in the mail. `LEARN_SITE_ID` defaults to 1.
- API: `/seo-agent/learn/status | report | report/build | parks | parks/:id/unpark | past`.
- Needs `migrations/010_learn_weekly.sql`. Without it, prompts get "No past results…", nothing is parked and the ranking is unchanged.
- Tests: `npx tsx --test learn/learn.rules.test.ts learn/learn.service.test.ts`.
