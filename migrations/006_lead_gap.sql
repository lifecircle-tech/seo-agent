-- 006_lead_gap.sql
-- L6 "SEO pointed at lead gaps" (decisions 29-Dec-2026). Run against the seo-agent database
-- (schema `seo_agent`). Run once; the ALTER is not re-runnable (MySQL has no ADD COLUMN IF NOT EXISTS).
-- Until it runs, the agent works as before: no tags, no brand facts, no merge tasks
-- (each read falls back when a column or table is missing).

-- 1. Keyword tags: city, intent, intended page; source = target (from config) or discovered.
--    *_manual = 1 when a person set the value on Site Keywords: the automatic tagger never overwrites it.
ALTER TABLE keywords
  ADD COLUMN city              VARCHAR(60)   NULL AFTER keyword,
  ADD COLUMN intent            VARCHAR(12)   NULL AFTER city,
  ADD COLUMN intended_page_url VARCHAR(1000) NULL AFTER intent,
  ADD COLUMN source            VARCHAR(12)   NOT NULL DEFAULT 'discovered' AFTER intended_page_url,
  ADD COLUMN city_manual       TINYINT(1)    NOT NULL DEFAULT 0,
  ADD COLUMN intent_manual     TINYINT(1)    NOT NULL DEFAULT 0,
  ADD COLUMN page_manual       TINYINT(1)    NOT NULL DEFAULT 0,
  ADD INDEX idx_keywords_site_city (site_id, city),
  ADD INDEX idx_keywords_site_source (site_id, source);

-- 2. Brand facts: one row per save (versioned). Prompts may state only these facts.
CREATE TABLE IF NOT EXISTS brand_facts (
  id        INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  site_id   INT          NOT NULL,
  version   INT          NOT NULL,
  facts     JSON         NOT NULL,
  note      VARCHAR(255) NULL,
  saved_by  VARCHAR(64)  NULL,
  saved_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_brand_facts_site_version (site_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 3. Merge tasks: a person adds the 301 in WordPress by hand, then presses Done.
--    Done records the change (change_impact) and starts the 60-day cooldown on both URLs.
CREATE TABLE IF NOT EXISTS merge_tasks (
  id              VARCHAR(36)   NOT NULL PRIMARY KEY,
  site_id         INT           NOT NULL,
  keyword         VARCHAR(512)  NULL,
  from_url        VARCHAR(1000) NOT NULL,
  to_url          VARCHAR(1000) NOT NULL,
  opportunity_id  VARCHAR(36)   NULL,
  status          VARCHAR(12)   NOT NULL DEFAULT 'open',   -- open | done | cancelled
  note            VARCHAR(500)  NULL,
  created_by      VARCHAR(64)   NULL,
  created_at      DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  done_by         VARCHAR(64)   NULL,
  done_at         DATETIME(3)   NULL,
  INDEX idx_merge_tasks_site_status (site_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
