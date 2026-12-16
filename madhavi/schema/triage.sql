-- Support triage: Madhavi answers routine messages on every channel, hands
-- complex ones to a person. Run on the Madhavi database (MADHAVI_DATABASE_URL).
-- Hand-run only: never applied automatically.

-- One row per inbound message that went through triage.
CREATE TABLE IF NOT EXISTS life_digital_triage_item (
    id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    channel             VARCHAR(20)     NOT NULL, -- wa_business, app_chat, wa_group, madhavi_cg
    conversation_ref    VARCHAR(64)     NOT NULL, -- n_wa_conversation.id, n_chat_thread.id or Timelines chat_id
    source_msg_id       VARCHAR(128)    NOT NULL, -- wamid / n_chat_message.id / Timelines message uid
    from_phone          VARCHAR(20)     NULL,
    sender_type         VARCHAR(20)     NULL, -- client, patient, caregiver, staff, unknown, ambiguous
    sender_ref          VARCHAR(64)     NULL, -- user_id / hp_unique_id / client id
    message_text        TEXT            NULL,
    topic               VARCHAR(50)     NULL,
    severity            VARCHAR(20)     NULL, -- low, medium, high, critical
    route               VARCHAR(20)     NULL, -- AUTO_ANSWER, HUMAN, CLOSE, DECLINE
    route_reason        VARCHAR(255)    NULL, -- why the code rules chose this route
    language            VARCHAR(20)     NULL,
    confidence          DECIMAL(4,3)    NULL,
    status              VARCHAR(20)     NOT NULL DEFAULT 'open', -- open, answered, closed, handed_off, declined, failed, dry_run
    reply_text          TEXT            NULL, -- what Madhavi sent (or would have sent in dry run)
    owner_emp_id        BIGINT          NULL, -- life_emp_details.emp_id of the CM / owner
    owner_name          VARCHAR(150)    NULL,
    sla_due_at          DATETIME        NULL,
    acked_at            DATETIME        NULL,
    answered_at         DATETIME        NULL,
    resolved_at         DATETIME        NULL,
    agent_run_id        BIGINT UNSIGNED NULL, -- life_digital_agent_run.id
    shared_group_count  TINYINT UNSIGNED NULL, -- client WA groups the 1:1 answer was copied to
    support_ticket_id   BIGINT UNSIGNED NULL, -- lifecirclefamily n_support_requests.id this hand-off raised or matched
    staff_feedback      VARCHAR(10)     NULL, -- good, bad
    staff_feedback_by   VARCHAR(150)    NULL,
    error               TEXT            NULL,
    created_at          DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at          DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_ldti_source (channel, source_msg_id),
    KEY idx_ldti_conv (channel, conversation_ref, created_at),
    KEY idx_ldti_status_sla (status, sla_due_at),
    KEY idx_ldti_owner_status (owner_emp_id, status),
    KEY idx_ldti_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Per-topic switch, editable without a deploy.
-- mode: auto = Madhavi may answer; human = always hand off; off = ignore (staff only, no ack).
CREATE TABLE IF NOT EXISTS life_digital_triage_topic_config (
    topic               VARCHAR(50)     NOT NULL,
    audience            VARCHAR(20)     NOT NULL, -- client, caregiver, any
    mode                VARCHAR(10)     NOT NULL DEFAULT 'auto',
    sla_minutes         INT UNSIGNED    NOT NULL DEFAULT 240,
    allowed_in_group    BOOLEAN         NOT NULL DEFAULT FALSE,
    locked_human        BOOLEAN         NOT NULL DEFAULT FALSE, -- human-only by policy; code ignores mode
    note                VARCHAR(255)    NULL,
    notice              VARCHAR(500)    NULL, -- ops' one line Madhavi quotes as written (20261216-triage-topic-notice.sql)
    notice_until        DATETIME        NULL, -- IST; stop quoting it then. NULL = until cleared
    updated_by          VARCHAR(150)    NULL,
    updated_at          DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (topic)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO life_digital_triage_topic_config
    (topic, audience, mode, sla_minutes, allowed_in_group, locked_human, note) VALUES
-- human-only by policy (2026-12-10)
('health_safety',      'any',       'human',  30,  FALSE, TRUE,  'Emergency / patient unwell / injury: urgent alert'),
('complaint',          'any',       'human', 240,  FALSE, TRUE,  'Unhappy with service or caregiver'),
('service_cancel',     'client',    'human', 240,  FALSE, TRUE,  'Wants to stop / pause service'),
('money_dispute',      'any',       'human', 240,  FALSE, TRUE,  'Wrong invoice, paid-but-due, refund, discount, rate'),
-- client routine
('caregiver_today',    'client',    'auto',  120,  TRUE,  FALSE, 'Who is coming / arrival'),
('replacement_status', 'client',    'auto',  240,  TRUE,  FALSE, NULL),
('cg_leave',           'client',    'auto',  240,  TRUE,  FALSE, 'Caregiver leave affecting client'),
('invoice_balance',    'client',    'auto',  240,  FALSE, FALSE, '1:1 only'),
('payment_status',     'client',    'auto',  240,  FALSE, FALSE, '1:1 only'),
('receipt_request',    'client',    'auto',  240,  FALSE, FALSE, '1:1 only'),
('booking_status',     'client',    'auto',  240,  FALSE, FALSE, NULL),
('cm_contact',         'any',       'auto',  240,  TRUE,  FALSE, 'Clients: their CM. Caregivers: CM of their current duty'),
('plan_details',       'client',    'auto',  240,  FALSE, FALSE, NULL),
('new_enquiry',        'any',       'auto',   60,  FALSE, FALSE, 'Answer from FAQ + lead to sales'),
-- caregiver routine
('salary_payment',     'caregiver', 'auto',  240,  FALSE, FALSE, NULL),
('payment_breakup',    'caregiver', 'auto',  240,  FALSE, FALSE, NULL),
('advance_request',    'caregiver', 'auto',  240,  FALSE, FALSE, 'Status only; new requests go to staff'),
('leave_request',      'caregiver', 'auto',  240,  FALSE, FALSE, 'Status only; new requests go to staff'),
('duty_booking',       'caregiver', 'auto',  240,  FALSE, FALSE, NULL),
('documents_info',     'caregiver', 'human', 480,  FALSE, FALSE, 'No hp-backend lookup yet: set to auto once chatTriage.lookup answers it'),
('training_status',    'caregiver', 'human', 480,  FALSE, FALSE, 'No hp-backend lookup yet: set to auto once chatTriage.lookup answers it'),
('profile_status',     'caregiver', 'auto',  240,  FALSE, FALSE, 'Joining stage, documents, bank account. Rejected / ended profiles go to a person'),
-- everything else goes to staff
('app_support',        'any',       'human', 480,  FALSE, FALSE, NULL),
('other',              'any',       'human', 480,  FALSE, FALSE, NULL);
