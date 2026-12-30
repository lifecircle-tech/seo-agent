import { test } from "node:test";
import assert from "node:assert/strict";
import {
  tagCity,
  tagIntent,
  urlNamesCity,
  proposeIntendedPage,
  autoTags,
  weightOf,
  buildGaps,
  cityWeight,
  opportunityRank,
  cooldownBlocks,
  claimsCheck,
  prefillFacts,
  factsProblem,
  factsText,
  DAY_MS,
} from "./lead-gap.rules.js";

test("tagCity maps search words to our city names", () => {
  assert.equal(tagCity("home nursing in bangalore"), "Bengaluru");
  assert.equal(tagCity("attendant gurgaon"), "Gurugram");
  assert.equal(tagCity("elder care navi mumbai"), "Mumbai");
  assert.equal(tagCity("caretaker greater noida"), "Noida");
  assert.equal(tagCity("home care visakhapatnam"), "Vizag");
  assert.equal(tagCity("nurse at home near me"), null);
  assert.equal(tagCity("punekar"), null, "whole words only");
  assert.equal(tagCity("care in Kochi", ["Kochi"]), "Kochi", "an open city not in the alias list");
});

test("tagIntent follows the decided rules", () => {
  assert.equal(tagIntent("caregiver jobs in hyderabad"), "jobs");
  assert.equal(tagIntent("home nurse salary"), "jobs");
  assert.equal(tagIntent("life circle home care"), "brand");
  assert.equal(tagIntent("lifecircle reviews"), "brand");
  assert.equal(tagIntent("elder care at home pune"), "service");
  assert.equal(tagIntent("patient attendant services"), "service");
  assert.equal(tagIntent("in home caregiving"), "service");
  assert.equal(tagIntent("Home Healthcare Services"), "service");
  assert.equal(tagIntent("senior caregiving"), "service");
  assert.equal(tagIntent("how to care for a bedridden patient"), "info");
  assert.equal(tagIntent("signs of dementia"), "info");
});

test("intended page = most impressions among pages naming the city", () => {
  assert.ok(urlNamesCity("https://lifecircle.in/home-nursing-bangalore/", "Bengaluru"));
  assert.ok(!urlNamesCity("https://lifecircle.in/home-nursing/", "Pune"));
  assert.ok(!urlNamesCity("https://lifecircle.in/punekar-tips/", "Pune"));
  const pages = [
    { url: "https://x.in/elder-care/", impressions: 900 },
    { url: "https://x.in/elder-care-pune/", impressions: 120 },
    { url: "https://x.in/blog/pune-guide/", impressions: 300 },
  ];
  assert.equal(proposeIntendedPage("Pune", pages), "https://x.in/blog/pune-guide/");
  assert.equal(proposeIntendedPage(null, pages), null);
  assert.equal(proposeIntendedPage("Chennai", pages), null);
});

test("autoTags never overwrites a manual value", () => {
  const pages = [{ url: "https://x.in/care-pune/", impressions: 5 }];
  const t = autoTags(
    { keyword: "elder care pune", city: "Mumbai", city_manual: 1, intent: "info", intent_manual: 1, intended_page_url: "https://x.in/a/", page_manual: 0 },
    pages,
  );
  assert.equal(t.city, "Mumbai");
  assert.equal(t.intent, "info");
  assert.equal(t.intended_page_url, null, "proposal uses the manual city (Mumbai): no Mumbai page");
  const auto = autoTags({ keyword: "elder care pune" }, pages);
  assert.deepEqual(auto, { city: "Pune", intent: "service", intended_page_url: "https://x.in/care-pune/" });
});

test("city weight = gap ÷ target, floor 0.2, no city 0.5", () => {
  assert.equal(weightOf(5, 1), 0.8);
  assert.equal(weightOf(10, 10), 0.2);
  assert.equal(weightOf(10, 14), 0.2);
  assert.equal(weightOf(5, 0), 1);
  const gaps = buildGaps(["Hyderabad", "Secunderabad", "Pune", "Delhi", "Gurugram", "Noida", "Chennai"], {
    Hyderabad: 250,
    Secunderabad: 30, // 280 / 28 = 10 per day → met
    Pune: 28, // 1 per day
    Delhi: 28,
    Gurugram: 14,
    Noida: 14, // NCR 56 / 28 = 2 per day
  });
  const by = Object.fromEntries(gaps.map((g) => [g.key, g]));
  assert.equal(by.hyderabad.weight, 0.2);
  assert.equal(by.pune.weight, 0.8);
  assert.equal(by["delhi-ncr"].per_day, 2);
  assert.equal(by["delhi-ncr"].weight, 0.6);
  assert.equal(by.chennai.target, 5, "a city outside the groups is its own group");
  assert.equal(by.chennai.weight, 1);
  assert.equal(cityWeight("Gurugram", gaps), 0.6);
  assert.equal(cityWeight(null, gaps), 0.5);
  assert.equal(cityWeight("Pune", null), 1, "no lead data → no change");
});

test("opportunity rank: (4 − priority) × weight", () => {
  assert.equal(opportunityRank(1, 0.8), 2.4); // Pune, priority 1
  assert.equal(opportunityRank(1, 0.2), 0.6); // Hyderabad, priority 1
  assert.equal(opportunityRank("2", 0.8), 1.6);
  assert.ok(opportunityRank(2, 0.8) > opportunityRank(1, 0.2), "a red city's priority 2 beats a green city's priority 1");
  assert.equal(opportunityRank(null, 1), 1);
});

test("one 60-day cooldown per URL across change types", () => {
  const now = Date.parse("2026-12-29T00:00:00Z");
  const blocks = cooldownBlocks(
    [
      { url: "https://x.in/a/", kind: "merge", state: "done", at: new Date(now - 10 * DAY_MS) },
      { url: "https://x.in/b", kind: "page_updated", state: "done", at: new Date(now - 61 * DAY_MS) },
      { url: "https://x.in/c", kind: "canonical", state: "pending", at: new Date(now - 100 * DAY_MS) },
      { url: "https://X.in/d/", kind: "meta_rewrite", state: "done", at: new Date(now - 59 * DAY_MS) },
    ],
    now,
  );
  assert.match(blocks.get("https://x.in/a")!, /merge/);
  assert.equal(blocks.has("https://x.in/b"), false, "61 days ago: free");
  assert.match(blocks.get("https://x.in/c")!, /waiting/);
  assert.match(blocks.get("https://x.in/d")!, /cooldown until/);
});

test("health-claims check flags sentences, not ordinary care words", () => {
  const md = [
    "## Dementia care at home",
    "Our caregivers help with bathing, meals and safe walks.",
    "Give 5 mg of donepezil at night.",
    "Home care can cure Alzheimer's in weeks!",
    "A doctor's diagnosis of dementia is the first step for many families.",
    "Our nurses can diagnose early signs.",
    "We guarantee full recovery.",
    "Caregivers earn a good salary.",
    "We cannot promise a cure, but we can help daily life.",
  ].join("\n");
  const flags = claimsCheck(md);
  const reasons = flags.map((f) => f.reason);
  assert.equal(flags.length, 6, JSON.stringify(flags));
  assert.ok(reasons.includes("Contains a medicine dose"));
  assert.ok(reasons.includes("Contains a diagnosis by our staff"));
  assert.ok(reasons.includes("Contains a guaranteed health outcome"));
  assert.ok(!flags.some((f) => /bathing/.test(f.sentence)));
  assert.ok(!flags.some((f) => /doctor's diagnosis/.test(f.sentence)), "mentioning a diagnosis is fine");
  assert.equal(claimsCheck("Plain helpful text.", null).length, 0);
});

test("brand facts: prefill, validate, prompt text", () => {
  const f = prefillFacts({
    brand_name: "Life Circle",
    cities: [
      { id: 1, name: "Hyderabad" },
      { id: 7, name: "Pune" },
    ],
    rates: [
      { city_id: 7, service: "Caregiving", unit: "PERDAY", final: 1100 },
      { city_id: 7, service: "Caregiving", unit: "PERDAY", final: 1350.4 },
      { city_id: 7, service: "Physio", unit: "PERVISIT", final: 900 },
      { city_id: 1, service: "Nursing", unit: "PERDAY", final: 0 },
    ],
    services: ["Caregiving", "Nursing", "Caregiving"],
  });
  assert.deepEqual(f.cities[1].prices, [{ service: "Caregiving", from: 1100, to: 1350, unit: "PERDAY" }]);
  assert.deepEqual(f.cities[0].prices, []);
  assert.deepEqual(f.services, ["Caregiving", "Nursing"]);
  assert.equal(f.founded_year, null);
  assert.equal(factsProblem(f), null);
  assert.match(factsProblem({ ...f, brand_name: "" })!, /Brand name/);
  assert.match(factsProblem({ ...f, other_facts: ["Our care cures dementia."] })!, /health claim/);

  const pune = factsText(f, "Pune");
  assert.match(pune, /Pune: Caregiving Rs 1,100-Rs 1,350 per day/);
  assert.match(pune, /Founded: not given/);
  assert.match(factsText(f, "Hyderabad"), /do not state any price/);
  assert.match(factsText(null), /Do not state any price/);
});

test("health check reads content saved as a JSON string", () => {
  const saved = JSON.stringify("## Care\nOur care cures diabetes.\nWe help at home.");
  const flags = claimsCheck(saved);
  assert.equal(flags.length, 1);
  assert.match(flags[0].sentence, /cures diabetes/);
});
