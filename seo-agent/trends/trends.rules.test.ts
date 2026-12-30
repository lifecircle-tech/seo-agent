import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "./trends.rules.js";

const groups: R.CityGroup[] = [
  { key: "hyderabad", label: "Hyderabad + Secunderabad", cities: ["Hyderabad", "Secunderabad"] },
  { key: "delhi-ncr", label: "Delhi NCR", cities: ["Delhi", "Gurugram", "Noida"] },
  { key: "bengaluru", label: "Bengaluru", cities: ["Bengaluru"] },
  { key: "vizag", label: "Vizag", cities: ["Vizag"] },
];

test("weekOf gives the IST Monday", () => {
  assert.equal(R.weekOf(Date.parse("2026-12-29T10:00:00Z")), "2026-12-28"); // Tuesday
  assert.equal(R.weekOf(Date.parse("2027-01-03T20:00:00Z")), "2027-01-04"); // Sunday 20:00 UTC = Monday 01:30 IST
  assert.equal(R.weekOf(Date.parse("2026-12-28T00:00:00Z")), "2026-12-28");
  assert.ok(R.isMonday("2026-12-28"));
  assert.ok(!R.isMonday("2026-12-29"));
});

test("upcomingDays: every-year and one-off dates in the next 14 days, across the year end", () => {
  const rows: R.CalendarRow[] = [
    { id: 1, name: "A", month_day: "01-05", on_date: null, theme: null, active: 1 },
    { id: 2, name: "B", month_day: "02-20", on_date: null, theme: null, active: 1 },
    { id: 3, name: "C", month_day: null, on_date: "2027-01-08", theme: "x", active: 1 },
    { id: 4, name: "D", month_day: "12-30", on_date: null, theme: null, active: 0 },
  ];
  assert.deepEqual(R.upcomingDays(rows, "2026-12-28").map((d) => `${d.name}:${d.date}`), ["A:2027-01-05", "C:2027-01-08"]);
});

test("locationFor: city, state fallback, India last; unknown city → India", () => {
  assert.deepEqual(R.locationFor("hyderabad").names, ["Hyderabad,Telangana,India", "Telangana,India", "India"]);
  assert.deepEqual(R.locationFor("mysore").names, ["Karnataka,India", "India"]);
  assert.deepEqual(R.locationFor("kochi"), { names: ["India"], code: "KOC" });
  assert.deepEqual(R.locationFor("pune", { pune: { names: ["Pune,India"], code: "PNQ" } }), { names: ["Pune,India", "India"], code: "PNQ" });
  assert.equal(R.channelCode("IG", "hyderabad"), "[IG-HYD]");
});

test("cityKeyOf: aliases, first city named wins, whole words only", () => {
  assert.equal(R.cityKeyOf("Elder care demand rises in Gurgaon and Bangalore", groups), "delhi-ncr");
  assert.equal(R.cityKeyOf("New scheme for Visakhapatnam seniors", groups), "vizag");
  assert.equal(R.cityKeyOf("Secunderabad old age home", groups), "hyderabad");
  assert.equal(R.cityKeyOf("Hyderabadi biryani for seniors", groups), null);
  assert.equal(R.cityKeyOf("National policy on ageing", groups), null);
});

test("parseRss keeps title, link and date only; drops items without a link", () => {
  const xml = `<rss><channel><item><title><![CDATA[Care &amp; ageing: new rules]]></title><link>https://news.example/a</link><pubDate>Mon, 28 Dec 2026 06:00:00 GMT</pubDate><description>long body</description></item>
  <item><title>No link</title></item></channel></rss>`;
  assert.deepEqual(R.parseRss(xml), [{ title: "Care & ageing: new rules", url: "https://news.example/a", published: "2026-12-28 06:00:00" }]);
  assert.ok(R.googleNewsUrl("होम नर्सिंग", "hi").includes("hl=hi&gl=IN&ceid=IN:hi"));
  assert.ok(R.pibRelevant("Ayushman Vay Vandana card crosses 1 crore", []));
  assert.ok(!R.pibRelevant("Cabinet approves new highway", ["dementia"]));
  assert.ok(R.pibRelevant("वरिष्ठ नागरिकों के लिए नई योजना", []));
  assert.ok(!R.pibRelevant("भारत की राष्ट्रपति उत्तराखंड का दौरा करेंगी", []));
});

test("parseTrends / parseSerp read DataForSEO shapes", () => {
  const t = R.parseTrends({ tasks: [{ cost: 0.01, status_code: 20000, result: [{ items: [{ type: "google_trends_queries_list", data: { rising: [{ query: "home nurse near me", value: 250 }], top: [] } }] }] }] });
  assert.deepEqual(t, { rising: [{ query: "home nurse near me", value: 250 }], top: [], cost: 0.01 });
  assert.equal(R.taskStatus({ tasks: [{ status_code: 40501 }] }), 40501);
  const s = R.parseSerp({ tasks: [{ cost: 0.002, result: [{ items: [{ type: "organic", url: "https://www.quora.com/q", title: "How to find a nurse in Pune?", description: "..." }, { type: "people_also_ask" }] }] }] });
  assert.equal(s.results.length, 1);
  assert.equal(s.cost, 0.002);
  assert.equal(R.communityQuery("elder care", "Pune"), "elder care Pune site:quora.com OR site:reddit.com OR site:youtube.com");
});

test("validateTopics drops topics without a real source (S9) and cleans formats", () => {
  const items = [
    { id: 10, title: "home nurse pune", url: "https://trends.google.com/x", source: "trends" as const },
    { id: 11, title: "World Alzheimer's Day", url: null, source: "calendar" as const },
  ];
  const raw = {
    topics: [
      { title: "Night nurses", why: "Rising searches.", source_ids: [10, 10, 99], formats: ["GBP", "tiktok", "page"], keyword: "Home Nurse Pune" },
      { title: "Invented", why: "No source.", source_ids: [42], formats: [] },
      { title: "Dementia day", why: "In 2 weeks.", source_ids: [11], formats: ["poster"] },
    ],
  };
  const out = R.validateTopics(raw, items);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].sources.map((s) => s.id), [10]);
  assert.deepEqual(out[0].formats, ["gbp", "page"]);
  assert.equal(out[0].keyword, "home nurse pune");
  assert.equal(out[1].title, "Dementia day");
  assert.deepEqual(R.validateTopics(null, items), []);
  assert.deepEqual(R.firstJson('Sure! ```json\n{"topics":[]}\n```'), { topics: [] });
});

test("risingToOffer keeps care queries, deduped, highest rise first", () => {
  const out = R.risingToOffer([
    { query: "IPL tickets", value: 900 },
    { query: "Home nursing Pune", value: 120 },
    { query: "home nursing pune", value: 110 },
    { query: "dementia day care", value: 300 },
  ]);
  assert.deepEqual(out.map((r) => r.query), ["dementia day care", "Home nursing Pune"]);
});

test("Budget stops before a call that would cross the cap; Claude cost in Rs", () => {
  const b = new R.Budget(5990, 6000);
  b.ensure(5);
  b.add(5);
  assert.throws(() => b.ensure(6), R.CapReached);
  assert.equal(R.claudeInr({ input_tokens: 1_000_000, output_tokens: 0 }), 255);
  assert.equal(R.slug("Dementia care at home — Pune!"), "dementia-care-at-home-pune");
  assert.ok(R.withUtm("https://x.in/", "quora", "pune").includes("utm_source=quora"));
});
