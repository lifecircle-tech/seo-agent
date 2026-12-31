import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "./social.rules.js";

test("waCode: channel + city code; unknown city code is flagged", () => {
  assert.deepEqual(R.waCode("instagram", "pune"), { code: "[IG-PUN]", known: true });
  assert.deepEqual(R.waCode("wa_channel", "hyderabad"), { code: "[WC-HYD]", known: true });
  assert.equal(R.waCode("facebook", "delhi-ncr").code, "[FB-NCR]");
  assert.equal(R.waCode("x", "atlantis").known, false);
});

test("postLink tags channel, city and post id; postIdOf reads it back", () => {
  const l = R.postLink("https://lifecircle.in/home-care-pune/", "facebook", "pune", 42)!;
  const u = new URL(l);
  assert.equal(u.searchParams.get("utm_source"), "facebook");
  assert.equal(u.searchParams.get("utm_medium"), "social");
  assert.equal(u.searchParams.get("utm_campaign"), "pune");
  assert.equal(u.searchParams.get("utm_content"), "sp42");
  assert.equal(R.postIdOf("sp42"), 42);
  assert.equal(R.postIdOf("x42"), null);
  assert.equal(R.postLink(null, "x", "pune", 1), null);
  assert.equal(R.postLink("javascript:alert(1)", "x", "pune", 1), null);
});

test("cleanBody: hashtags normalised and de-duplicated; title only for YouTube", () => {
  const b = R.cleanBody("instagram", { text: "  Hello  ", hashtags: ["#HomeCare", "HomeCare", "elder care", "#Pune"], title: "x" });
  assert.equal(b.text, "Hello");
  assert.deepEqual(b.hashtags, ["#HomeCare", "#Pune"]);
  assert.equal(b.title, undefined);
  assert.equal(R.cleanBody("youtube", { text: "a", title: " T " }).title, "T");
  assert.deepEqual(R.cleanBody("facebook", { text: "a", hashtags: "#a1 b2,c3" }).hashtags, ["#a1", "#b2", "#c3"]);
});

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

test("checkPost: claims, salary and hard limits block; soft norms are notes", () => {
  const ok = R.checkPost("facebook", { text: `${words(50)} WhatsApp us: [FB-PUN]`, hashtags: ["#a", "#b"] }, "[FB-PUN]");
  assert.deepEqual(ok, { blocks: [], notes: [] });

  const bad = R.checkPost("facebook", { text: `We are the best home care. Caregivers get a good salary. ${words(45)}`, hashtags: ["#a", "#b", "#c"] }, "[FB-PUN]");
  assert.ok(bad.blocks.some((b) => /best/i.test(b)));
  assert.ok(bad.blocks.some((b) => /salary/i.test(b)));
  assert.ok(bad.blocks.some((b) => /at most 2 hashtags/.test(b)));
  assert.ok(bad.notes.some((n) => /\[FB-PUN\]/.test(n)));

  const longX = R.checkPost("x", { text: "a".repeat(280), hashtags: [] }, "[X-PUN]");
  assert.ok(longX.blocks.some((b) => /270 characters/.test(b)));

  const yt = R.checkPost("youtube", { text: "[YT-PUN] tips", hashtags: [], title: "" }, "[YT-PUN]");
  assert.ok(yt.blocks.includes("YouTube needs a title"));

  const soft = R.checkPost("linkedin", { text: "Call 98765 43210 now #care [LI-PUN]", hashtags: [] }, "[LI-PUN]");
  assert.equal(soft.blocks.length, 0);
  assert.ok(soft.notes.some((n) => /Short for LinkedIn/.test(n)));
  assert.ok(soft.notes.some((n) => /phone number/.test(n)));
  assert.ok(soft.notes.some((n) => /Hashtags inside/.test(n)));
});

test("postedUrlOk: https on the channel's own domain only; WA Channel needs no URL", () => {
  assert.ok(R.postedUrlOk("facebook", "https://www.facebook.com/lifecircle/posts/123"));
  assert.ok(R.postedUrlOk("facebook", "https://m.facebook.com/story.php?id=1"));
  assert.ok(R.postedUrlOk("instagram", "https://www.instagram.com/p/abc/"));
  assert.ok(R.postedUrlOk("x", "https://twitter.com/lc/status/1"));
  assert.ok(R.postedUrlOk("youtube", "https://youtu.be/abc"));
  assert.ok(!R.postedUrlOk("facebook", "http://facebook.com/x"));
  assert.ok(!R.postedUrlOk("facebook", "https://facebook.com.evil.io/x"));
  assert.ok(!R.postedUrlOk("instagram", "https://facebook.com/x"));
  assert.ok(!R.postedUrlOk("linkedin", "not a url"));
  assert.ok(R.postedUrlOk("wa_channel", ""));
});

test("weekly plan, due state and dates", () => {
  assert.equal(R.WEEKLY_PLAN.length, 7);
  assert.equal(R.WEEKLY_PLAN.filter(([c]) => c === "facebook").length, 3);
  assert.equal(R.WEEKLY_PLAN.filter(([c]) => c === "instagram").length, 3);
  assert.equal(new Set(R.WEEKLY_PLAN.map(([c, s]) => `${c}|${s}`)).size, 7);
  assert.equal(R.addDays("2026-12-28", 4), "2027-01-01");
  assert.equal(R.dueState("2026-12-28", "2026-12-29", "approved"), "overdue");
  assert.equal(R.dueState("2026-12-29", "2026-12-29", "draft"), "due");
  assert.equal(R.dueState("2026-12-30", "2026-12-29", "draft"), "upcoming");
  assert.equal(R.dueState("2026-12-20", "2026-12-29", "posted"), "posted");
});
