-- Support triage: remember the support ticket a client hand-off raised (2026-12-16).
-- Run on the Madhavi database (the one with life_digital_triage_item). Hand-run, once.
-- Safe to ship the code first: Madhavi ignores the missing column (errno 1054) until this runs.

-- 1. check: 0 = not added yet, 1 = already there (then stop)
SELECT COUNT(*) AS already_there
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE()
   AND TABLE_NAME = 'life_digital_triage_item'
   AND COLUMN_NAME = 'support_ticket_id';

-- 2. add (nullable, no default: existing rows stay NULL, no table rewrite of data values)
ALTER TABLE life_digital_triage_item
  ADD COLUMN support_ticket_id BIGINT UNSIGNED NULL
    COMMENT 'lifecirclefamily n_support_requests.id this hand-off raised or matched'
    AFTER shared_group_count;
