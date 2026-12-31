# Social queue (L7a)

Drafts social posts per city; **people post them by hand**. Nothing here calls a social network.

## Flow
1. **Monday 07:30 IST** (`SOCIAL_QUEUE=on` and `CRON_ENABLED`): per city group, 7 drafts:
   - Facebook Mon / Wed / Fri
   - Instagram Tue / Thu / Sat
   - WhatsApp Channel Mon

   Topics come from that week's trend brief (07:00); the care-topic calendar (`gbp.rules TOPICS`) fills any gaps.
   Re-running is safe: `dedupe_key = week|city|channel|slot`.
2. **On demand:** `POST /seo-agent/social/posts` with a typed topic or a trend topic (Trends → "Add to social queue").
3. **Checks** run on every draft and edit:
   - **Blocks:** health claims, "salary", "the best" / "No. 1" / "100%", too many hashtags, the X 270-character limit, a missing or long YouTube title.
   - **Notes:** soft length norms, a missing WhatsApp code, a phone number, hashtags inside the text.
4. **Approve:** anyone with SEO dashboard access, including the person who drafted the post, once nothing is blocked.
5. **Post by hand**, then **Mark posted**. For WhatsApp Channel posts, tick to confirm instead.
   For every other channel, paste the post's https URL. It must be on that channel's own domain, for example facebook.com or instagram.com.

## Credit
- **Link:** `utm_source=<channel>&utm_medium=social&utm_campaign=<city>&utm_content=sp<id>`.
  The queue counts website enquiries for each post from `n_pca_intake.utm` (read-only).
- **WhatsApp code:** `[FB-PUN]`, `[IG-HYD]`, `[WC-BLR]` and so on, read by the server WhatsApp intake (`pca/lib/attribution.js`).
- **Poster:** attach an approved poster. "Poster for <channel>" downloads the ZIP re-rendered with that channel's code, from hp-backend `/poster-studio/posters/:id/zip?channel=IG`.

## Cost
Claude Haiku costs about Rs 2 a draft. It is recorded in `trend_spend` and counts toward the trend-watch monthly cap (`TREND_MONTHLY_CAP_INR`, default Rs 6,000).

## Files
| File | What |
|---|---|
| `migrations/008_social_queue.sql` | `social_post` (run after 007) |
| `social.rules.ts` | channel norms, weekly plan, WA code, UTM link, checks, posted-URL check (tests: `social.rules.test.ts`) |
| `social.model.ts` | storage + enquiries per post |
| `social.ai.ts` | one draft per channel (Haiku) |
| `social.service.ts` | Monday batch + on-demand draft |
| `social.routes.ts` | `/seo-agent/social` API |
