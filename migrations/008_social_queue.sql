-- 008_social_queue.sql
-- L7a "Social drafting and queue" (decisions 29-Dec-2026). Run against the seo-agent database
-- (schema `seo_agent`) AFTER 007_trend_watch.sql: drafts use the trend briefs and count their Claude cost
-- in trend_spend (same Rs 6,000 monthly cap). Safe to run twice.
-- Nothing is posted automatically: a person posts, then marks the post posted with its URL.
-- The Monday batch also needs SOCIAL_QUEUE=on (and CRON_ENABLED) in the seo-agent .env.

CREATE TABLE IF NOT EXISTS social_post (
  id           BIGINT        NOT NULL AUTO_INCREMENT PRIMARY KEY,
  week_of      DATE          NOT NULL,                 -- Monday (IST) of the week it is planned for
  city_key     VARCHAR(40)   NOT NULL,                 -- lead-target group key (hyderabad, delhi-ncr, pune, ...)
  city_label   VARCHAR(80)   NOT NULL,
  channel      VARCHAR(12)   NOT NULL,                 -- facebook / instagram / x / youtube / linkedin / wa_channel
  slot         TINYINT       NOT NULL DEFAULT 0,       -- Monday batch: 1..3 per channel; on demand: 0
  origin       VARCHAR(8)    NOT NULL,                 -- auto / trend / manual
  topic        VARCHAR(200)  NOT NULL,
  source       JSON          NULL,                     -- { brief_id, topic_idx, urls[] } when from a trend topic
  body         JSON          NOT NULL,                 -- { text, title?, hashtags[] }
  link         VARCHAR(1000) NULL,                     -- site link with utm_source/campaign/content=sp<id>
  wa_code      VARCHAR(12)   NOT NULL,                 -- [IG-PUN] etc. (known to the WhatsApp intake)
  poster_id    INT           NULL,                     -- hp-backend n_poster.id (downloaded with this channel's code)
  post_on      DATE          NOT NULL,
  status       VARCHAR(10)   NOT NULL DEFAULT 'draft', -- draft / approved / posted / skipped
  checks       JSON          NULL,                     -- { blocks[], notes[] }
  created_by   VARCHAR(64)   NULL,
  created_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_by   VARCHAR(64)   NULL,
  updated_at   DATETIME(3)   NULL,
  approved_by  VARCHAR(64)   NULL,
  approved_at  DATETIME(3)   NULL,
  posted_by    VARCHAR(64)   NULL,
  posted_at    DATETIME(3)   NULL,
  posted_url   VARCHAR(1000) NULL,
  skip_reason  VARCHAR(255)  NULL,
  -- one Monday draft per city × channel × slot; on-demand drafts use slot 0 and a unique id suffix
  dedupe_key   VARCHAR(120)  NOT NULL,
  UNIQUE KEY uq_social_post_dedupe (dedupe_key),
  INDEX idx_social_post_week (week_of, city_key),
  INDEX idx_social_post_due (status, post_on)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
