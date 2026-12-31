-- Support triage: answers from records (30 Dec 2026). Run on the Madhavi database (the one with
-- life_digital_triage_topic_config). Hand-run, once, QA first. Safe to run again.
-- Safe to ship the code first: without these rows the new questions go to a person, as before.

-- 1. check: which of the new topics already exist (expected: none)
SELECT topic, audience, mode FROM life_digital_triage_topic_config
 WHERE topic IN ('my_attendance', 'reward_status', 'bank_account', 'tds_status', 'increment_review', 'refund_status', 'profile_status');

-- 2. add them ('human' instead of 'auto' switches one back to the team)
INSERT IGNORE INTO life_digital_triage_topic_config
    (topic, audience, mode, sla_minutes, allowed_in_group, locked_human, note) VALUES
('my_attendance',    'caregiver', 'auto', 240, FALSE, FALSE, 'Present, absent, not marked: this month and last'),
('reward_status',    'caregiver', 'auto', 240, FALSE, FALSE, 'Milestone, referral and mentor rewards'),
('bank_account',     'caregiver', 'auto', 240, FALSE, FALSE, 'Bank name and last 4 digits only. Changes go to staff'),
('tds_status',       'caregiver', 'auto', 480, FALSE, FALSE, 'TDS taken per year; filing from the Accounts list'),
('increment_review', 'caregiver', 'auto', 480, FALSE, FALSE, 'Yearly review month only, never an amount. Always goes to staff too'),
('refund_status',    'client',    'auto', 240, FALSE, FALSE, 'A refund already raised. Asking for one stays with staff'),
-- from 20261216-triage-topic-notice.sql, still missing on QA on 30 Dec
('profile_status',   'caregiver', 'auto', 240, FALSE, FALSE, 'Joining stage, documents, bank account. Rejected / ended profiles go to a person');

-- 3. check again: 7 rows, all 'auto'
SELECT topic, audience, mode, sla_minutes FROM life_digital_triage_topic_config
 WHERE topic IN ('my_attendance', 'reward_status', 'bank_account', 'tds_status', 'increment_review', 'refund_status', 'profile_status');

-- Undo: DELETE FROM life_digital_triage_topic_config
--        WHERE topic IN ('my_attendance', 'reward_status', 'bank_account', 'tds_status', 'increment_review', 'refund_status');
