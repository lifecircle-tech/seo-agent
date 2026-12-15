// Run: npx tsx --test madhavi/services/triage.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isClosingMessage,
  decideRoute,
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
  const urgent = ackText("en", utc("2026-12-10T17:00:00"), true);
  assert.match(urgent, /Care Manager/);
  assert.doesNotMatch(urgent, /108|medical|after 9/);
  for (const l of ["en", "hi", "hinglish", "te"]) assert.doesNotMatch(ackText(l, utc("2026-12-10T05:00:00"), true), /108/);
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
