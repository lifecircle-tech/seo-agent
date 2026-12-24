-- Booking assistant in the client app chat (booking.service.ts / booking.agent.ts).
-- Run on the Madhavi database (MADHAVI_DATABASE_URL), QA first, then prod. Hand-run only.
-- Safe to run again. The code works without it: no session table → Madhavi does not start a booking
-- chat and "book a service" messages go to the team as before; no topic row → the same.
--
-- 1. One row per booking chat with a client: what was said (plain text, no tool data) and the last card.
--    user_id is the client's n_user.id from the app login (hp-backend), never model output.
CREATE TABLE IF NOT EXISTS life_digital_booking_session (
    id                BIGINT UNSIGNED   NOT NULL AUTO_INCREMENT,
    channel           VARCHAR(20)       NOT NULL, -- app_chat
    conversation_ref  VARCHAR(64)       NOT NULL, -- n_chat_thread.id
    user_id           BIGINT UNSIGNED   NOT NULL, -- lifecirclefamily.n_user.id (the app login)
    status            VARCHAR(20)       NOT NULL DEFAULT 'active', -- active, handed_off, ended, expired
    turns             SMALLINT UNSIGNED NOT NULL DEFAULT 0,        -- client messages handled
    transcript        MEDIUMTEXT        NULL,     -- JSON [{role:'user'|'assistant', text}]
    card_json         TEXT              NULL,     -- the last booking card shown (server /booking/check)
    cards_shown       SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    end_reason        VARCHAR(100)      NULL,
    input_tokens      INT UNSIGNED      NOT NULL DEFAULT 0,
    output_tokens     INT UNSIGNED      NOT NULL DEFAULT 0,
    last_item_id      BIGINT UNSIGNED   NULL,     -- life_digital_triage_item.id of the last message
    created_at        DATETIME          NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at        DATETIME          NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_booking_session_chat (channel, conversation_ref, status, updated_at),
    KEY idx_booking_session_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 2. The topic. 'auto' = Madhavi helps in the app chat (when BOOKING_AGENT=on); elsewhere, or when set to
--    'human', a person takes it from #leads. Same columns as triage.sql.
INSERT IGNORE INTO life_digital_triage_topic_config
    (topic, audience, mode, sla_minutes, allowed_in_group, locked_human, note) VALUES
('new_booking', 'client', 'auto', 60, FALSE, FALSE, 'Client wants to book a new service. App chat: Madhavi drafts it, the client confirms in the app (BOOKING_AGENT=on). Else: #leads');

-- 3. The app chat action topics (actions.rules.ts): Madhavi answers from the client's records and a card under
--    her reply opens the app's own screen; the client acts there with their own login. 'human' switches a topic
--    back to the team. A card shows only for actions listed in CHAT_ACTIONS (seo-agent env); without it the
--    answer goes alone. extra_service is drafted by the booking assistant (CHAT_ACTIONS has service_request);
--    elsewhere it goes to #leads like new_booking.
INSERT IGNORE INTO life_digital_triage_topic_config
    (topic, audience, mode, sla_minutes, allowed_in_group, locked_human, note) VALUES
('extra_service',  'client', 'auto', 60,  FALSE, FALSE, 'Client wants equipment, a doctor, therapy or tests at home. App chat: Madhavi drafts the request, the client sends it in the app. Else: #leads'),
('attendance',     'client', 'auto', 240, FALSE, FALSE, 'Caregiver attendance question. App chat: answer + See attendance card'),
('care_plan',      'client', 'auto', 240, FALSE, FALSE, 'Care plan (PCP) question. App chat: answer + Open care plan card'),
('extend_booking', 'client', 'auto', 240, FALSE, FALSE, 'Client wants to extend / renew. App chat: answer + Extend card (the app asks the server what renewing would do)'),
('rate_caregiver', 'client', 'auto', 240, FALSE, FALSE, 'Client wants to rate their caregiver. App chat: answer + Rate card'),
('raise_request',  'client', 'auto', 240, FALSE, FALSE, 'Client wants to raise a request (not cancel / hold / complaint / dispute). App chat: answer + Raise a request card, prefilled with their words');
