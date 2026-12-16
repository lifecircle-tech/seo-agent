-- Support triage, 16 Dec 2026 chat review fixes. Run on the Madhavi database (the one with
-- life_digital_triage_topic_config). Hand-run, once, QA first.
-- Safe to ship the code first: without the two columns Madhavi reads the table as before (errno
-- 1054) and simply has no notices; without the rows below profile_status goes to a person (no config)
-- and caregivers asking for their Care Manager are not offered the chip.

-- 1. check: notice_columns 0 = not added yet (run step 2), 2 = already there (skip step 2)
SELECT COUNT(*) AS notice_columns
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE()
   AND TABLE_NAME = 'life_digital_triage_topic_config'
   AND COLUMN_NAME IN ('notice', 'notice_until');

SELECT topic, audience, mode, sla_minutes FROM life_digital_triage_topic_config
 WHERE topic IN ('profile_status', 'cm_contact');

-- 2. ops' one-line notice per topic, quoted by Madhavi as written (nullable: every row stays NULL)
ALTER TABLE life_digital_triage_topic_config
  ADD COLUMN notice VARCHAR(500) NULL
    COMMENT 'One line Madhavi quotes as written, e.g. when this month''s payments go out'
    AFTER note,
  ADD COLUMN notice_until DATETIME NULL
    COMMENT 'IST. Madhavi stops using the notice at this time; NULL = until cleared'
    AFTER notice;

-- 3. new caregiver topic: "what is my profile status?" answered from hp-backend records
INSERT IGNORE INTO life_digital_triage_topic_config
    (topic, audience, mode, sla_minutes, allowed_in_group, locked_human, note)
VALUES
    ('profile_status', 'caregiver', 'auto', 240, FALSE, FALSE,
     'Joining stage, documents, bank account. Rejected / ended profiles go to a person');

-- 4. caregivers may ask "who is my Care Manager?" too (CM of their current duty)
UPDATE life_digital_triage_topic_config SET audience = 'any' WHERE topic = 'cm_contact';

-- 5. check again: profile_status caregiver/auto, cm_contact any
SELECT topic, audience, mode, sla_minutes, notice, notice_until FROM life_digital_triage_topic_config
 WHERE topic IN ('profile_status', 'cm_contact');

-- ── Using a notice (ops, any time; applies within a minute, no restart) ──
-- Set (notice_until is IST; Madhavi stops quoting it then):
--   UPDATE life_digital_triage_topic_config
--      SET notice = 'November payments will be credited by 18 Dec.', notice_until = '2026-12-19 00:00:00'
--    WHERE topic = 'salary_payment';
-- Clear:
--   UPDATE life_digital_triage_topic_config SET notice = NULL, notice_until = NULL WHERE topic = 'salary_payment';
--
-- Undo steps 2-4 (only if needed):
--   ALTER TABLE life_digital_triage_topic_config DROP COLUMN notice_until, DROP COLUMN notice;
--   DELETE FROM life_digital_triage_topic_config WHERE topic = 'profile_status';
--   UPDATE life_digital_triage_topic_config SET audience = 'client' WHERE topic = 'cm_contact';
