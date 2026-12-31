# Community finder (L7b)

Finds fresh questions where families ask for elder care. The agent drafts helpful answers, and **named staff post them by hand**.
Nothing here posts to Quora, Reddit or Facebook (S1, S2).

## Flow
1. **Daily search at 08:00 IST** (needs `COMMUNITY_FINDER=on` and `CRON_ENABLED`).
   - For each city group, 3 watch-list terms are searched (rotating daily; set with `COMMUNITY_TERMS_PER_DAY`).
     The terms come from `trend_watch_term` rows with `use_community` on and language `en`.
   - Each term goes to Google via DataForSEO, restricted to site:quora.com and site:reddit.com in the past week.
   - Only Quora question pages and Reddit `/r/<sub>/comments/<id>` threads are kept, and anything over 7 days old is dropped.
   - Each thread is scored:
     - +3 if the city is named
     - +1 per care word (up to 4)
     - +2 if it reads as a question or request
     - up to +2 for freshness
   - The **top 5 new threads** per city are added (score at least 3, one per URL, ever). The **top 2** are drafted at once.
   - Unanswered threads expire after 14 days.
2. **Facebook groups:** groups have no API, so staff paste the post link and its text. The reply is drafted immediately and follows the group's rules note.
3. **Profiles:** these are real staff profiles. Each answer is written in that person's voice and ends with their affiliation line (it must say Life Circle).
   The active profile with the fewest open answers is assigned automatically.
4. **Checks:**
   - Blocks: health claims, "salary", "the best" / "No. 1" / "100%", more than one link, no mention of Life Circle.
   - Notes: length, a missing WhatsApp code on group replies, a phone number.
   - Self-approve is allowed once nothing is blocked and a profile is assigned.
5. **Post by hand, then Mark posted.** This needs the https link of the answer on the site's own domain.

## Credit and targets
- **Link:** `utm_source=<site>&utm_medium=community&utm_campaign=<city>&utm_content=cf<id>`. Website enquiries for each answer are counted from `n_pca_intake.utm`.
- **WhatsApp codes:** `[QU-xxx]`, `[RD-xxx]` and `[FB-xxx]`, all known to the server intake.
- **Weekly target per city:** 5 Quora + Reddit answers and 3 Facebook group replies. The "This week" tab shows each city in green or red.

## Cost
DataForSEO costs about Rs 1 a search and Claude Haiku about Rs 2 a draft. Both count in `trend_spend`, which is shared with trend watch and the social queue (Rs 6,000 a month).
If the cap is reached, the day's run stops with status `cap`.

## Files
| File | What |
|---|---|
| `migrations/009_community_finder.sql` | `community_profile`, `community_group`, `community_thread`, `community_run` (run after 007) |
| `community.rules.ts` | thread URLs, scoring, top-N, link, checks, posted-URL check, weekly progress (tests: `community.rules.test.ts`) |
| `community.model.ts` | storage |
| `community.ai.ts` | one answer (Haiku) |
| `community.service.ts` | daily search, draft, paste |
| `community.routes.ts` | `/seo-agent/community` API |
