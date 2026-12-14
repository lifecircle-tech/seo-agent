// Run: npx tsx --test madhavi/services/triage.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isClosingMessage,
  decideRoute,
  isAfterHours,
  shouldAck,
  ackText,
  slaDueAt,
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
