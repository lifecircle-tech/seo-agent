// Run: npx tsx --test seo-agent/gbp/gbp.rules.test.ts   (no database, no network)
import test from "node:test";
import assert from "node:assert/strict";
import * as R from "./gbp.rules.js";

const facts = (over: Partial<R.AskFacts> = {}): R.AskFacts => ({
  hasProfile: true, phone: "919876543210", email: null, optedOut: false,
  asksLast90Days: 0, openAction: false, score5: null, wouldRecommend: null, ...over,
});

test("askDecision: gating kept — 4-5 or unrated asked; low, open action, recent ask skipped", () => {
  assert.deepEqual(R.askDecision(facts()), { send: true }, "unrated client is asked");
  assert.deepEqual(R.askDecision(facts({ score5: 5 })), { send: true });
  assert.deepEqual(R.askDecision(facts({ score5: 3 })), { send: false, reason: "low_rating" });
  assert.deepEqual(R.askDecision(facts({ score5: null, wouldRecommend: 0 })), { send: false, reason: "low_rating" });
  assert.deepEqual(R.askDecision(facts({ score5: null, wouldRecommend: 1 })), { send: true });
  assert.deepEqual(R.askDecision(facts({ score5: 5, openAction: true })), { send: false, reason: "open_action" });
  assert.deepEqual(R.askDecision(facts({ asksLast90Days: 2 })), { send: false, reason: "recent_ask" });
  assert.deepEqual(R.askDecision(facts({ hasProfile: false })), { send: false, reason: "no_profile" });
  assert.deepEqual(R.askDecision(facts({ phone: null })), { send: false, reason: "no_contact" });
  assert.deepEqual(R.askDecision(facts({ optedOut: true })), { send: false, reason: "opted_out" });
  assert.deepEqual(R.askDecision(facts({ optedOut: true, email: "a@b.in" })), { send: true }, "opted out of WhatsApp: mail only");
});

test("reminderDue: 3 days after sending, only if not opened and not reminded", () => {
  const sent = { status: "sent", sent_on: "2026-12-20 11:00:00", clicked_on: null, reminder_on: null };
  assert.equal(R.reminderDue(sent, "2026-12-23 10:59:00"), false);
  assert.equal(R.reminderDue(sent, "2026-12-23 11:00:00"), true);
  assert.equal(R.reminderDue({ ...sent, clicked_on: "2026-12-21 09:00:00" }, "2026-12-24 11:00:00"), false);
  assert.equal(R.reminderDue({ ...sent, reminder_on: "2026-12-23 11:00:00" }, "2026-12-26 11:00:00"), false);
  assert.equal(R.reminderDue({ ...sent, status: "skipped" }, "2026-12-26 11:00:00"), false);
});

test("quiet hours, review URL, names and numbers", () => {
  assert.equal(R.inSendHours("2026-12-29 09:59:00"), false);
  assert.equal(R.inSendHours("2026-12-29 10:00:00"), true);
  assert.equal(R.inSendHours("2026-12-29 19:00:00"), false);
  assert.equal(R.reviewUrl({ place_id: "ChIJ x" }), "https://search.google.com/local/writereview?placeid=ChIJ%20x");
  assert.equal(R.reviewUrl({ review_url: "https://g.page/r/abc/review", place_id: "p" }), "https://g.page/r/abc/review");
  assert.equal(R.reviewUrl({ review_url: "http://bit.ly/x", place_id: null }), null);
  assert.equal(R.firstName("  ravi KUMAR "), "Ravi");
  assert.equal(R.firstName(""), "there");
  assert.equal(R.waNumber("+91 98765 43210"), "919876543210");
  assert.equal(R.waNumber("09876543210"), "919876543210");
  assert.equal(R.waNumber("+9100123"), null, "masked QA numbers are not sent to");
  assert.equal(R.validEmail("x@y.in"), "x@y.in");
  assert.equal(R.validEmail("nope"), null);
});

test("stuffed names and the proposed clean name", () => {
  const cities = ["Bengaluru", "Bangalore", "Chennai", "Chandigarh", "Vijayawada"];
  const stuffed = [
    "Life Circle Health Services | Home Care Bangalore | Home Nursing Care in Bangalore",
    "Life Circle Health Services | Home Health Care Services in Chennai | Home Nurses | Caregivers",
    "Home Nursing, Trained Attendants, Home Care Services in Chandigarh by Life Circle",
    "Life Circle Health services |vijayawada",
  ];
  for (const t of stuffed) assert.equal(R.isStuffedName(t, cities), true, t);
  assert.equal(R.isStuffedName("Life Circle Elderly Home Care Services", cities), false);
  assert.equal(R.isStuffedName("Life Circle Senior Services", cities), false);
  assert.equal(R.cleanName(stuffed[0], cities), "Life Circle Health Services");
  assert.equal(R.cleanName(stuffed[2], cities), "Life Circle Health Services");
  assert.equal(R.cleanName(stuffed[3], cities), "Life Circle Health Services");
  assert.equal(R.cleanName("Life Circle Elderly Home Care Services | Health Care", cities), "Life Circle Elderly Home Care Services");
});

test("healthFlags", () => {
  const base = { title: "Life Circle Senior Services", phone: "+91 40 1234 5678", website: "https://lifecircle.in/" };
  assert.deepEqual(R.healthFlags(base, { siteCallNumber: "914012345678", cityWords: [] }), []);
  const codes = R.healthFlags(
    { ...base, phone: "+91 99999 99999", website: null, has_google_updated: true, has_voice_of_merchant: false },
    { siteCallNumber: "914012345678", cityWords: [] },
  ).map((f) => f.code);
  assert.deepEqual(codes, ["google_updates", "not_verified", "phone_differs", "no_website"]);
});

test("weekTopics rotates and takes an awareness day in the next 14 days", () => {
  const a = R.weekTopics("2027-01-04", 0);
  const b = R.weekTopics("2027-01-11", 0);
  assert.equal(a.length, 2);
  assert.notEqual(a[0].key, b[0].key, "rotates week to week");
  const sep = R.weekTopics("2027-09-13", 0);
  assert.equal(sep[1].key, "awareness_day");
  assert.match(sep[1].brief, /Alzheimer/);
});

test("claimsLint and replyPrivacyLint", () => {
  assert.deepEqual(R.claimsLint("Simple tips to help a parent move safely at home."), []);
  assert.ok(R.claimsLint("Give 500 mg twice a day").length);
  assert.ok(R.claimsLint("We cure dementia").length);
  assert.ok(R.claimsLint("Good salary for caregivers").length);
  assert.deepEqual(R.replyPrivacyLint("Thank you for the feedback. We'd like to speak with you; please call our office."), []);
  assert.deepEqual(R.replyPrivacyLint("Glad your father's dementia care is going well"), ["Names a health condition", "Confirms the reviewer is a client"]);
  assert.ok(R.replyPrivacyLint("Call 98765 43210").includes("Contains a phone number"));
});

test("splitDaily keeps calls separate and sums mobile + desktop", () => {
  const d = (day: number, value: string) => ({ date: { year: 2026, month: 12, day }, value });
  const rows = R.splitDaily({
    multiDailyMetricTimeSeries: [
      { dailyMetricTimeSeries: [
        { dailyMetric: "CALL_CLICKS", timeSeries: { datedValues: [d(27, "4"), d(28, "2")] } },
        { dailyMetric: "BUSINESS_IMPRESSIONS_MOBILE_MAPS", timeSeries: { datedValues: [d(27, "10")] } },
      ] },
      { dailyMetricTimeSeries: [
        { dailyMetric: "BUSINESS_IMPRESSIONS_DESKTOP_MAPS", timeSeries: { datedValues: [d(27, "5")] } },
        { dailyMetric: "WEBSITE_CLICKS", timeSeries: { datedValues: [d(28, "3"), { date: {}, value: "9" }] } },
      ] },
    ],
  });
  assert.deepEqual(rows, [
    { day: "2026-12-27", impressions_search: 0, impressions_maps: 15, calls: 4, website_clicks: 0, directions: 0, conversations: 0 },
    { day: "2026-12-28", impressions_search: 0, impressions_maps: 0, calls: 2, website_clicks: 3, directions: 0, conversations: 0 },
  ]);
});

test("time helpers", () => {
  assert.equal(R.googleTimeToIst("2026-12-28T20:00:00Z"), "2026-12-29 01:30:00");
  assert.equal(R.googleTimeToIst("bad"), null);
  assert.equal(R.addDays("2026-12-31", 1), "2027-01-01");
});
