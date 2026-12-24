// Run: npx tsx --test madhavi/services/actions.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { enabledActions, capabilityActions, answerCardAction, cardExtra, cardLine, needsPersonWithoutCard, CHAT_ACTIONS, ANSWER_CARDS, AGENT_TOPICS, CARD_BUTTONS } from "./actions.rules";
import { TRIAGE_TOPICS } from "./triage.rules";

test("enabledActions: a list, 'all', or nothing; BOOKING_AGENT=on still means booking", () => {
  assert.deepEqual([...enabledActions({})], []);
  assert.deepEqual([...enabledActions({ CHAT_ACTIONS: "pay, booking ,typo" })].sort(), ["booking", "pay"]);
  assert.equal(enabledActions({ CHAT_ACTIONS: "ALL" }).size, CHAT_ACTIONS.length);
  assert.deepEqual([...enabledActions({ BOOKING_AGENT: "on" })], ["booking"]);
  assert.deepEqual([...enabledActions({ BOOKING_AGENT: "true" })], [], "only 'on'");
});

test("capabilityActions: in the catalogue's order, for clients", () => {
  assert.deepEqual(capabilityActions(new Set(["pay", "booking"])), [
    { action: "booking", audience: "client" }, { action: "pay", audience: "client" },
  ]);
});

test("answerCardAction: the pay card under dues answers, in the client app chat only", () => {
  const base = { topic: "invoice_balance", channel: "app_chat" as const, senderType: "client" as const, clientUserId: 2452, on: new Set(["pay"] as const) as any };
  assert.equal(answerCardAction(base), "pay");
  assert.equal(answerCardAction({ ...base, topic: "payment_status" }), "pay");
  assert.equal(answerCardAction({ ...base, topic: "cm_contact" }), null);
  assert.equal(answerCardAction({ ...base, on: new Set() }), null, "switched off");
  assert.equal(answerCardAction({ ...base, channel: "wa_business" }), null, "WhatsApp shows no cards");
  assert.equal(answerCardAction({ ...base, senderType: "caregiver" }), null);
  assert.equal(answerCardAction({ ...base, clientUserId: null }), null);
});

test("answerCardAction: each action topic has its card", () => {
  const on = new Set(CHAT_ACTIONS);
  const base = { channel: "app_chat" as const, senderType: "client" as const, clientUserId: 2452, on };
  const pairs: [string, string][] = [
    ["receipt_request", "documents"], ["caregiver_today", "attendance"], ["attendance", "attendance"], ["care_plan", "care_plan"],
    ["extend_booking", "extend"], ["rate_caregiver", "rate"], ["raise_request", "request"], ["new_enquiry", "callback"],
  ];
  for (const [topic, action] of pairs) assert.equal(answerCardAction({ ...base, topic }), action, topic);
  assert.equal(answerCardAction({ ...base, topic: "complaint" }), null);
});

test("every card topic and agent topic is a real triage topic; every action has a button", () => {
  for (const t of [...Object.keys(ANSWER_CARDS), ...Object.keys(AGENT_TOPICS)]) assert.ok((TRIAGE_TOPICS as readonly string[]).includes(t), t);
  for (const a of CHAT_ACTIONS) assert.ok(CARD_BUTTONS[a], a);
  assert.deepEqual(AGENT_TOPICS, { new_booking: "booking", extra_service: "service_request" });
});

test("cardExtra: receipts first for a receipt question; the client's words (one line, 500 max) for a request", () => {
  assert.deepEqual(cardExtra("documents", { topic: "receipt_request", text: "" }), { kind: "receipt" });
  assert.deepEqual(cardExtra("documents", { topic: "invoice_balance", text: "" }), { kind: "invoice" });
  assert.deepEqual(cardExtra("request", { topic: "raise_request", text: "  need a\nreplacement " }), { details: "need a replacement" });
  assert.equal(cardExtra("request", { topic: "raise_request", text: "x".repeat(900) }).details!.length, 500);
  assert.deepEqual(cardExtra("pay", { topic: "invoice_balance", text: "hi" }), {});
});

test("cardLine: the reply language, the button's name, the first name when known", () => {
  assert.equal(cardLine("care_plan", "en", "Sindhu"), 'Hi Sindhu, here you go. Tap "Open care plan" below to do it in the app.');
  assert.match(cardLine("attendance", "hi", null), /^यह रहा/);
  assert.match(cardLine("rate", "hinglish", "Ravi"), /^Hi Ravi, yeh raha/);
  assert.match(cardLine("extend", "te", null), /Extend/);
  assert.match(cardLine("pay", "ta", null), /^here you go/, "other languages: English");
});

test("needsPersonWithoutCard: extend / rate / raise a request need their card; other topics answer without one", () => {
  assert.equal(needsPersonWithoutCard("extend_booking", null), true);
  assert.equal(needsPersonWithoutCard("extend_booking", "extend"), false);
  assert.equal(needsPersonWithoutCard("raise_request", null), true);
  assert.equal(needsPersonWithoutCard("attendance", null), false);
  assert.equal(needsPersonWithoutCard("invoice_balance", null), false);
});
