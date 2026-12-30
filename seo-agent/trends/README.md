# Trend watch (L7t)

Every Monday at 07:00 IST the job builds a brief for each city: up to 5 topics, each with its source link. The brief is made from four sources:

- Google Trends rising searches
- Google News (English, Hindi and Telugu) plus PIB releases
- Quora, Reddit and YouTube questions found through Google search
- awareness days in the next 2 weeks

Marketing sees it on SEO dashboard → Trends. From there they can:

- **Draft it** into three places:
  - the GBP queue (approving publishes)
  - an SEO page opportunity (the daily agent drafts the page)
  - copy-ready social text, which staff post by hand
- **Add to keywords** for a rising search (source = trend).

## Switch on

1. Run `migrations/007_trend_watch.sql` on the `seo_agent` schema. It seeds the watch-list and the awareness days.
2. In the seo-agent `.env`, set `TREND_WATCH=on` (`CRON_ENABLED` must also be on), then restart.
3. Press **Run now** on the Trends tab once. Check that each city's "Google Trends data from" line names the city or state you expect.

## Settings (optional, in .env)

| Name | Default | What it does |
|---|---|---|
| `TREND_MONTHLY_CAP_INR` | 6000 | Monthly cap (Rs) for DataForSEO plus Claude. The run stops paying once it is reached. |
| `TREND_USD_INR` | 85 | Rate used to turn DataForSEO and Claude USD costs into Rs. |
| `TREND_MODEL` | claude-sonnet-5-6 | Model for the weekly brief. |
| `TREND_SOCIAL_MODEL` | claude-haiku-5-5 | Model for the social text. |
| `TREND_CLAUDE_USD_IN` / `_OUT` | 3 / 15 | Claude price per million tokens, used to estimate spend. |
| `TREND_COMMUNITY_TERMS` | 6 | How many English watch terms are searched on Quora/Reddit/YouTube per city. |
| `TREND_LOCATIONS` | built in | JSON override of the Google Trends location per city, e.g. `{"pune":{"names":["Pune,Maharashtra,India"],"code":"PUN"}}`. |
| `TREND_PIB_FEEDS` | PIB press-release RSS | Comma-separated RSS URLs. The PIB feed serves Hindi titles and sometimes returns an HTML page; a miss is only a warning. |

## Rules kept

- **S9, sources:** a topic must cite items found that week. Any topic without one is dropped.
- **What is stored:** only headlines, links and short snippets. No article text is saved.
- **Social posting:** stays human. Social text carries the WhatsApp codes (`[FB-PUN]`, `[IG-PUN]`, `[QU-PUN]`), UTM links and the health-claims check.
- **GBP drafts:** use the city's insight pack and the GBP rules.
