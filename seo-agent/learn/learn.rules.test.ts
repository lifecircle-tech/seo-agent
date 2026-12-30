import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "./learn.rules.js";

const n = (o: Partial<R.LeadNumbers>): R.LeadNumbers => ({
  before_leads: 0, after_leads: 0, before_qualified: 0, after_qualified: 0, before_taps: 0, after_taps: 0, ...o,
});

test("lead verdict: qualified first, then leads + taps, else clicks only", () => {
  assert.deepEqual(R.leadVerdict(n({ before_qualified: 1, after_qualified: 4, before_leads: 2, after_leads: 6 }), "declined"), { verdict: "improved", basis: "qualified" });
  assert.deepEqual(R.leadVerdict(n({ before_leads: 1, after_leads: 1, before_taps: 0, after_taps: 3 }), null), { verdict: "improved", basis: "leads" });
  assert.deepEqual(R.leadVerdict(n({ before_leads: 1, after_leads: 1 }), "improved"), { verdict: "improved", basis: "clicks" });
  assert.deepEqual(R.leadVerdict(n({}), "waiting"), { verdict: null, basis: "clicks" });
});

test("a move needs both 2 leads and 30 %", () => {
  assert.equal(R.moved(0, 2), "improved");
  assert.equal(R.moved(0, 1), "unchanged");
  assert.equal(R.moved(10, 12), "unchanged"); // +2 but only 20 %
  assert.equal(R.moved(10, 13), "improved");
  assert.equal(R.moved(10, 7), "declined");
  assert.equal(R.moved(3, 2), "unchanged");
});

test("failure: declined, or unchanged with lead data; clicks-only unchanged says nothing", () => {
  assert.equal(R.isFailure("declined", "clicks"), true);
  assert.equal(R.isFailure("unchanged", "leads"), true);
  assert.equal(R.isFailure("unchanged", "clicks"), false);
  assert.equal(R.isFailure("improved", "qualified"), false);
});

test("topic and path", () => {
  assert.equal(R.topicOf(["/dementia-care-at-home-pune/"]), "dementia");
  assert.equal(R.topicOf(["home nursing services in hyderabad"]), "nursing");
  assert.equal(R.topicOf(["/elder-care-bangalore/"]), "elder");
  assert.equal(R.topicOf(["/about-us/"]), "general");
  assert.equal(R.pathOf("https://lifecircle.in/Home-Nursing-Pune?utm_source=x"), "/home-nursing-pune/");
  assert.equal(R.pathOf("not a url"), null);
});

test("park after two failed changes in a row, not again on the same two", () => {
  const ch = (id: string, day: string, v: string, b = "leads"): R.JudgedChange => ({ id, city: "Pune", topic: "dementia", changed_at: `${day}T10:00:00.000Z`, lead_verdict: v, lead_basis: b });
  const failed = [ch("a", "2026-09-01", "unchanged"), ch("b", "2026-10-01", "declined")];
  assert.deepEqual(R.groupsToPark(failed, []), [{ city: "Pune", topic: "dementia", ids: ["b", "a"] }]);
  // newest worked → no park
  assert.deepEqual(R.groupsToPark([...failed, ch("c", "2026-11-01", "improved")], []), []);
  // one failure only
  assert.deepEqual(R.groupsToPark([ch("a", "2026-09-01", "declined")], []), []);
  // already parked, or unparked after these changes → not again
  assert.deepEqual(R.groupsToPark(failed, [{ city: "pune", topic: "dementia", parked_at: "2026-11-05T00:00:00.000Z", status: "parked" }]), []);
  assert.deepEqual(R.groupsToPark(failed, [{ city: "Pune", topic: "dementia", parked_at: "2026-11-05T00:00:00.000Z", status: "unparked" }]), []);
  // a new failed pair after an expired park → park again
  const later = [ch("d", "2027-03-01", "declined"), ch("e", "2027-04-01", "declined")];
  assert.equal(R.groupsToPark([...failed, ...later], [{ city: "Pune", topic: "dementia", parked_at: "2026-11-05T00:00:00.000Z", status: "expired" }]).length, 1);
  assert.equal(R.isParked([{ city: "Pune", topic: "dementia", parked_at: "x", status: "parked", park_until: "2027-01-30" }], "pune", "dementia", "2027-01-10"), true);
  assert.equal(R.isParked([{ city: "Pune", topic: "dementia", parked_at: "x", status: "parked", park_until: "2027-01-30" }], "pune", "dementia", "2027-02-10"), false);
});

test("priority factor from city results", () => {
  assert.equal(R.priorityFactor([{ lead_verdict: "improved", lead_basis: "qualified" }]), 1);
  assert.equal(R.priorityFactor([{ lead_verdict: "improved", lead_basis: "qualified" }, { lead_verdict: "improved", lead_basis: "leads" }]), 1.25);
  assert.equal(R.priorityFactor([{ lead_verdict: "declined", lead_basis: "clicks" }, { lead_verdict: "unchanged", lead_basis: "leads" }]), 0.75);
  assert.equal(R.priorityFactor([{ lead_verdict: "improved", lead_basis: "qualified" }, { lead_verdict: "unchanged", lead_basis: "clicks" }]), 1.13);
  assert.deepEqual(R.changeTypesFor("refresh_content"), ["page_updated", "opportunity:refresh_content"]);
});

test("past results block", () => {
  assert.equal(R.pastResultsText([], []), R.NO_PAST);
  const text = R.pastResultsText(
    [
      { changed_at: "2026-10-01T00:00:00Z", change_type: "page_updated", url: "https://x.in/a/", before_leads: 1, after_leads: 4, before_qualified: 1, after_qualified: 3, before_taps: 0, after_taps: 0, before_clicks: 5, after_clicks: 9, lead_verdict: "improved", lead_basis: "qualified", same_page: true },
      { changed_at: "2026-11-01T00:00:00Z", change_type: "meta_rewrite", url: "https://x.in/b/", before_leads: 0, after_leads: 0, before_qualified: 0, after_qualified: 0, before_taps: 0, after_taps: 0, before_clicks: 20, after_clicks: 10, lead_verdict: "declined", lead_basis: "clicks", same_page: false },
    ],
    [{ at: "2026-12-01T00:00:00Z", kind: "rejected", reason: "Too generic\nfor Pune" }],
  );
  const lines = text.split("\n");
  assert.match(lines[0], /^- 2026-11-01 · meta_rewrite on \/b\/ · clicks only 20 → 10 \(declined\)$/);
  assert.match(lines[1], /qualified leads 1 → 3 \(improved\)/);
  assert.match(text, /rejected: "Too generic for Pune"/);
});

test("channel score, minimum effort, top / bottom", () => {
  const c = R.channelScore({ city_key: "pune", channel: "x", items: 9, qualified: 0, leads: 1, first_item_day: "2026-10-01" }, "2026-12-28");
  assert.equal(c.min_effort, true);
  assert.equal(R.channelScore({ city_key: "pune", channel: "x", items: 9, qualified: 1, leads: 1, first_item_day: "2026-10-01" }, "2026-12-28").min_effort, false);
  assert.equal(R.channelScore({ city_key: "pune", channel: "x", items: 9, qualified: 0, leads: 0, first_item_day: "2026-12-01" }, "2026-12-28").min_effort, false);
  assert.equal(R.channelOfSource("Google Maps / Business Profile"), "gbp");
  assert.equal(R.channelOfSource("X (Twitter)"), "x");
  assert.equal(R.channelOfSource("Website"), null);
  const it = (id: string, q: number, l: number): R.ScoredItem => ({ kind: "social", id, label: id, city: "Pune", channel: "facebook", qualified: q, leads: l, basis: "utm", detail: "" });
  const tb = R.topBottom([it("a", 0, 0), it("b", 2, 3), it("c", 0, 5), it("d", 0, -2)], 2);
  assert.deepEqual(tb.top.map((i) => i.id), ["b", "c"]);
  assert.deepEqual(tb.bottom.map((i) => i.id), ["d", "a"]);
  assert.equal(R.weekOf(Date.parse("2026-12-29T10:00:00Z")), "2026-12-28");
});
