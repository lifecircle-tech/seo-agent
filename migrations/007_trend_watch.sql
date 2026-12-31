-- 007_trend_watch.sql
-- L7t "Trend watch" (decisions 29-Dec-2026). Run against the seo-agent database (schema `seo_agent`).
-- Safe to run twice (CREATE TABLE IF NOT EXISTS; seeds use INSERT IGNORE on unique keys).
-- Until it runs, the Trends tab says "not installed" and the Monday job does nothing.
-- The job also needs TREND_WATCH=on (and CRON_ENABLED) in the seo-agent .env.

-- 1. Watch-list. lang = edition of Google News it is searched in (en / hi / te).
--    trends / community apply to English terms only. Anyone with SEO dashboard access edits it (logged).
CREATE TABLE IF NOT EXISTS trend_watch_term (
  id          INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  term        VARCHAR(120) NOT NULL,
  lang        CHAR(2)      NOT NULL DEFAULT 'en',
  category    VARCHAR(20)  NOT NULL DEFAULT 'core',
  use_trends  TINYINT(1)   NOT NULL DEFAULT 1,
  use_news    TINYINT(1)   NOT NULL DEFAULT 1,
  use_community TINYINT(1) NOT NULL DEFAULT 1,
  active      TINYINT(1)   NOT NULL DEFAULT 1,
  updated_by  VARCHAR(64)  NULL,
  updated_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_trend_term (term, lang)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 2. Awareness-day calendar. month_day ('MM-DD') repeats every year; on_date is a one-off
--    (festivals and "2nd Sunday" days move each year). Topics are planned 2 weeks ahead.
CREATE TABLE IF NOT EXISTS trend_calendar (
  id          INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(120) NOT NULL,
  month_day   CHAR(5)      NULL,
  on_date     DATE         NULL,
  theme       VARCHAR(255) NULL,
  active      TINYINT(1)   NOT NULL DEFAULT 1,
  updated_by  VARCHAR(64)  NULL,
  updated_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_trend_calendar (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 3. Edit log for the watch-list and the calendar.
CREATE TABLE IF NOT EXISTS trend_edit_log (
  id          BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
  entity      VARCHAR(12)  NOT NULL,          -- term / calendar
  entity_id   INT          NOT NULL,
  action      VARCHAR(12)  NOT NULL,          -- add / edit
  before_json JSON         NULL,
  after_json  JSON         NULL,
  edited_by   VARCHAR(64)  NULL,
  edited_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_trend_edit_entity (entity, entity_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 4. One row per weekly run (week_of = that Monday, IST).
CREATE TABLE IF NOT EXISTS trend_run (
  week_of     DATE         NOT NULL PRIMARY KEY,
  status      VARCHAR(12)  NOT NULL,          -- running / done / partial / cap_reached / failed
  started_at  DATETIME(3)  NOT NULL,
  finished_at DATETIME(3)  NULL,
  summary     JSON         NULL,
  started_by  VARCHAR(64)  NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 5. What the sources found: headlines, links and rising queries only (no article text).
--    city_key '' = national (India). (Not NULL: NULLs would defeat the unique key on re-runs.)
CREATE TABLE IF NOT EXISTS trend_item (
  id          BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
  week_of     DATE         NOT NULL,
  city_key    VARCHAR(40)  NOT NULL DEFAULT '',
  source      VARCHAR(12)  NOT NULL,          -- trends / news / pib / community / calendar
  lang        CHAR(2)      NOT NULL DEFAULT 'en',
  term        VARCHAR(120) NULL,
  title       VARCHAR(500) NOT NULL,
  url         VARCHAR(1000) NULL,
  url_hash    CHAR(40)     NOT NULL,
  snippet     VARCHAR(400) NULL,
  score       INT          NULL,              -- Trends rise %, or rank
  published   DATETIME     NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_trend_item (week_of, city_key, source, url_hash),
  INDEX idx_trend_item_week (week_of, source)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 6. The Monday brief per city: top 5 topics (each with source item ids) + rising queries.
CREATE TABLE IF NOT EXISTS trend_brief (
  id          BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
  week_of     DATE         NOT NULL,
  city_key    VARCHAR(40)  NOT NULL,
  city_label  VARCHAR(80)  NOT NULL,
  trends_scope VARCHAR(80) NULL,              -- which Trends location fed it (city / state / India)
  topics      JSON         NOT NULL,
  rising      JSON         NULL,
  model       VARCHAR(60)  NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_trend_brief (week_of, city_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 7. "Draft it" results: one per brief topic and kind (gbp / opportunity / social).
CREATE TABLE IF NOT EXISTS trend_draft (
  id          BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
  brief_id    BIGINT       NOT NULL,
  topic_idx   TINYINT      NOT NULL,
  kind        VARCHAR(12)  NOT NULL,
  ref_id      VARCHAR(64)  NULL,              -- approvals.id / opportunities.id
  body        JSON         NULL,              -- social: { facebook, quora, checks }
  created_by  VARCHAR(64)  NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_trend_draft (brief_id, topic_idx, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 8. Spend per month and source (DataForSEO cost from each response; Claude estimated from tokens).
CREATE TABLE IF NOT EXISTS trend_spend (
  month       CHAR(7)      NOT NULL,
  source      VARCHAR(12)  NOT NULL,          -- trends / community / claude
  calls       INT          NOT NULL DEFAULT 0,
  cost_inr    DECIMAL(10,2) NOT NULL DEFAULT 0,
  PRIMARY KEY (month, source)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Seeds: watch-list (from the plan) ...
INSERT IGNORE INTO trend_watch_term (term, lang, category, use_trends, use_news, use_community, updated_by) VALUES
  ('senior care', 'en', 'core', 1, 1, 1, 'seed'),
  ('elder care', 'en', 'core', 1, 1, 1, 'seed'),
  ('home care', 'en', 'core', 1, 1, 1, 'seed'),
  ('home nursing', 'en', 'core', 1, 1, 1, 'seed'),
  ('caretaker for elderly', 'en', 'core', 1, 0, 1, 'seed'),
  ('attendant for elderly', 'en', 'core', 1, 0, 1, 'seed'),
  ('dementia care', 'en', 'condition', 1, 1, 1, 'seed'),
  ('alzheimer', 'en', 'condition', 1, 1, 0, 'seed'),
  ('parkinson', 'en', 'condition', 1, 1, 0, 'seed'),
  ('stroke rehabilitation', 'en', 'condition', 1, 1, 1, 'seed'),
  ('palliative care', 'en', 'condition', 1, 1, 1, 'seed'),
  ('bedridden patient care', 'en', 'condition', 1, 0, 1, 'seed'),
  ('post surgery care', 'en', 'condition', 1, 0, 1, 'seed'),
  ('silver economy', 'en', 'economy', 0, 1, 0, 'seed'),
  ('longevity', 'en', 'economy', 0, 1, 0, 'seed'),
  ('NRI parents care', 'en', 'core', 1, 1, 1, 'seed'),
  ('caregiver training', 'en', 'jobs', 1, 1, 0, 'seed'),
  ('caregiver jobs', 'en', 'jobs', 1, 0, 0, 'seed'),
  ('Ayushman Vay Vandana', 'en', 'scheme', 1, 1, 0, 'seed'),
  ('senior citizen scheme', 'en', 'scheme', 0, 1, 0, 'seed'),
  ('बुजुर्गों की देखभाल', 'hi', 'core', 0, 1, 0, 'seed'),
  ('होम नर्सिंग', 'hi', 'core', 0, 1, 0, 'seed'),
  ('वरिष्ठ नागरिक', 'hi', 'scheme', 0, 1, 0, 'seed'),
  ('వృద్ధుల సంరక్షణ', 'te', 'core', 0, 1, 0, 'seed'),
  ('సీనియర్ సిటిజన్', 'te', 'scheme', 0, 1, 0, 'seed');

-- ... and awareness days. Movable dates are one-offs for 2027: check them each December.
INSERT IGNORE INTO trend_calendar (name, month_day, on_date, theme, updated_by) VALUES
  ('World Cancer Day', '02-04', NULL, 'Cancer care at home', 'seed'),
  ('World Health Day', '04-07', NULL, 'Healthy ageing', 'seed'),
  ('World Parkinson''s Day', '04-11', NULL, 'Parkinson''s care at home', 'seed'),
  ('International Nurses Day', '05-12', NULL, 'Our nurses', 'seed'),
  ('World Elder Abuse Awareness Day', '06-15', NULL, 'Safe, respectful elder care', 'seed'),
  ('National Doctors'' Day (India)', '07-01', NULL, 'Working with family doctors', 'seed'),
  ('World Senior Citizen Day', '08-21', NULL, 'Respect for elders', 'seed'),
  ('World Alzheimer''s Day', '09-21', NULL, 'Dementia care at home', 'seed'),
  ('World Heart Day', '09-29', NULL, 'Heart care for elders', 'seed'),
  ('International Day of Older Persons', '10-01', NULL, 'Ageing with dignity', 'seed'),
  ('World Stroke Day', '10-29', NULL, 'Stroke recovery at home', 'seed'),
  ('World Diabetes Day', '11-14', NULL, 'Diabetes care for elders', 'seed'),
  ('World Kidney Day 2027', NULL, '2027-03-11', 'Kidney care at home', 'seed'),
  ('Mother''s Day 2027', NULL, '2027-05-09', 'Caring for mothers', 'seed'),
  ('Father''s Day 2027', NULL, '2027-06-20', 'Caring for fathers', 'seed'),
  ('World Hospice and Palliative Care Day 2027', NULL, '2027-10-09', 'Comfort care at home', 'seed'),
  ('Diwali 2027 (check date)', NULL, '2027-10-29', 'Festival care for elders living alone', 'seed');
