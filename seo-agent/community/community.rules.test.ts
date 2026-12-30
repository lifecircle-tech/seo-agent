import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "./community.rules.js";

test("threadOf: Quora questions, Reddit comment threads, Facebook group posts; everything else null", () => {
  assert.deepEqual(R.threadOf("https://www.quora.com/How-do-I-find-a-caregiver-in-Pune/answer/Ravi-K?ch=10"), { site: "quora", url: "https://www.quora.com/How-do-I-find-a-caregiver-in-Pune" });
  assert.equal(R.threadOf("https://www.quora.com/profile/Ravi-K"), null);
  assert.equal(R.threadOf("https://eldercare.quora.com/Some-post"), null);
  assert.deepEqual(R.threadOf("https://old.reddit.com/r/hyderabad/comments/abc123/need_attendant_for_dad/xyz/?utm=1"), {
    site: "reddit",
    url: "https://www.reddit.com/r/hyderabad/comments/abc123/",
  });
  assert.equal(R.threadOf("https://www.reddit.com/r/hyderabad/"), null);
  assert.deepEqual(R.threadOf("https://m.facebook.com/groups/punemoms/permalink/998/?mibextid=x"), { site: "facebook", url: "https://www.facebook.com/groups/punemoms/permalink/998" });
  assert.equal(R.threadOf("https://www.facebook.com/lifecircle"), null);
  assert.equal(R.threadOf("https://example.com/x"), null);
  assert.equal(R.threadOf("not a url"), null);
  assert.equal(R.urlHash("a").length, 40);
});

test("scoreThread: city, care words, a question and freshness; too old → null", () => {
  const words = ["pune"];
  const fresh = R.scoreThread({ title: "Where can I find a night attendant for my elderly father in Pune?", published: "2026-12-28 10:00:00" }, words, "2026-12-29")!;
  const vague = R.scoreThread({ title: "Best biryani places", published: "2026-12-28" }, words, "2026-12-29")!;
  assert.ok(fresh >= 8, `fresh ${fresh}`);
  assert.ok(vague < 3, `vague ${vague}`);
  assert.equal(R.scoreThread({ title: "Caregiver in Pune?", published: "2026-12-10" }, words, "2026-12-29"), null);
  assert.ok(R.scoreThread({ title: "Caregiver in Pune?", published: null }, words, "2026-12-29")! > 0);
});

test("pickTop: drops known and weak, one per URL, best first, at most n", () => {
  const c = (hash: string, score: number, published = "2026-12-28"): R.Candidate => ({ site: "quora", url: `u${hash}`, hash, title: hash, snippet: null, published, term: "t", score });
  const top = R.pickTop([c("a", 5), c("b", 9), c("a", 7), c("c", 2), c("d", 6), c("e", 8)], new Set(["e"]), 2);
  assert.deepEqual(top.map((x) => `${x.hash}:${x.score}`), ["b:9", "a:7"]);
});

test("waCode and answerLink", () => {
  assert.deepEqual(R.waCode("quora", "pune"), { code: "[QU-PUN]", known: true });
  assert.equal(R.waCode("reddit", "hyderabad").code, "[RD-HYD]");
  assert.equal(R.waCode("facebook", "delhi-ncr").code, "[FB-NCR]");
  const u = new URL(R.answerLink("https://lifecircle.in/", "quora", "pune", 7)!);
  assert.equal(u.searchParams.get("utm_source"), "quora");
  assert.equal(u.searchParams.get("utm_medium"), "community");
  assert.equal(u.searchParams.get("utm_content"), "cf7");
  assert.equal(R.answerLink(null, "quora", "pune", 7), null);
});

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

test("checkAnswer: claims, superlatives, two links and no affiliation block; length and code are notes", () => {
  const ok = R.checkAnswer("quora", `${words(150)} More here https://lifecircle.in/pune/?utm_source=quora. I work at Life Circle.`, "[QU-PUN]");
  assert.deepEqual(ok, { blocks: [], notes: [] });

  const bad = R.checkAnswer("quora", `We are the best. Our nurses will diagnose your mother. https://a.com/x and https://b.com/y ${words(130)}`, "[QU-PUN]");
  assert.ok(bad.blocks.some((b) => /superlative/.test(b)));
  assert.ok(bad.blocks.some((b) => /diagnos/.test(b)));
  assert.ok(bad.blocks.some((b) => /one link/.test(b)));
  assert.ok(bad.blocks.some((b) => /Life Circle/.test(b)));

  const fb = R.checkAnswer("facebook", "Happy to help, I work at Life Circle. Call 98765 43210.", "[FB-PUN]");
  assert.equal(fb.blocks.length, 0);
  assert.ok(fb.notes.some((n) => /\[FB-PUN\]/.test(n)));
  assert.ok(fb.notes.some((n) => /phone number/.test(n)));
  assert.ok(fb.notes.some((n) => /Short/.test(n)));
  assert.deepEqual(R.checkAnswer("reddit", "  ", "[RD-PUN]").blocks, ["The answer is empty"]);
});

test("postedUrlOk: https on the site's own domain", () => {
  assert.ok(R.postedUrlOk("quora", "https://www.quora.com/How-do-I/answer/Ravi"));
  assert.ok(R.postedUrlOk("reddit", "https://old.reddit.com/r/pune/comments/a/b/c1"));
  assert.ok(R.postedUrlOk("facebook", "https://m.facebook.com/groups/x/permalink/1"));
  assert.ok(!R.postedUrlOk("quora", "http://www.quora.com/x"));
  assert.ok(!R.postedUrlOk("reddit", "https://reddit.com.evil.io/x"));
  assert.ok(!R.postedUrlOk("facebook", "https://quora.com/x"));
});

test("weekProgress and termsForDay", () => {
  const w = R.weekProgress(
    [
      { city_key: "pune", site: "quora", n: 4 },
      { city_key: "pune", site: "reddit", n: 1 },
      { city_key: "pune", site: "facebook", n: 2 },
    ],
    ["pune", "vizag"],
  );
  assert.deepEqual(w[0], { city_key: "pune", answers: 5, groups: 2, answers_ok: true, groups_ok: false });
  assert.deepEqual(w[1], { city_key: "vizag", answers: 0, groups: 0, answers_ok: false, groups_ok: false });
  const terms = ["a", "b", "c", "d", "e"];
  const d1 = R.termsForDay(terms, "2026-12-29", 3);
  const d2 = R.termsForDay(terms, "2026-12-30", 3);
  assert.equal(d1.length, 3);
  assert.notDeepEqual(d1, d2);
  assert.deepEqual(R.termsForDay(["a"], "2026-12-29", 3), ["a"]);
  assert.deepEqual(R.termsForDay([], "2026-12-29", 3), []);
});
