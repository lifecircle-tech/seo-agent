// Run: npx tsx --test madhavi/services/booking.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bookingAgentOn, canBook, pendingUserText, transcriptMessages, appendTurns, safeBookingReply, cardMessageText,
  fixedLine, toolResultText, draftFromInput, requestDraftFromInput, draftButton, TRANSCRIPT_KEEP, MAX_TOOL_ROUNDS,
  pickCard, pickMessageText, isPickCard, PICK_MAX, servicePickCard, datePickCard, rateLabel, careTypeLabel, istDay, SERVICE_PICK_MAX, careTypeStep,
  waitingRequests, waitingDetail, waitingLine, pickedSenior,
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
  for (const k of ["handoff", "not_ready", "card", "pick_senior", "pick_address", "pick_service", "pick_start_date", "pick_end_date"] as const) {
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

test("pickCard: the client's seniors as tap cards, with an add button", () => {
  const facts = {
    seniors: [
      { id: 7, name: "mrs Leela  Dattareyan", age: 78, gender: "Female", relation: "Mother" },
      { id: 9, name: "Ravi", age: null, gender: null, relation: null },
      { id: 0, name: "No id" },
      { id: 7, name: "Duplicate" },
      { id: 11, name: "  " },
    ],
    addresses: [{ id: 3, label: "Home · Banjara Hills, Hyderabad", pincode: "500034" }],
  };
  const s = pickCard("senior", facts);
  assert.deepEqual(s.card, {
    type: "pick", v: 1, what: "senior", add: true,
    options: [{ id: 7, title: "mrs Leela Dattareyan", subtitle: "78 yrs · Female · Mother" }, { id: 9, title: "Ravi", subtitle: "" }],
  });
  assert.equal(s.text, "1. mrs Leela Dattareyan (78 yrs · Female · Mother)\n2. Ravi");
  assert.ok(isPickCard(s.card));
  assert.ok(!isPickCard({ type: "booking_draft" }) && !isPickCard(null));

  const a = pickCard("address", facts);
  assert.deepEqual(a.card.options, [{ id: 3, title: "Home · Banjara Hills, Hyderabad", subtitle: "500034" }]);
  assert.equal(a.card.what, "address");
});

test("pickCard: nothing saved → only the add button; long lists are capped", () => {
  const none = pickCard("senior", { seniors: [] });
  assert.deepEqual(none.card.options, []);
  assert.equal(none.card.add, true);
  assert.equal(none.text, "No seniors are saved yet.");
  assert.equal(pickCard("address", null).text, "No addresses are saved yet.");
  const many = pickCard("senior", { seniors: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `S${i + 1}` })) });
  assert.equal((many.card.options as unknown[]).length, PICK_MAX);
});

test("waitingRequests: main-service requests still waiting, one per senior", () => {
  const w = waitingRequests({
    open_requests: [
      { booking_id: 21897, patient_id: 18496, start_date: "2027-01-02", main_service: true },
      { booking_id: 21800, patient_id: 18496, start_date: "2027-02-01", main_service: true },
      { booking_id: 21895, patient_id: 14739, start_date: null, main_service: true },
      { booking_id: 21890, patient_id: 3466, start_date: "2027-01-05", main_service: false },
      { booking_id: 0, patient_id: 5, main_service: true },
    ],
  });
  assert.deepEqual([...w.entries()], [
    [18496, { bookingId: 21897, startDate: "2027-01-02" }],
    [14739, { bookingId: 21895, startDate: null }],
  ]);
  assert.equal(waitingRequests(null).size, 0);
  assert.equal(waitingRequests({ open_requests: "x" }).size, 0);
});

test("pickCard: a senior with a waiting request says so on the card and in the list", () => {
  const facts = {
    seniors: [{ id: 18496, name: "Rachit", age: 76, gender: "Male", relation: "Grandfather" }, { id: 3466, name: "Leela", age: 84 }],
    open_requests: [{ booking_id: 21897, patient_id: 18496, start_date: "2027-01-02", main_service: true }],
  };
  const s = pickCard("senior", facts);
  assert.deepEqual(s.card.options, [
    { id: 18496, title: "Rachit", subtitle: "76 yrs · Male · Grandfather", detail: "Booking request #21897 is waiting for confirmation" },
    { id: 3466, title: "Leela", subtitle: "84 yrs" },
  ]);
  assert.equal(s.text, "1. Rachit (76 yrs · Male · Grandfather) · Booking request #21897 is waiting for confirmation\n2. Leela (84 yrs)");
  assert.equal(waitingDetail({ bookingId: 5, startDate: null }), "Booking request #5 is waiting for confirmation");
  // Addresses never carry it.
  assert.deepEqual(pickCard("address", { ...facts, addresses: [{ id: 18496, label: "Home" }] }).card.options, [{ id: 18496, title: "Home", subtitle: "" }]);
});

test("waitingLine: names the request and its start, says our team has it, offers someone else", () => {
  assert.equal(
    waitingLine("Rachit", { bookingId: 21897, startDate: "2027-01-02" }, "Sindhu"),
    "Hi Sindhu, Rachit already has a booking request (#21897, from 2 Jan 2027) waiting for our team to confirm, so I cannot make a second one. "
      + "Our team has it and will call you about it. To book care for someone else, tap them below or add a new senior.",
  );
  assert.match(waitingLine("Leela", { bookingId: 21895, startDate: null }, null), /^Leela already has a booking request \(#21895\) waiting/);
});

test("pickedSenior: the senior tapped (or typed) on Madhavi's latest senior card", () => {
  const card = `Hi Sindhu, who is the care for?\n\n1. Rachit\n[cards shown to pick a senior: ${JSON.stringify([{ id: 18496, name: "Rachit" }, { id: 14739, name: "mrs Leela Dattareyan" }, { id: 3466, name: "Leela" }])}]`;
  const turns = [{ role: "user" as const, text: "I want to book a nurse" }, { role: "assistant" as const, text: card }];
  assert.deepEqual(pickedSenior(turns, "For Rachit"), { id: 18496, name: "Rachit" });
  assert.deepEqual(pickedSenior(turns, "for mrs leela dattareyan."), { id: 14739, name: "mrs Leela Dattareyan" });
  assert.deepEqual(pickedSenior(turns, "Leela"), { id: 3466, name: "Leela" });
  assert.equal(pickedSenior(turns, "For my mother"), null);
  assert.equal(pickedSenior(turns, ""), null);
  // Only Madhavi's latest turn counts: after the address card, a senior's name is not a pick.
  const later = [...turns, { role: "user" as const, text: "For Leela" }, { role: "assistant" as const, text: `Where?\n[cards shown to pick a address: ${JSON.stringify([{ id: 1, name: "Home" }])}]` }];
  assert.equal(pickedSenior(later, "For Rachit"), null);
  assert.equal(pickedSenior([], "For Rachit"), null);
  assert.equal(pickedSenior([{ role: "assistant", text: "[cards shown to pick a senior: not json]" }], "For Rachit"), null);
});

test("pickMessageText: Madhavi's words, the list, how to choose", () => {
  assert.equal(
    pickMessageText("Who is the care for?", "1. Leela", "senior"),
    "Who is the care for?\n\n1. Leela\n\nTap the senior below, or “Add a senior” for someone new.",
  );
  assert.match(pickMessageText("Where?", "", "address"), /^Where\?\n\nTap the address below/);
});

test("the booking tools offer show_picker (all six kinds, strict: every field required) and the prompt says to use it", async () => {
  const t = BOOKING_TOOLS.find((x) => x.name === "show_picker") as any;
  assert.ok(t);
  assert.deepEqual(t.input_schema.properties.what.enum, ["senior", "address", "care_type", "service", "start_date", "end_date"]);
  assert.deepEqual([...t.input_schema.required].sort(), Object.keys(t.input_schema.properties).sort());
  // One kind at a time: "both" is the care_type card's question, not a service list.
  assert.deepEqual(t.input_schema.properties.category.anyOf[0].enum, ["nursing", "caregiving", "equipment", "consultation", "therapy", "diagnostics"]);
  const { BOOKING_SYSTEM } = await import("./booking.agent");
  assert.match(BOOKING_SYSTEM, /show_picker/);
  assert.match(BOOKING_SYSTEM, /Nursing and Caregiving are always a separate question/);
  assert.doesNotMatch(BOOKING_SYSTEM, /or both when they have not said/);
  assert.doesNotMatch(BOOKING_SYSTEM, /must be added in the app first/);
  // list_services still reads both kinds at once.
  const ls = BOOKING_TOOLS.find((x) => x.name === "list_services") as any;
  assert.ok(ls.input_schema.properties.category.enum.includes("both"));
});

const BOTH_KINDS = [
  { service_city_id: 7, name: "Nursing", category_id: 1, care_type: "Live-In", caregiver_gender: "Female", rate: 3000, unit: "PERDAY" },
  { service_city_id: 11, name: "Nursing", category_id: 1, care_type: "Live-Out-Night", caregiver_gender: "Female", rate: 2700, unit: "PERDAY" },
  { service_city_id: 1, name: "Caregiving", category_id: 2, care_type: "Live-In", caregiver_gender: "Female", rate: 1200, unit: "PERDAY" },
  { service_city_id: 104, name: "Caregiving (Premium)", category_id: 2, care_type: "Live-In", caregiver_gender: "Male", rate: 1800, unit: "PERDAY" },
  { service_city_id: 0, name: "No id", category_id: 2, rate: 1, unit: "PERDAY" },
];

test("careTypeStep: both kinds sold → the Nursing / Caregiving card, each with what it is and its lowest rate", () => {
  const r = careTypeStep(BOTH_KINDS);
  assert.equal(r.step, "pick");
  if (r.step !== "pick") return;
  assert.deepEqual(r.kinds, ["nursing", "caregiving"]);
  assert.deepEqual(r.card, {
    type: "pick", v: 1, what: "care_type", add: false,
    options: [
      { id: 1, title: "Nursing", subtitle: "From ₹2,700 per day", detail: "Injections, dressings and catheter care by trained nurses." },
      { id: 2, title: "Caregiving", subtitle: "From ₹1,200 per day", detail: "Live-in or 10-hour help with bathing, meals and walking." },
    ],
  });
  assert.equal(r.text, "1. Nursing — from ₹2,700 per day\n2. Caregiving — from ₹1,200 per day");
  assert.equal(isPickCard(r.card), true);
});

test("careTypeStep: one kind sold → straight to its services; none → nothing; mixed units → no 'from' price", () => {
  assert.deepEqual(careTypeStep(BOTH_KINDS.filter((s) => s.category_id === 2)), { step: "one", kind: "caregiving" });
  assert.deepEqual(careTypeStep(BOTH_KINDS.filter((s) => s.category_id === 1)), { step: "one", kind: "nursing" });
  assert.deepEqual(careTypeStep([]), { step: "none" });
  assert.deepEqual(careTypeStep(null), { step: "none" });
  // Equipment etc. (category 3+) never count as a kind of booking.
  assert.deepEqual(careTypeStep([{ service_city_id: 50, name: "Wheelchair", category_id: 3, rate: 500, unit: "PERMONTH" }]), { step: "none" });
  const mixed = careTypeStep([...BOTH_KINDS, { service_city_id: 9, name: "Nursing", category_id: 1, care_type: "Live-In", rate: 400, unit: "PERHOUR" }]);
  assert.equal(mixed.step, "pick");
  if (mixed.step !== "pick") return;
  const nursing = (mixed.card.options as any[])[0];
  assert.equal(nursing.subtitle, "", "₹400 per hour is not 'from' a per-day rate");
  assert.match(mixed.text, /^1\. Nursing\n2\. Caregiving — from ₹1,200 per day$/);
});

test("care_type: its fixed line and how-to line", () => {
  assert.equal(fixedLine("pick_care_type", "Sindhu"), "Hi Sindhu, which type of care is needed: nursing or caregiving?");
  assert.equal(pickMessageText("Which type of care?", "1. Nursing\n2. Caregiving", "care_type"),
    "Which type of care?\n\n1. Nursing\n2. Caregiving\n\nTap Nursing or Caregiving below.");
});

const RATE_CARD = [
  { service_city_id: 7, name: "Nursing", care_type: "Live-In", caregiver_gender: "Female", rate: 3000, unit: "PERDAY" },
  { service_city_id: 11, name: "Nursing", care_type: "Live-Out-Night", caregiver_gender: "Female", rate: 2700, unit: "PERDAY" },
  { service_city_id: 12, name: "Nursing", care_type: "Live-Out-Night", caregiver_gender: "Male", rate: 2700, unit: "PERDAY" },
  { service_city_id: 104, name: "Caregiving (Premium)", care_type: "Live-In", caregiver_gender: "Female", rate: 125000, unit: "PERMONTH" },
  { service_city_id: 0, name: "No id" },
];

test("rateLabel / careTypeLabel", () => {
  assert.equal(rateLabel(1200, "PERDAY"), "₹1,200 per day");
  assert.equal(rateLabel(125000, "PERMONTH"), "₹1,25,000 per month");
  assert.equal(rateLabel(0, "PERDAY"), "");
  assert.equal(rateLabel(null, null), "");
  assert.equal(careTypeLabel("Live-Out-Night"), "Night shift");
  assert.equal(careTypeLabel("Live-In"), "Live-in (24 hours)");
  assert.equal(careTypeLabel("Hourly"), "Hourly");
});

test("servicePickCard: the rate card as tap cards, grouped by service, with the rate", () => {
  const all = servicePickCard(RATE_CARD, { shift: null, gender: null, request: false });
  assert.equal(all.card.what, "service");
  assert.equal(all.card.add, false);
  assert.deepEqual((all.card.options as any[])[0], { id: 7, group: "Nursing", title: "Live-in (24 hours) · Female", subtitle: "₹3,000 per day" });
  assert.equal((all.card.options as any[]).length, 4, "no id → left out");
  assert.match(all.text, /^1\. Nursing · Live-in \(24 hours\) · Female — ₹3,000 per day/);

  const night = servicePickCard(RATE_CARD, { shift: "night", gender: null, request: false });
  assert.deepEqual((night.card.options as any[]).map((o) => o.id), [11, 12]);
  const nightMale = servicePickCard(RATE_CARD, { shift: "night", gender: "male", request: false });
  assert.deepEqual((nightMale.card.options as any[]).map((o) => o.id), [12]);
  const none = servicePickCard(RATE_CARD, { shift: "day", gender: null, request: false });
  assert.equal((none.card.options as any[]).length, 4, "a filter that leaves nothing shows the whole list");

  const many = servicePickCard(Array.from({ length: 40 }, (_, i) => ({ service_city_id: i + 1, name: "Caregiving", care_type: "Live-In", rate: 1 })), { shift: null, gender: null, request: false });
  assert.equal((many.card.options as any[]).length, SERVICE_PICK_MAX);
  assert.equal(servicePickCard(null, { shift: null, gender: null, request: false }).text, "No services are on the rate card here.");
});

test("servicePickCard: a service request shows no price", () => {
  const r = servicePickCard([{ service_city_id: 103, name: "Wheelchair", care_type: null, caregiver_gender: null, rate: 500, unit: "PERDAY", description: "Foldable" }], { shift: null, gender: null, request: true });
  assert.deepEqual((r.card.options as any[])[0], { id: 103, group: "", title: "Wheelchair", subtitle: "Foldable" });
  assert.doesNotMatch(r.text, /₹/);
});

test("datePickCard: the days the server's check accepts", () => {
  const now = new Date("2026-12-28T20:00:00Z"); // 01:30 IST on 29 Dec
  assert.equal(istDay(now), "2026-12-29");
  const start = datePickCard("start_date", { forRequest: false, now });
  assert.ok(!("error" in start));
  if (!("error" in start)) {
    assert.deepEqual(start.card, { type: "pick", v: 1, what: "start_date", min: "2026-12-30", max: "2027-01-28", options: [], add: false });
    assert.equal(start.text, "Any day from 30 Dec 2026 to 28 Jan 2027.");
  }
  const req = datePickCard("start_date", { forRequest: true, now });
  assert.ok(!("error" in req) && req.card.min === "2026-12-29" && req.card.max === "2027-04-28");

  const end = datePickCard("end_date", { forRequest: false, startDate: "2027-01-04", now });
  assert.ok(!("error" in end) && end.card.min === "2027-01-04" && end.card.max === "2027-03-30" && end.card.open === true);
  assert.ok("error" in datePickCard("end_date", { forRequest: false, startDate: null, now }));
  assert.ok("error" in datePickCard("end_date", { forRequest: false, startDate: "2027-02-30", now }));
  assert.ok("error" in datePickCard("end_date", { forRequest: false, startDate: "2027-06-01", now }));
});

test("pickMessageText: each kind says how to choose", () => {
  for (const w of ["senior", "address", "service", "start_date", "end_date"] as const) {
    assert.match(pickMessageText("Q?", "", w), /^Q\?\n\nTap /);
  }
});
