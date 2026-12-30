-- 009_community_finder.sql
-- L7b "Community finder" (decisions 29-Dec-2026). Run against the seo-agent database (schema `seo_agent`)
-- AFTER 007_trend_watch.sql (search terms come from trend_watch_term; searches and drafts count their cost
-- in trend_spend under the same Rs 6,000 monthly cap). Safe to run twice.
-- Nothing is posted automatically: a named staff member posts the answer and pastes its URL back (S1, S2).
-- The daily search also needs COMMUNITY_FINDER=on (and CRON_ENABLED) in the seo-agent .env.

-- Real, named staff profiles that post answers (S1: affiliation always disclosed).
CREATE TABLE IF NOT EXISTS community_profile (
  id           INT           NOT NULL AUTO_INCREMENT PRIMARY KEY,
  site         VARCHAR(10)   NOT NULL,                 -- quora / reddit / facebook
  name         VARCHAR(80)   NOT NULL,                 -- the person's real name as shown on the profile
  role_line    VARCHAR(200)  NOT NULL,                 -- affiliation line, e.g. "I lead care operations at Life Circle."
  profile_url  VARCHAR(500)  NULL,
  active       TINYINT(1)    NOT NULL DEFAULT 1,
  created_by   VARCHAR(40)   NULL,
  created_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_by   VARCHAR(40)   NULL,
  updated_at   DATETIME(3)   NULL,
  INDEX idx_cprofile_site (site, active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Facebook groups staff watch per city (no API: posts are pasted in by hand).
CREATE TABLE IF NOT EXISTS community_group (
  id           INT           NOT NULL AUTO_INCREMENT PRIMARY KEY,
  city_key     VARCHAR(40)   NOT NULL,
  name         VARCHAR(160)  NOT NULL,
  url          VARCHAR(500)  NULL,
  rules_note   VARCHAR(500)  NULL,                     -- the group's own rules on links / promotion (S2)
  active       TINYINT(1)    NOT NULL DEFAULT 1,
  created_by   VARCHAR(40)   NULL,
  created_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_by   VARCHAR(40)   NULL,
  updated_at   DATETIME(3)   NULL,
  INDEX idx_cgroup_city (city_key, active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One question / thread / group post and its answer.
CREATE TABLE IF NOT EXISTS community_thread (
  id           BIGINT        NOT NULL AUTO_INCREMENT PRIMARY KEY,
  site         VARCHAR(10)   NOT NULL,                 -- quora / reddit / facebook
  origin       VARCHAR(8)    NOT NULL,                 -- search / paste
  city_key     VARCHAR(40)   NOT NULL,
  city_label   VARCHAR(80)   NOT NULL,
  url          VARCHAR(1000) NOT NULL,                 -- normalised thread URL
  url_hash     CHAR(40)      NOT NULL,                 -- sha1 of url (one row per thread, ever)
  title        VARCHAR(500)  NOT NULL,                 -- question title, or the pasted post text (first 500)
  snippet      TEXT          NULL,
  published    DATETIME      NULL,
  term         VARCHAR(120)  NULL,                     -- the watch-list term that found it
  score        DECIMAL(6,2)  NOT NULL DEFAULT 0,
  group_id     INT           NULL,                     -- community_group, for pasted Facebook posts
  found_on     DATE          NOT NULL,                 -- IST day it entered the list
  status       VARCHAR(10)   NOT NULL DEFAULT 'new',   -- new / drafted / approved / posted / skipped / expired
  profile_id   INT           NULL,                     -- who will post it
  answer       TEXT          NULL,
  checks       JSON          NULL,                     -- { blocks[], notes[] }
  link         VARCHAR(1000) NULL,                     -- site link with utm_source=<site>&utm_content=cf<id>
  wa_code      VARCHAR(12)   NOT NULL,                 -- [QU-PUN] / [RD-HYD] / [FB-BLR]
  created_by   VARCHAR(40)   NULL,
  created_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  drafted_at   DATETIME(3)   NULL,
  updated_by   VARCHAR(40)   NULL,
  updated_at   DATETIME(3)   NULL,
  approved_by  VARCHAR(40)   NULL,
  approved_at  DATETIME(3)   NULL,
  posted_by    VARCHAR(40)   NULL,
  posted_at    DATETIME(3)   NULL,
  posted_url   VARCHAR(1000) NULL,
  skip_reason  VARCHAR(300)  NULL,
  UNIQUE KEY uq_cthread_url (url_hash),
  INDEX idx_cthread_list (status, city_key, found_on),
  INDEX idx_cthread_posted (posted_at, city_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per daily run (IST day).
CREATE TABLE IF NOT EXISTS community_run (
  day          DATE          NOT NULL PRIMARY KEY,
  status       VARCHAR(10)   NOT NULL,                 -- running / done / failed / cap
  summary      JSON          NULL,
  started_by   VARCHAR(40)   NULL,
  started_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at  DATETIME(3)   NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
