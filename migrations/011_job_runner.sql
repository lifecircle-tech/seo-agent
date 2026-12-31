-- 011_job_runner.sql
-- Step 0b "Job runner" (decisions 29-Dec-2026). Run against the seo-agent database (schema `seo_agent`).
-- Re-runnable (CREATE TABLE IF NOT EXISTS only).
-- Until it runs, jobs still run as before, but nothing is recorded: no run history, no missed-run or
-- failure alerts and no monthly spend count, so the Claude / DataForSEO caps cannot stop anything.

-- 1. One row per job run (scheduled or skipped).
CREATE TABLE IF NOT EXISTS seo_job_run (
  id           BIGINT        NOT NULL AUTO_INCREMENT PRIMARY KEY,
  job_key      VARCHAR(60)   NOT NULL,                 -- stable key, e.g. weekly_tasks
  job_name     VARCHAR(120)  NOT NULL,
  started_at   DATETIME(3)   NOT NULL,                 -- UTC
  finished_at  DATETIME(3)   NULL,
  status       VARCHAR(12)   NOT NULL,                 -- running / ok / partial / failed / skipped
  skip_reason  VARCHAR(160)  NULL,                     -- skipped: "running elsewhere", "monthly budget reached (Claude)"
  error        TEXT          NULL,                     -- failed: the thrown error; partial: first logged error
  error_count  INT           NOT NULL DEFAULT 0,       -- errors the job logged while it still finished
  duration_ms  INT           NULL,
  host         VARCHAR(80)   NULL,                     -- which server / pm2 instance ran it
  INDEX idx_job_run_key (job_key, started_at),
  INDEX idx_job_run_status (status, started_at)
);

-- 2. Paid API spend per month (IST month), for the caps: Claude Rs 15,000, DataForSEO Rs 10,000 by default.
CREATE TABLE IF NOT EXISTS seo_spend_month (
  month       CHAR(7)        NOT NULL,                 -- 2026-12
  source      VARCHAR(12)    NOT NULL,                 -- claude / dataforseo
  usd         DECIMAL(12,4)  NOT NULL DEFAULT 0,
  inr         DECIMAL(12,2)  NOT NULL DEFAULT 0,
  calls       INT            NOT NULL DEFAULT 0,
  warned_80   TINYINT(1)     NOT NULL DEFAULT 0,       -- Slack warning sent at 80 %
  warned_100  TINYINT(1)     NOT NULL DEFAULT 0,       -- Slack warning sent at the cap
  updated_at  DATETIME(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (month, source)
);

-- 3. Slack alerts already sent: at most one per job per IST day per kind (failed / missed).
CREATE TABLE IF NOT EXISTS seo_job_alert (
  id          BIGINT        NOT NULL AUTO_INCREMENT PRIMARY KEY,
  job_key     VARCHAR(60)   NOT NULL,
  alert_day   DATE          NOT NULL,                  -- IST day
  kind        VARCHAR(12)   NOT NULL,                  -- failed / missed
  sent_at     DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_job_alert (job_key, alert_day, kind)
);
