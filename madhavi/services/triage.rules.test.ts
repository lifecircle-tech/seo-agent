// Run: npx tsx --test madhavi/services/triage.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isClosingMessage,
  isTemplateButtonTap,
  answerFacts, caseSlackLine, dueLine, shouldOpenCaregiverTicket, decideRoute,
  isAfterHours,
  shouldAck,
  ackCooldownApplies,
  safeHandoffReply,
  shouldDecline,
  ackText,
  slaDueAt,
  sendIsOn,
  handoffPurpose,
  staffReplied,
  buildReminders,
  pickForReminder,
  CHAT_SUPPORT_OWNER,
  ticketKind,
  shouldRaiseTicket,
  ticketSlackLine,
  buildCapabilities,
  lookupAudience,
  activeNotice,
  activeNotices,
  withNotice,
  waitingSince,
  shouldNudge,
  nudgeText,
  waitedFor,
  leadOwnerApplies,
  advisorOwnerName,
  leadNoteText,
  NUDGE_SLA_MINUTES,
  type LeadOwner,
  type ChatState,
  type OverdueItem,
  type Classification,
  type TopicConfig,
  type TriageTopic,
} from "./triage.rules";

test("closing messages are recognised", () => {
  for (const t of [
    "ok", "Ok.", "OK 👍", "Thank you", "thanks!!", "Thank you so much 🙏", "noted", "Noted sir",
    "👍", "🙏🙏", "👍🏽", "theek hai", "Ok thanks", "dhanyavad", "ధన్యవాదాలు", "ठीक है", "okay thank you madam",
    // "mem" / "medam" are common spellings of ma'am (caregiver app chat, 12 Oct 2026: "thanks 🙏 mem")
    "thanks 🙏 mem", "ok mem", "thank you medam", "Noted madem",
  ]) assert.equal(isClosingMessage(t), true, t);
  assert.equal(isClosingMessage("", "reaction"), true);
});

test("real questions are not closing", () => {
  for (const t of [
    "thanks, when will salary come?", "ok but caregiver not came today", "ok?", "thank you. one more thing",
    "patient fell", "😢", "😡", "Ok I want to cancel the service", "", "   ",
    // a filler alone, or with a question, is not closing
    "mem", "mem payment kab aayega", "ok mem when is my duty?",
  ]) assert.equal(isClosingMessage(t), false, t);
  assert.equal(isClosingMessage("ok", "image"), false);
  assert.equal(isClosingMessage(null, "audio"), false);
});

const cfg = (topic: string, over: Partial<TopicConfig> = {}): TopicConfig => ({
  topic, mode: "auto", sla_minutes: 240, allowed_in_group: false, locked_human: false, ...over,
});
const cls = (topic: TriageTopic, over: Partial<Classification> = {}): Classification => ({
  topic, severity: "low", route: "AUTO_ANSWER", confidence: 0.95, language: "en", ...over,
});

test("routine client question in 1:1 is auto-answered", () => {
  const d = decideRoute({ channel: "wa_business", senderType: "client", classification: cls("caregiver_today"), topicConfig: cfg("caregiver_today") });
  assert.equal(d.route, "AUTO_ANSWER");
});

test("human-only topics always go to a person, even if config says auto and model says answer", () => {
  for (const topic of ["complaint", "service_cancel", "money_dispute"] as TriageTopic[]) {
    const d = decideRoute({ channel: "app_chat", senderType: "client", classification: cls(topic), topicConfig: cfg(topic) });
    assert.equal(d.route, "HUMAN", topic);
    assert.equal(d.ack, true);
    assert.equal(d.urgent, false);
  }
});

test("health & safety and critical severity are urgent", () => {
  let d = decideRoute({ channel: "wa_group", senderType: "client", classification: cls("health_safety"), topicConfig: cfg("health_safety") });
  assert.deepEqual([d.route, d.urgent], ["HUMAN", true]);
  d = decideRoute({ channel: "wa_business", senderType: "caregiver", classification: cls("salary_payment", { severity: "critical" }), topicConfig: cfg("salary_payment") });
  assert.deepEqual([d.route, d.urgent], ["HUMAN", true]);
});

test("locked_human in config beats mode=auto", () => {
  const d = decideRoute({ channel: "wa_business", senderType: "client", classification: cls("invoice_balance"), topicConfig: cfg("invoice_balance", { locked_human: true }) });
  assert.equal(d.route, "HUMAN");
});

test("money and medical never answered in a group", () => {
  for (const topic of ["invoice_balance", "payment_status", "receipt_request", "plan_details"] as TriageTopic[]) {
    const d = decideRoute({ channel: "wa_group", senderType: "client", classification: cls(topic), topicConfig: cfg(topic, { allowed_in_group: true }) });
    assert.equal(d.route, "HUMAN", topic);
  }
  const ok = decideRoute({ channel: "wa_group", senderType: "client", classification: cls("caregiver_today"), topicConfig: cfg("caregiver_today", { allowed_in_group: true }) });
  assert.equal(ok.route, "AUTO_ANSWER");
});

test("identity rules", () => {
  const base = { channel: "wa_business" as const, classification: cls("invoice_balance"), topicConfig: cfg("invoice_balance") };
  assert.equal(decideRoute({ ...base, senderType: "ambiguous" }).route, "HUMAN");
  assert.equal(decideRoute({ ...base, senderType: "staff" }).route, "HUMAN");
  assert.equal(decideRoute({ ...base, senderType: "caregiver" }).route, "HUMAN");
  assert.equal(decideRoute({ ...base, senderType: "unknown" }).route, "HUMAN");
  const cg = decideRoute({ channel: "wa_business", senderType: "client", classification: cls("salary_payment"), topicConfig: cfg("salary_payment") });
  assert.equal(cg.route, "HUMAN");
});

test("new enquiry from unknown number is answered", () => {
  const d = decideRoute({ channel: "wa_business", senderType: "unknown", classification: cls("new_enquiry"), topicConfig: cfg("new_enquiry") });
  assert.equal(d.route, "AUTO_ANSWER");
});

test("low confidence, high severity, model asks for human, topic off", () => {
  const t = "booking_status";
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls(t, { confidence: 0.5 }), topicConfig: cfg(t) }).route, "HUMAN");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls(t, { severity: "high" }), topicConfig: cfg(t) }).route, "HUMAN");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls(t, { route: "HUMAN" }), topicConfig: cfg(t) }).route, "HUMAN");
  const off = decideRoute({ channel: "app_chat", senderType: "client", classification: cls(t), topicConfig: cfg(t, { mode: "off" }) });
  assert.deepEqual([off.route, off.ack, off.silent], ["HUMAN", false, true]);
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls(t), topicConfig: null }).route, "HUMAN");
});

test("model CLOSE only accepted when low severity and confident", () => {
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls("other", { route: "CLOSE" }), topicConfig: cfg("other", { mode: "human" }) }).route, "CLOSE");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls("other", { route: "CLOSE", severity: "medium" }), topicConfig: cfg("other", { mode: "human" }) }).route, "HUMAN");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls("complaint", { route: "CLOSE" }), topicConfig: cfg("complaint") }).route, "HUMAN");
});

// IST = UTC+5:30. 2026-12-10 is a Thursday, 2026-12-13 a Sunday.
const utc = (s: string) => new Date(s + "Z");

test("office hours (IST, Mon–Sat 9–21)", () => {
  assert.equal(isAfterHours(utc("2026-12-10T05:00:00")), false); // 10:30 IST Thu
  assert.equal(isAfterHours(utc("2026-12-10T16:00:00")), true); // 21:30 IST Thu
  assert.equal(isAfterHours(utc("2026-12-10T02:00:00")), true); // 07:30 IST Thu
  assert.equal(isAfterHours(utc("2026-12-13T05:00:00")), true); // Sunday
});

test("ack cooldown 4h", () => {
  const now = utc("2026-12-10T10:00:00");
  assert.equal(shouldAck(null, now), true);
  assert.equal(shouldAck(utc("2026-12-10T07:00:00"), now), false);
  assert.equal(shouldAck(utc("2026-12-10T06:00:00"), now), true);
});

test("ack cooldown is per named topic; every 'other' hand-off is acknowledged", () => {
  assert.equal(ackCooldownApplies("service_cancel"), true);
  assert.equal(ackCooldownApplies("invoice_query"), true);
  assert.equal(ackCooldownApplies("other"), false);
  assert.equal(ackCooldownApplies(null), false);
  assert.equal(ackCooldownApplies(""), false);
});

test("Madhavi's own hand-off words: sent when they carry no facts, else the fixed line", () => {
  const ok = "Hi Shilpa, I've passed your request to book another caretaker to our team, and they'll call you soon.";
  assert.equal(safeHandoffReply(ok), ok);
  assert.equal(safeHandoffReply("  Hi Shilpa,\n our team will reply after 9 am.  "), "Hi Shilpa, our team will reply after 9 am.");
  assert.equal(safeHandoffReply("Hi, your refund of ₹2,000 is on its way."), null);
  assert.equal(safeHandoffReply("Hi, your caregiver will come on 5 Dec."), null);
  assert.equal(safeHandoffReply("Call us on 98765 43210."), null);
  assert.equal(safeHandoffReply("Please see https://lifecircle.in for details."), null);
  assert.equal(safeHandoffReply("Hi, you'll hear back in २ घंटे."), null, "any script's digits");
  assert.equal(safeHandoffReply(""), null);
  assert.equal(safeHandoffReply(undefined), null);
  assert.equal(safeHandoffReply("x".repeat(351)), null);
});

test("polite refusal only when restricted, sure, 1:1 and not an emergency", () => {
  const human = { route: "HUMAN" as const, reason: "x", ack: true, urgent: false, silent: false };
  const base = { channel: "app_chat" as const, senderType: "client" as const, restricted: true, confidence: 0.8, decision: human };
  assert.equal(shouldDecline(base), true);
  assert.equal(shouldDecline({ ...base, restricted: false }), false);
  assert.equal(shouldDecline({ ...base, confidence: 0.6 }), false, "unsure: a person looks");
  assert.equal(shouldDecline({ ...base, decision: { ...human, urgent: true } }), false);
  assert.equal(shouldDecline({ ...base, decision: { ...human, silent: true } }), false);
  assert.equal(shouldDecline({ ...base, decision: { ...human, route: "CLOSE" } }), false);
  assert.equal(shouldDecline({ ...base, channel: "wa_group" }), false);
  assert.equal(shouldDecline({ ...base, senderType: "staff" }), false);
  assert.equal(shouldDecline({ ...base, channel: "wa_business" }), true);
});

test("ack text by language and hours", () => {
  assert.match(ackText("en", utc("2026-12-10T05:00:00")), /shortly/);
  assert.match(ackText("en", utc("2026-12-10T17:00:00")), /after 9 am/);
  assert.match(ackText("te", utc("2026-12-10T05:00:00")), /ధన్యవాదాలు/);
  assert.match(ackText("Hinglish", utc("2026-12-10T05:00:00")), /dhanyavaad/);
  assert.match(ackText("ta", utc("2026-12-10T05:00:00")), /Thanks/);
  // urgent: acknowledge + escalate, same text day or night, no emergency-number advice
  const urgent = ackText("en", utc("2026-12-10T17:00:00"), true, true);
  assert.match(urgent, /Care Manager/);
  assert.doesNotMatch(urgent, /108|medical|after 9/);
  for (const l of ["en", "hi", "hinglish", "te"]) {
    assert.doesNotMatch(ackText(l, utc("2026-12-10T05:00:00"), true, true), /108/);
    assert.doesNotMatch(ackText(l, utc("2026-12-10T05:00:00"), true, false), /108/);
  }
});

test("urgent ack promises the Care Manager only when the DM really went", () => {
  const night = utc("2026-12-10T17:00:00");
  // DM sent → "informed your Care Manager"
  assert.match(ackText("en", night, true, true), /informed your Care Manager/);
  // not sent (no CM, no Slack account, failure, dry run) or the caller did not say → "our care team"
  for (const reached of [false, undefined]) {
    const t = ackText("en", night, true, reached);
    assert.match(t, /alerted our care team right away/);
    assert.doesNotMatch(t, /Care Manager/);
  }
  for (const l of ["hi", "hinglish", "te"]) {
    assert.notEqual(ackText(l, night, true, true), ackText(l, night, true, false));
    assert.doesNotMatch(ackText(l, night, true, false), /केयर मैनेजर|Care Manager|కేర్ మేనేజర్/);
  }
});

test("SLA starts at next office opening", () => {
  // Thu 10:30 IST + 240 min → Thu 14:30 IST
  assert.equal(slaDueAt(utc("2026-12-10T05:00:00"), 240).toISOString(), "2026-12-10T09:00:00.000Z");
  // Thu 22:00 IST → Fri 09:00 IST + 60 min = Fri 10:00 IST = 04:30Z
  assert.equal(slaDueAt(utc("2026-12-10T16:30:00"), 60).toISOString(), "2026-12-11T04:30:00.000Z");
  // Fri 07:00 IST → Fri 09:00 IST + 60 = 10:00 IST
  assert.equal(slaDueAt(utc("2026-12-11T01:30:00"), 60).toISOString(), "2026-12-11T04:30:00.000Z");
  // Sat 22:00 IST → Mon 09:00 IST + 60 = Mon 04:30Z (2026-12-14)
  assert.equal(slaDueAt(utc("2026-12-12T16:30:00"), 60).toISOString(), "2026-12-14T04:30:00.000Z");
  // urgent ignores office hours
  assert.equal(slaDueAt(utc("2026-12-12T16:30:00"), 30, true).toISOString(), "2026-12-12T17:00:00.000Z");
});

test("only an explicit TRIAGE_SEND=on sends; unset, off or a typo is a dry run", () => {
  for (const v of ["on", "ON", " true ", "1", "live"]) assert.equal(sendIsOn(v), true, v);
  for (const v of [undefined, "", "off", "false", "0", "dry", "onn", "yes"]) assert.equal(sendIsOn(v), false, String(v));
});

test("hand-off channel: emergencies urgent, new enquiries to leads, the rest to triage", () => {
  assert.equal(handoffPurpose("health_safety", true), "triage_urgent");
  assert.equal(handoffPurpose("new_enquiry", true), "triage_urgent");
  assert.equal(handoffPurpose("new_enquiry", false), "leads");
  assert.equal(handoffPurpose("complaint", false), "triage");
  assert.equal(handoffPurpose(null, false), "triage");
});

const chat = (open: boolean, messages: ChatState["messages"]): ChatState => ({ open, messages });

test("app chat: only a staff message after the handed-off one counts as a reply", () => {
  const item = { channel: "app_chat", source_msg_id: "500", message_text: "where is my payment" };
  assert.equal(staffReplied(item, chat(true, [
    { id: 500, direction: "in", sender: "Asha", text: "where is my payment" },
    { id: 501, direction: "out", sender: "Madhavi", text: "We have received your message" },
  ])), false, "Madhavi's acknowledgement is not a reply");
  assert.equal(staffReplied(item, chat(true, [
    { id: 499, direction: "out", sender: "Priya", text: "earlier reply" },
    { id: 500, direction: "in", sender: "Asha", text: "where is my payment" },
  ])), false, "a staff message before it does not count");
  assert.equal(staffReplied(item, chat(true, [
    { id: 500, direction: "in", sender: "Asha", text: "where is my payment" },
    { id: 502, direction: "out", sender: "Priya", text: "Paid on 7 Nov" },
  ])), true);
  assert.equal(staffReplied(item, chat(false, [])), true, "a closed thread is dealt with");
});

test("WhatsApp: found by text; Madhavi (ack) and Automated sends are not a staff reply", () => {
  const item = { channel: "wa_business", source_msg_id: "wamid.X", message_text: "caregiver is rude" };
  const base: ChatState["messages"] = [
    { id: 10, direction: "out", sender: "Ravi", text: "older staff message" },
    { id: 11, direction: "in", sender: null, text: "caregiver is rude" },
    { id: 12, direction: "out", sender: "Madhavi (ack)", text: "Our team will get back to you" },
    { id: 13, direction: "out", sender: "Automated", text: "[template payment_reminder]" },
  ];
  assert.equal(staffReplied(item, chat(true, base)), false);
  assert.equal(staffReplied(item, chat(true, [...base, { id: 14, direction: "out", sender: "Ravi", text: "Sorry, calling you" }])), true);
  assert.equal(staffReplied(item, chat(false, base)), true, "resolved conversation");
  // handed-off message scrolled out of the window: any staff reply in the window counts
  assert.equal(staffReplied(item, chat(true, [{ id: 40, direction: "out", sender: "Ravi", text: "done" }])), true);
  assert.equal(staffReplied(item, chat(true, [{ id: 40, direction: "out", sender: null, text: "campaign" }])), false);
});

test("hourly reminder: one message per channel, office hours except emergencies, dry-run note", () => {
  const due = new Date("2026-12-15T04:00:00Z"); // 09:30 IST Tue
  const items: OverdueItem[] = [
    { channel: "wa_business", conversation_ref: "31", topic: "complaint", sender_type: "client", owner_name: "Moola Shankar", route_reason: "human-only topic: complaint", message_text: "caregiver is rude", sla_due_at: due },
    { channel: "app_chat", conversation_ref: "91", topic: "payment_breakup", sender_type: "caregiver", owner_name: CHAT_SUPPORT_OWNER, route_reason: "records not reachable", message_text: "why less", sla_due_at: due },
    { channel: "wa_business", conversation_ref: "70", topic: "new_enquiry", sender_type: "unknown", owner_name: null, route_reason: "model asked for a person", message_text: "price?", sla_due_at: due },
    { channel: "wa_business", conversation_ref: "12", topic: "health_safety", sender_type: "client", owner_name: null, route_reason: "emergency: health/safety or critical severity", message_text: "fell down", sla_due_at: due },
  ];
  const day = buildReminders(items, new Date("2026-12-15T07:00:00Z"), true); // 12:30 IST
  assert.deepEqual([...day.keys()].sort(), ["leads", "triage", "triage_urgent"]);
  const triage = day.get("triage")!;
  assert.match(triage, /2 hand-offs past the deadline/);
  assert.match(triage, /CM: Moola Shankar/);
  assert.match(triage, /Owner: Chat Support/);
  assert.match(triage, /3 h overdue/);
  assert.match(triage, /dry run/);
  const night = buildReminders(items, new Date("2026-12-15T17:00:00Z"), false); // 22:30 IST
  assert.deepEqual([...night.keys()], ["triage_urgent"]);
  assert.doesNotMatch(night.get("triage_urgent")!, /dry run/);
});

test("reminder lists one hand-off per chat: an older emergency beats a newer routine message", () => {
  const routine = { id: 42, route_reason: "topic cm_contact set to human" };
  const emergency = { id: 28, route_reason: "emergency: health/safety or critical severity" };
  const older = { id: 20, route_reason: "model asked for a person" };
  assert.equal(pickForReminder([routine, emergency, older])?.id, 28);
  assert.equal(pickForReminder([routine, older])?.id, 42, "no emergency: newest");
  assert.equal(pickForReminder([]), undefined);
});

// ─── support ticket on a client hand-off (2026-12-15) ───
test("ticketKind: money → payment; a clear cancel / hold / replacement request → that ticket; else other", () => {
  assert.equal(ticketKind({ topic: "money_dispute", confidence: 0.3, service_request: "none" }), "payment");
  assert.equal(ticketKind({ topic: "service_cancel", confidence: 0.9, service_request: "cancel" }), "cancel");
  assert.equal(ticketKind({ topic: "service_cancel", confidence: 0.9, service_request: "hold" }), "hold");
  assert.equal(ticketKind({ topic: "complaint", confidence: 0.85, service_request: "replacement" }), "replacement");
  assert.equal(ticketKind({ topic: "complaint", confidence: 0.95, service_request: "cancel" }), "cancel", "an explicit cancel inside a complaint");
  // not sure enough, a threat, or no field (older classification) → other, never a booking change
  assert.equal(ticketKind({ topic: "service_cancel", confidence: 0.79, service_request: "cancel" }), "other");
  assert.equal(ticketKind({ topic: "complaint", confidence: 0.9, service_request: "none" }), "other");
  assert.equal(ticketKind({ topic: "service_cancel", confidence: 0.9 }), "other");
  // no ticket for routine, caregiver, emergency or catch-all topics
  for (const topic of ["cm_contact", "salary_payment", "health_safety", "other", "app_support", "new_enquiry"] as const)
    assert.equal(ticketKind({ topic, confidence: 1, service_request: "cancel" }), null, topic);
});

test("shouldRaiseTicket: known client or patient, 1:1, a hand-off that reaches a person", () => {
  const handoff = { route: "HUMAN" as const, reason: "human-only topic: service_cancel", ack: true, urgent: false, silent: false };
  const base = { channel: "wa_business" as const, senderType: "client" as const, clientUserId: 27802, decision: handoff };
  assert.equal(shouldRaiseTicket(base), true);
  assert.equal(shouldRaiseTicket({ ...base, channel: "app_chat" }), true);
  assert.equal(shouldRaiseTicket({ ...base, senderType: "patient" }), true);
  assert.equal(shouldRaiseTicket({ ...base, channel: "wa_group" }), false, "CM is in the group");
  assert.equal(shouldRaiseTicket({ ...base, channel: "madhavi_cg" }), false);
  for (const senderType of ["caregiver", "staff", "unknown", "ambiguous"] as const)
    assert.equal(shouldRaiseTicket({ ...base, senderType }), false, senderType);
  assert.equal(shouldRaiseTicket({ ...base, clientUserId: null }), false, "no client id");
  assert.equal(shouldRaiseTicket({ ...base, decision: { ...handoff, urgent: true } }), false, "emergency");
  assert.equal(shouldRaiseTicket({ ...base, decision: { ...handoff, silent: true } }), false, "topic off");
  assert.equal(shouldRaiseTicket({ ...base, decision: { ...handoff, route: "AUTO_ANSWER" } }), false);
});

test("ticketSlackLine: raised, already open, failed, dry run, with the CM note", () => {
  assert.equal(ticketSlackLine({ kind: "cancel", dryRun: true }), "*Ticket:* would raise a cancel booking ticket (dry run)");
  assert.equal(ticketSlackLine({ kind: "payment", dryRun: false, switchedOff: true }),
    "*Ticket:* would raise a payment ticket (tickets not switched on yet)");
  assert.equal(
    ticketSlackLine({ kind: "cancel", dryRun: false, result: { id: 9001, status: "created", type_name: "cancel booking", booking_id: 19385, note: null } }),
    "*Ticket:* #9001 raised (cancel booking on booking 19385), sent to the CM app");
  assert.equal(
    ticketSlackLine({ kind: "payment", dryRun: false, result: { id: 8800, status: "existing", type_name: "payment", booking_id: null, note: null } }),
    "*Ticket:* #8800 (payment) is already open, no new ticket");
  assert.match(
    ticketSlackLine({ kind: "cancel", dryRun: false, result: { id: 1, status: "created", type_name: "other", booking_id: null, note: "2 bookings could be meant" } }),
    /raised \(other\), sent to the CM app\n_2 bookings could be meant_$/);
  assert.equal(ticketSlackLine({ kind: "other", dryRun: false, result: null, error: "403 refused" }),
    "*Ticket:* could not be raised (403 refused): please raise it by hand");
});

test("buildCapabilities: answers only for auto, unlocked, not human-only; off topics left out", () => {
  const caps = buildCapabilities([
    { topic: "invoice_balance", audience: "client", mode: "auto", locked_human: false },
    { topic: "payment_breakup", audience: "caregiver", mode: "human", locked_human: false },
    { topic: "complaint", audience: "any", mode: "human", locked_human: true },
    { topic: "money_dispute", audience: "any", mode: "auto", locked_human: false }, // human-only by code
    { topic: "cm_contact", audience: "client", mode: "auto", locked_human: 1 },
    { topic: "training_status", audience: "caregiver", mode: "off", locked_human: false },
  ], true);
  assert.equal(caps.live, true);
  assert.equal(caps.name, "Madhavi");
  assert.deepEqual(caps.topics.map((t) => [t.topic, t.answers]), [
    ["invoice_balance", true], ["payment_breakup", false], ["complaint", false], ["money_dispute", false], ["cm_contact", false],
  ]);
  assert.equal(buildCapabilities([], false).live, false);
});

// ─── fixes from reading the prod chats of 15–16 Dec 2026 ─────────────────────

test("template button taps are left to their own flow (PCA 'Continue chat')", () => {
  assert.equal(isTemplateButtonTap("button"), true);
  assert.equal(isTemplateButtonTap("interactive"), true);
  assert.equal(isTemplateButtonTap("text"), false);
  assert.equal(isTemplateButtonTap(null), false);
  assert.equal(isTemplateButtonTap("image"), false);
});

test("'no problem' replies close quietly; a question never does", () => {
  for (const m of ["Okay no problem", "No problem", "ok no problem 🙏", "It's ok", "thats fine sir", "Koi baat nahi"]) {
    assert.equal(isClosingMessage(m), true, m);
  }
  assert.equal(isClosingMessage("no problem, but when will the refund come?"), false);
});

test("hand-off replies where Madhavi promises to act herself fall back to the fixed line", () => {
  for (const r of [
    "Hi Sushil, sorry for the back and forth, I'm picking this up personally now. I'll check your caregiver profile status and get back to you here shortly.",
    "Hi Satish, thank you! I'm checking the best possible quote for long-term care, and our team will get back to you shortly.",
    "Hi Kumkum, sure, we will reply in English from now on. Please tell us how our team can help you today.",
    "Hi Sushil, sorry for the wait. I'm checking your caregiver profile status with our team right now and will update you here as soon as I have it.",
  ]) assert.equal(safeHandoffReply(r), null, r);
  for (const r of [
    "Hi Kumkum, thanks for asking about your payment status. Our team is checking it and will update you shortly.",
    "Hi Sushil, I understand you'd like to know when you have taken leave. Our team will check your leave records and share them with you here shortly.",
    "Hi Silpi, samajh sakte hain aap apne payment ka intezaar kar rahi hain. Hamari team ise check karke jaldi aapko update degi.",
  ]) assert.equal(safeHandoffReply(r), r.replace(/\s+/g, " "), r);
});

test("Telugu typed in English letters gets the English fixed line, not Telugu script", () => {
  const day = new Date("2026-12-16T06:00:00Z"); // 11:30 IST, office open
  assert.equal(ackText("te-Latn", day), "Thanks for your message. Our team will get back to you shortly.");
  assert.notEqual(ackText("te", day), ackText("en", day));
  assert.equal(ackText("hi-Latn", day), ackText("hinglish", day));
});

// ─── bigger fixes from the 16 Dec chat review ───────────────────────────────

test("team notice: used while live, quoted as written; expired or empty → none", () => {
  const now = new Date("2026-12-16T06:00:00Z");
  const notice = "November payments will be credited by 18 Dec.";
  assert.equal(activeNotice({ notice, notice_until: null }, now), notice);
  assert.equal(activeNotice({ notice: `  ${notice}\n`, notice_until: new Date("2026-12-18T18:30:00Z") }, now), notice);
  assert.equal(activeNotice({ notice, notice_until: new Date("2026-12-16T05:59:00Z") }, now), null);
  assert.equal(activeNotice({ notice: "   ", notice_until: null }, now), null);
  assert.equal(activeNotice(null, now), null);
  const map = new Map<string, TopicConfig>([
    ["salary_payment", cfg("salary_payment", { notice })],
    ["leave_request", cfg("leave_request")],
  ]);
  assert.deepEqual(activeNotices(map, now), [{ topic: "salary_payment", text: notice }]);
  assert.equal(withNotice("Thanks.", notice), `Thanks.\n\n${notice}`);
  assert.equal(withNotice("Thanks.", null), "Thanks.");
});

test("caregiver asks who their Care Manager is → answered from the caregiver's own records", () => {
  assert.equal(lookupAudience("cm_contact", "caregiver"), "caregiver");
  assert.equal(lookupAudience("cm_contact", "client"), "client");
  assert.equal(lookupAudience("profile_status", "caregiver"), "caregiver");
  assert.equal(lookupAudience("invoice_balance", "caregiver"), "client");
  let d = decideRoute({ channel: "app_chat", senderType: "caregiver", classification: cls("cm_contact"), topicConfig: cfg("cm_contact") });
  assert.equal(d.route, "AUTO_ANSWER");
  // other client topics still refuse a caregiver, and an unknown number still gets a person
  d = decideRoute({ channel: "app_chat", senderType: "caregiver", classification: cls("invoice_balance"), topicConfig: cfg("invoice_balance") });
  assert.equal(d.route, "HUMAN");
  d = decideRoute({ channel: "wa_business", senderType: "unknown", classification: cls("cm_contact"), topicConfig: cfg("cm_contact") });
  assert.equal(d.route, "HUMAN");
});

test("profile status is a caregiver topic", () => {
  let d = decideRoute({ channel: "app_chat", senderType: "caregiver", classification: cls("profile_status"), topicConfig: cfg("profile_status") });
  assert.equal(d.route, "AUTO_ANSWER");
  d = decideRoute({ channel: "wa_business", senderType: "client", classification: cls("profile_status"), topicConfig: cfg("profile_status") });
  assert.deepEqual([d.route, d.reason], ["HUMAN", "caregiver topic but sender is client"]);
});

const msg = (id: number, direction: "in" | "out", sender: string | null, text = "x") => ({ id, direction, sender, text });

test("waitingSince: messages in since Madhavi last wrote, and whether staff replied after her", () => {
  const chat: ChatState = {
    open: true,
    messages: [
      msg(1, "in", null), msg(2, "out", "Priya"), msg(3, "in", null), msg(4, "out", "Madhavi (ack)"),
      msg(5, "in", null), msg(6, "out", "Automated"), msg(7, "in", null), msg(8, "in", null),
    ],
  };
  assert.deepEqual(waitingSince(chat), { incoming: 3, staffReplied: false });
  chat.messages.push(msg(9, "out", "Priya"));
  assert.deepEqual(waitingSince(chat), { incoming: 3, staffReplied: true });
  // Madhavi's message scrolled out of the window: every message in it counts
  assert.deepEqual(waitingSince({ open: true, messages: [msg(1, "in", null), msg(2, "in", null)] }), { incoming: 2, staffReplied: false });
});

test("shouldNudge: an hour or 3 messages since Madhavi, never within 15 min, never once staff replied", () => {
  const now = new Date("2026-12-16T08:00:00Z");
  const ago = (m: number) => new Date(now.getTime() - m * 60_000);
  const base = { now, incoming: 1, staffReplied: false, open: true };
  assert.equal(shouldNudge({ ...base, lastMadhaviAt: ago(61) }), true);
  assert.equal(shouldNudge({ ...base, lastMadhaviAt: ago(40) }), false);
  assert.equal(shouldNudge({ ...base, lastMadhaviAt: ago(20), incoming: 3 }), true);
  assert.equal(shouldNudge({ ...base, lastMadhaviAt: ago(10), incoming: 5 }), false);
  assert.equal(shouldNudge({ ...base, lastMadhaviAt: ago(120), staffReplied: true }), false);
  assert.equal(shouldNudge({ ...base, lastMadhaviAt: ago(120), open: false }), false);
  assert.equal(shouldNudge({ ...base, lastMadhaviAt: null }), false);
  assert.equal(NUDGE_SLA_MINUTES, 30);
});

test("nudge text: fixed per language, office-hours aware, no promise but 'marked urgent'", () => {
  const day = new Date("2026-12-16T06:00:00Z"); // 11:30 IST
  const night = new Date("2026-12-16T17:00:00Z"); // 22:30 IST
  assert.match(nudgeText("en", day), /marked them urgent\. Someone will reply here as soon as possible\.$/);
  assert.match(nudgeText("en", night), /after 9 am\.$/);
  assert.equal(nudgeText("te-Latn", day), nudgeText("en", day));
  assert.notEqual(nudgeText("te", day), nudgeText("en", day));
  assert.match(nudgeText("hinglish", day), /urgent mark/);
  assert.equal(waitedFor(new Date("2026-12-16T06:35:00Z"), new Date("2026-12-16T08:00:00Z")), "1h 25m");
  assert.equal(waitedFor(new Date("2026-12-16T07:20:00Z"), new Date("2026-12-16T08:00:00Z")), "40m");
});

test("PCA lead: the advisor owns a WhatsApp hand-off from a lead with no CM", () => {
  const owner: LeadOwner = { det_id: 512, name: "Sree", booking_id: 21621, has_thread: true };
  const base = { channel: "wa_business" as const, hasCm: false, leadOwner: owner };
  for (const senderType of ["unknown", "client", "patient", "ambiguous"] as const)
    assert.equal(leadOwnerApplies({ ...base, senderType }), true, senderType);
  assert.equal(leadOwnerApplies({ ...base, senderType: "caregiver" }), false);
  assert.equal(leadOwnerApplies({ ...base, senderType: "staff" }), false);
  assert.equal(leadOwnerApplies({ ...base, senderType: "client", hasCm: true }), false);
  assert.equal(leadOwnerApplies({ ...base, senderType: "unknown", channel: "app_chat" }), false);
  assert.equal(leadOwnerApplies({ ...base, senderType: "unknown", leadOwner: null }), false);
  assert.equal(advisorOwnerName(owner), "Sree (advisor)");
  assert.equal(advisorOwnerName({ ...owner, name: null }), "employee 512 (advisor)");
  const note = leadNoteText({
    conversationRef: "5226", topic: "new_enquiry", severity: "medium", message: "What is the price for 24 hours?",
    summary: "Asks the 24 h price", madhaviSaid: "Hi Satish, our team will share the details.", owner, answered: false,
  });
  assert.match(note, /^:speech_balloon: \*Madhavi: the lead wrote on WhatsApp\* · conversation #5226/);
  assert.match(note, /\*Topic:\* new enquiry \(medium\)/);
  assert.match(note, /\*Madhavi replied:\* Hi Satish/);
  assert.match(note, /_Sree: please reply in the WhatsApp inbox\._$/);
});

test("answers from records: the new caregiver topics, and a client's refund already raised", () => {
  for (const topic of ["my_attendance", "reward_status", "bank_account", "tds_status", "increment_review"] as const) {
    assert.equal(lookupAudience(topic, "caregiver"), "caregiver");
    assert.equal(decideRoute({ channel: "wa_business", senderType: "caregiver", classification: cls(topic), topicConfig: cfg(topic) }).route, "AUTO_ANSWER", topic);
    assert.equal(decideRoute({ channel: "wa_business", senderType: "client", classification: cls(topic), topicConfig: cfg(topic) }).route, "HUMAN", topic);
    // before the settings SQL is run, a person takes it
    assert.equal(decideRoute({ channel: "wa_business", senderType: "caregiver", classification: cls(topic), topicConfig: undefined }).route, "HUMAN", topic);
  }
  assert.equal(lookupAudience("refund_status", "client"), "client");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls("refund_status"), topicConfig: cfg("refund_status") }).route, "AUTO_ANSWER");
  assert.equal(decideRoute({ channel: "wa_group", senderType: "client", classification: cls("refund_status"), topicConfig: cfg("refund_status") }).route, "HUMAN");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls("money_dispute"), topicConfig: cfg("money_dispute") }).route, "HUMAN");
});

test("answer facts: the reason for the team is never given to the model that writes the reply", () => {
  assert.deepEqual(answerFacts([1], null, null), [1]);
  assert.deepEqual(answerFacts([1], "note", null), { records: [1], team_notice: "note" });
  const f = answerFacts([1], null, "November 2026 payment was refused");
  assert.deepEqual(f, { records: [1], our_team_will_also_look: true });
});

const ticket = (over = {}) => ({ ticket_id: 5, type_name: "monthly payment", owner_queue: "accounts", due_at: "2027-01-02T11:00:00+05:30", ...over });

test("she names who replies and by when, in the person's language; never without a real date or in an emergency", () => {
  assert.equal(dueLine("en", ticket()), "Our Accounts team will reply by Sat 2 Jan.");
  assert.equal(dueLine("en", ticket({ owner_queue: "cm" })), "Your Care Manager will reply by Sat 2 Jan.");
  assert.equal(dueLine("hinglish", ticket({ owner_queue: "caregiver_team" })), "Hamari team 2 Jan tak jawab denge.");
  assert.match(dueLine("te", ticket())!, /2 Jan/);
  assert.equal(dueLine("ta", ticket()), dueLine("en", ticket()));
  assert.equal(dueLine("en", null), null);
  assert.equal(dueLine("en", ticket({ due_at: null })), null);
  assert.equal(dueLine("en", ticket(), true), null);
});

test("caregiver ticket: 1:1 hand-offs only, and not when the caregiver agent has the message", () => {
  const human = decideRoute({ channel: "wa_business", senderType: "caregiver", classification: cls("leave_request", { route: "HUMAN" }), topicConfig: cfg("leave_request") });
  const x = { channel: "wa_business" as const, senderType: "caregiver" as const, hpUniqueId: 501, decision: human, quiet: false };
  assert.equal(shouldOpenCaregiverTicket(x), true);
  assert.equal(shouldOpenCaregiverTicket({ ...x, quiet: true }), false);
  assert.equal(shouldOpenCaregiverTicket({ ...x, quiet: true, decision: { ...human, urgent: true } }), true);
  assert.equal(shouldOpenCaregiverTicket({ ...x, hpUniqueId: null }), false);
  assert.equal(shouldOpenCaregiverTicket({ ...x, channel: "wa_group" }), false);
  assert.equal(shouldOpenCaregiverTicket({ ...x, decision: { ...human, route: "AUTO_ANSWER" } }), false);
});

test("the team's line about a caregiver's ticket", () => {
  assert.match(caseSlackLine({ result: { ticket: ticket(), existing: false } })!, /#5 \(monthly payment\) raised\. Our Accounts team will reply by Sat 2 Jan/);
  assert.match(caseSlackLine({ result: { ticket: ticket(), existing: true } })!, /already open/);
  assert.match(caseSlackLine({ result: null })!, /by hand/);
  assert.equal(caseSlackLine({ result: { skipped: "leave dates not given yet" } }), null);
});

test("priority: what she says and what staff see", async () => {
  const { dueLine: due, priorityOf } = await import("./triage.rules");
  const t = { ticket_id: 5, type_name: "replacement needed", owner_queue: "rrr", due_at: "2027-01-04T11:00:00+05:30" };
  assert.equal(due("en", { ...t, urgent: 0 }), "Our Replacement team will reply by Mon 4 Jan.");
  assert.equal(due("en", { ...t, urgent: 2 }), "I have marked this as high priority. Our Replacement team will reply by Mon 4 Jan.");
  assert.equal(due("en", { ...t, urgent: 1 }, true), null);
  for (const l of ["hi", "hinglish", "te"]) assert.notEqual(due(l, { ...t, urgent: 2 }), due(l, { ...t, urgent: 0 }));
  assert.deepEqual([priorityOf({ urgent: true, severity: "high" }), priorityOf({ urgent: false, severity: "high" }), priorityOf({ urgent: false, waiting: true }), priorityOf({ urgent: false, severity: "low" })], ["urgent", "high", "high", "normal"]);
});
