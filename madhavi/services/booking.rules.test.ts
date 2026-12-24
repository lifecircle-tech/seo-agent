// Run: npx tsx --test madhavi/services/booking.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bookingAgentOn, canBook, pendingUserText, transcriptMessages, appendTurns, safeBookingReply, cardMessageText,
  fixedLine, toolResultText, draftFromInput, requestDraftFromInput, draftButton, TRANSCRIPT_KEEP, MAX_TOOL_ROUNDS,
} from "./booking.rules";
import { decideRoute, handoffPurpose, buildCapabilities, lookupAudience, TRIAGE_TOPICS, type Classification } from "./triage.rules";
import { BOOKING_TOOLS } from "./booking.agent";
import { systemNote } from "./booking.service";

test("bookingAgentOn: only 'on' switches it on", () => {
  assert.equal(bookingAgentOn("on"), true);
  assert.equal(bookingAgentOn(" ON "), true);
  for (const v of [undefined, "", "off", "true", "yes", "1"]) assert.equal(bookingAgentOn(v), false);
});

test("canBook: client app chat, a client from the app login, switch on", () => {
  const base = { channel: "app_chat" as const, senderType: "client" as const, clientUserId: 2452, on: true };
  assert.equal(canBook(base), true);
  assert.equal(canBook({ ...base, on: false }), false);
  assert.equal(canBook({ ...base, channel: "wa_business" }), false, "WhatsApp: the team books");
  assert.equal(canBook({ ...base, senderType: "caregiver" }), false);
  assert.equal(canBook({ ...base, clientUserId: null }), false);
  assert.equal(canBook({ ...base, clientUserId: 0 }), false);
});

test("pendingUserText: the burst since Madhavi last spoke; the latest alone when the chat could not be read", () => {
  const ctx = [
    { direction: "in", text: "hi" },
    { direction: "out", text: "Hi Sindhu, which senior is it for?" },
    { direction: "in", text: "my mother" },
    { direction: "in", text: "from monday" },
  ];
  assert.equal(pendingUserText(ctx, "from monday"), "my mother\nfrom monday");
  assert.equal(pendingUserText([], "I want a nurse"), "I want a nurse");
  assert.equal(pendingUserText([{ direction: "out", text: "x" }], "ok next week"), "ok next week");
  assert.equal(pendingUserText([{ direction: "in", text: "a" }], "b"), "a\nb", "the latest not in the context yet");
  assert.ok(pendingUserText([{ direction: "in", text: "x".repeat(5000) }], "y").length <= 3000);
});

test("transcriptMessages: starts with the client, alternates, ends with the new message", () => {
  const m = transcriptMessages([
    { role: "assistant", text: "stray reply first" },
    { role: "user", text: "need a caregiver" },
    { role: "assistant", text: "For which senior?" },
    { role: "user", text: "mother" },
    { role: "user", text: "Leela" },
    { role: "assistant", text: "" },
  ], "from 29 Dec");
  assert.deepEqual(m.map((x) => x.role), ["user", "assistant", "user"]);
  assert.equal(m[0].content, "need a caregiver");
  assert.equal(m[2].content, "mother\nLeela\nfrom 29 Dec");
  const long = Array.from({ length: 40 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: `t${i}` }));
  assert.ok(transcriptMessages(long, "new").length <= TRANSCRIPT_KEEP + 1);
});

test("appendTurns: user then assistant; a stale send keeps only the client's words", () => {
  assert.deepEqual(appendTurns([], "a", "b"), [{ role: "user", text: "a" }, { role: "assistant", text: "b" }]);
  assert.deepEqual(appendTurns([], "a", null), [{ role: "user", text: "a" }]);
  const many = Array.from({ length: 100 }, () => ({ role: "user" as const, text: "x" }));
  assert.equal(appendTurns(many, "a", "b").length, TRANSCRIPT_KEEP * 2);
});

test("safeBookingReply: never says it is booked, no links, not empty or long", () => {
  assert.equal(safeBookingReply("Hi Sindhu, which senior is the care for?"), "Hi Sindhu, which senior is the care for?");
  assert.equal(safeBookingReply("Live-in caregiver is ₹1,500 per day in Hyderabad."), "Live-in caregiver is ₹1,500 per day in Hyderabad.");
  for (const bad of [
    "", "   ", null, undefined, "x".repeat(1300),
    "Your booking is confirmed!", "I have booked a caregiver from Monday.", "I've booked it.", "The request has been submitted.",
    "A caregiver has been assigned.", "See https://lifecircle.in", "visit www.lifecircle.in",
  ]) assert.equal(safeBookingReply(bad as any), null, String(bad).slice(0, 40));
  assert.notEqual(safeBookingReply("Once you send it, our team confirms the booking."), null, "says who confirms, not that it is confirmed");
});

test("cardMessageText: Madhavi's words, the details, how to send", () => {
  const t = cardMessageText("Here are the details.", "Night nurse in Hyderabad\nFrom 29 Dec 2026");
  assert.equal(t, "Here are the details.\n\nNight nurse in Hyderabad\nFrom 29 Dec 2026\n\nTap “Review & book” to check the details and send the request.");
});

test("fixedLine: no digits, nothing a person did not promise", () => {
  for (const k of ["handoff", "not_ready", "card"] as const) {
    assert.ok(!/\d/.test(fixedLine(k, "Sindhu")));
    assert.ok(fixedLine(k, "Sindhu").startsWith("Hi Sindhu, "));
    assert.ok(!fixedLine(k, null).startsWith("Hi"));
  }
});

test("toolResultText: JSON, capped", () => {
  assert.equal(toolResultText({ a: 1 }), '{"a":1}');
  assert.equal(toolResultText(undefined), "null");
  assert.ok(toolResultText({ s: "x".repeat(20000) }, 100).endsWith("…(cut)"));
});

test("draftFromInput: positive ids only, trimmed text, de-duplicated conditions, nulls for empty", () => {
  const d = draftFromInput({
    service_city_id: 101, city_id: "5", patient_id: -3, address_id: 1.5, start_date: " 2026-12-29 ", end_date: "",
    health_condition_ids: [21, 21, 0, "11"], other_conditions: " diabetic ", care_requirements: null, coupon: "",
  });
  assert.deepEqual(d, {
    service_city_id: 101, city_id: 5, patient_id: null, address_id: null, start_date: "2026-12-29", end_date: null,
    health_condition_ids: [21, 11], other_conditions: "diabetic", care_requirements: "", coupon: null,
  });
});

test("tools: strict, closed objects, every property required; no tool takes a user id", () => {
  for (const t of BOOKING_TOOLS) {
    assert.equal(t.strict, true, t.name);
    const s = t.input_schema as any;
    assert.equal(s.additionalProperties, false, t.name);
    assert.deepEqual([...(s.required || [])].sort(), Object.keys(s.properties || {}).sort(), t.name);
    assert.ok(!Object.keys(s.properties || {}).some((k) => /user/.test(k)), `${t.name}: the user comes from the app login`);
  }
  assert.ok(MAX_TOOL_ROUNDS >= 4 && MAX_TOOL_ROUNDS <= 8);
});

test("systemNote: IST date with weekday, the client's first name", () => {
  assert.equal(systemNote(new Date("2026-12-22T06:00:00Z"), "Sindhu"), "[Today: Tue 22 Dec 2026 (2026-12-22), 11:30 IST · client: Sindhu]");
  assert.equal(systemNote(new Date("2026-12-22T20:00:00Z"), null), "[Today: Wed 23 Dec 2026 (2026-12-23), 01:30 IST · client: name not known]");
});

// ─── the new_booking topic in the triage rules ─────────────────────────────────

const cls = (topic: string, extra: Partial<Classification> = {}): Classification =>
  ({ topic, severity: "low", route: "AUTO_ANSWER", confidence: 0.95, language: "en", ...extra } as Classification);
const cfg = { topic: "new_booking", mode: "auto", sla_minutes: 60, allowed_in_group: false, locked_human: false } as any;

test("new_booking: a topic; a known client in the app is AUTO_ANSWER; anyone else goes to a person", () => {
  assert.ok((TRIAGE_TOPICS as readonly string[]).includes("new_booking"));
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls("new_booking"), topicConfig: cfg }).route, "AUTO_ANSWER");
  assert.equal(decideRoute({ channel: "wa_business", senderType: "unknown", classification: cls("new_booking"), topicConfig: cfg }).route, "HUMAN");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "caregiver", classification: cls("new_booking"), topicConfig: cfg }).route, "HUMAN");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls("new_booking"), topicConfig: null }).route, "HUMAN", "no config row yet → a person");
  assert.equal(decideRoute({ channel: "app_chat", senderType: "client", classification: cls("new_booking"), topicConfig: { ...cfg, mode: "human" } }).route, "HUMAN");
  assert.equal(lookupAudience("new_booking", "client"), "client");
});

test("new_booking hand-offs go to #leads; emergencies stay urgent", () => {
  assert.equal(handoffPurpose("new_booking", false), "leads");
  assert.equal(handoffPurpose("new_booking", true), "triage_urgent");
});

test("buildCapabilities: new_booking answers only when the booking assistant is on", () => {
  const rows = [{ topic: "new_booking", audience: "client", mode: "auto", locked_human: false }];
  assert.deepEqual(buildCapabilities(rows, true).topics, [{ topic: "new_booking", audience: "client", answers: false }]);
  assert.deepEqual(buildCapabilities(rows, true, true).topics, [{ topic: "new_booking", audience: "client", answers: true }]);
});

test("service requests: the draft from the model's input; the card's button; extra_service goes to #leads", () => {
  assert.deepEqual(requestDraftFromInput({ service_city_id: "103", city_id: 5, patient_id: null, address_id: 991, start_date: " 2026-12-23 ", end_date: "", what: " Wheelchair ", remarks: null }), {
    service_city_id: 103, city_id: 5, patient_id: null, address_id: 991, start_date: "2026-12-23", end_date: null, what: "Wheelchair", remarks: "",
  });
  assert.equal(draftButton({ type: "service_draft" }), "Review & send");
  assert.equal(draftButton({ type: "booking_draft" }), "Review & book");
  assert.match(cardMessageText("Here it is.", "Wheelchair", "Review & send"), /Tap “Review & send”/);
  assert.equal(handoffPurpose("extra_service", false), "leads");
  assert.ok((TRIAGE_TOPICS as readonly string[]).includes("extra_service"));
  assert.equal(lookupAudience("attendance", "client"), "client");
  const names = BOOKING_TOOLS.map((t) => t.name);
  assert.ok(names.includes("propose_service_request"));
  const svc = BOOKING_TOOLS.find((t) => t.name === "list_services") as any;
  assert.deepEqual(svc.input_schema.properties.category.enum, ["nursing", "caregiving", "both", "equipment", "consultation", "therapy", "diagnostics"]);
});
