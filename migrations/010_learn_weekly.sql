-- 010_learn_weekly.sql
-- L8 "Learn weekly" (decisions 29-Dec-2026). Run against the seo-agent database (schema `seo_agent`)
-- AFTER 002_change_impact.sql. The ALTER is not re-runnable (MySQL has no ADD COLUMN IF NOT EXISTS);
-- the CREATE TABLEs are.
-- Until it runs, the agent works as before: clicks-only verdicts, no past results in prompts, nothing parked.
-- Lead numbers are read from lifecirclefamily (read only): n_pca_intake (website forms by page),
-- n_user (qualified = lead_status 1), n_site_page_stat (Call / WhatsApp taps), n_gbp_daily (GBP calls).
-- The weekly job also needs LEARN_WEEKLY=on (and CRON_ENABLED); the Monday mail needs LEARN_MAIL_TO.

-- 1. Leads per change: the same 28-day before / after windows as the clicks.
ALTER TABLE change_impact
  ADD COLUMN city              VARCHAR(60)  NULL AFTER url_hash,
  ADD COLUMN topic             VARCHAR(40)  NULL AFTER city,              -- keyword group: city × topic (learn.rules TOPICS)
  ADD COLUMN before_leads      INT          NULL,                         -- website forms sent from this page
  ADD COLUMN after_leads       INT          NULL,
  ADD COLUMN before_qualified  INT          NULL,                         -- of those, PCA-qualified (n_user.lead_status = 1)
  ADD COLUMN after_qualified   INT          NULL,
  ADD COLUMN before_taps       INT          NULL,                         -- Call + WhatsApp taps on this page
  ADD COLUMN after_taps        INT          NULL,
  ADD COLUMN lead_verdict      VARCHAR(10)  NULL,                         -- improved / declined / unchanged
  ADD COLUMN lead_basis        VARCHAR(10)  NULL,                         -- qualified / leads / clicks (clicks only: under 3 leads)
  ADD COLUMN leads_measured_at DATETIME(3)  NULL,
  ADD INDEX idx_change_impact_group (site_id, city, topic),
  ADD INDEX idx_change_impact_leads (leads_measured_at);

-- 2. Parked keyword groups: a city × topic whose page changes failed (lead verdict "declined") twice
--    in a row is parked for 90 days. Parked groups get no new opportunities; Unpark ends it early.
CREATE TABLE IF NOT EXISTS learn_park (
  id           INT           NOT NULL AUTO_INCREMENT PRIMARY KEY,
  site_id      INT           NOT NULL,
  city         VARCHAR(60)   NOT NULL,                  -- '' = no city
  topic        VARCHAR(40)   NOT NULL,
  reason       VARCHAR(500)  NOT NULL,
  change_ids   JSON          NULL,                      -- the two change_impact ids that failed
  parked_at    DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  park_until   DATE          NOT NULL,
  status       VARCHAR(10)   NOT NULL DEFAULT 'parked', -- parked / unparked / expired
  unparked_by  VARCHAR(64)   NULL,
  unparked_at  DATETIME(3)   NULL,
  INDEX idx_learn_park_active (site_id, status, park_until),
  INDEX idx_learn_park_group (site_id, city, topic)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 3. The weekly "What worked" report, one row per site and week (Monday, IST). Rebuilt on demand.
CREATE TABLE IF NOT EXISTS learn_report (
  id          INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  site_id     INT          NOT NULL,
  week_of     DATE         NOT NULL,
  report      JSON         NOT NULL,
  built_by    VARCHAR(64)  NULL,
  built_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  mailed_to   VARCHAR(500) NULL,
  mailed_at   DATETIME(3)  NULL,
  UNIQUE KEY uq_learn_report_week (site_id, week_of)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
