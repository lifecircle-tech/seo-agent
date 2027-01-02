# Google Business Profile engine (organic lead engine L5)

What it does, per Life Circle profile:

| Job | When (IST) | What |
|---|---|---|
| `syncProfiles` | daily 06:30 | Lists every profile the Google login sees into `n_gbp_location`. Health flags: keyword-stuffed name, Google-suggested edits, not verified, phone differs from the website number, no website. A stuffed name gets a proposed clean name in the approvals queue (`gbp_profile_fix`). |
| `syncInsights` | daily 07:00 and the page's Sync button | Last 30 days of calls, website clicks, directions, chats and impressions per profile into `n_gbp_daily`, each kept separate. |
| `syncReviews` | hourly 08:15–21:15 | Reviews into `n_gbp_review`. Reply drafts for unanswered reviews from the last 30 days (`gbp_review_reply`). For a 1–2★ review from the last 7 days, a Slack DM and a mail go to the owners of Pending Actions queue `gbp_low_review`; its reply can't be approved until the CM saves "What was done" on the Google profiles screen. |
| `draftWeeklyPosts` | Monday 08:00 | 2 post drafts per mapped, active profile from the topic calendar (`gbp_post`). |
| `runReviewAsks` | daily 11:00 | Review requests on day 15 of a placement and 2–10 days after a termination, plus one reminder 3 days later if the link wasn't opened. |

Approving a `gbp_*` item in SEO approvals publishes it on Google. If Google refuses, or a check fails, the item stays pending and the reviewer sees why. The checks are: health claims (doses, cure, "best", "salary"), and for replies, privacy (a condition, confirming a client, a phone number).

## Who gets a review request (decided 29-Dec-2026)

Review gating is kept: a client is asked only when their latest rating is 4–5 (or, with no score, they would recommend us) and no feedback action is open. A client with no rating is asked. For a closure, the exit rating decides; with no exit feedback yet, the ask waits up to 7 days. At most 2 requests per client per 90 days. A WhatsApp opt-out is respected, and the request goes by mail only.

> **Risk, as recorded in the plan (L5-2):** Google's review policy forbids asking only satisfied customers. Reviews can be removed or a profile restricted for it.

## WhatsApp templates to submit to Meta (category: Utility or Marketing, language en)

Name e.g. `google_review_request`, set as `GBP_REVIEW_WA_TEMPLATE`:

> Dear {{1}}, thank you for choosing Life Circle in {{2}}. If you have a minute, please share your experience on Google; it helps other families find the right care: {{3}}
> If anything did not go well, just reply here and your care manager will call you.

Optional reminder, `google_review_reminder` → `GBP_REVIEW_WA_REMINDER_TEMPLATE`:

> Dear {{1}}, a gentle reminder: your review of Life Circle in {{2}} would help other families. It takes a minute: {{3}}

## Switch-on order

1. Run `server/migrations/20261229003_create_gbp_tables.sql`, then `lifecircle-hp-backend/db/20261229-gbp-low-review-queue.sql` and `lifecircle-hp-backend/db/20261229-gbp-profiles-permission.sql`.
2. Deploy server (the review link redirect), hp-backend (queue and board column), the web app (Google profiles screen) and seo-agent.
3. seo-agent `.env`: `GBP_ENGINE=on`, the `MAIL_SMTP_*` values and `GBP_REVIEW_LINK_BASE`. Restart.
4. On Marketing → Google profiles: press **Sync profiles now**. Then on **Cities**, map each open city to its profile. Check the **Test link** of each profile opens its review box.
5. When the WhatsApp template is approved: set `GBP_REVIEW_WA_TEMPLATE` and `GBP_REVIEW_ASKS=on`. Restart.

Tests: `npx tsx --test seo-agent/gbp/gbp.rules.test.ts` and `seo-agent/gbp/gbp.publish.test.ts` (no database, no network). Never run seo-agent locally: its crons publish to WordPress and now to Google.
