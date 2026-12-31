// Run: npx tsx --test seo-agent/gbp/gbp.publish.test.ts   (fake DB; the blocked paths never reach Google)
import test from "node:test";
import assert from "node:assert/strict";
import * as model from "./gbp.model.js";
import { publishGbp, ApprovalBlockedError } from "./gbp.publish.js";

function fakeReview(over: Record<string, unknown> = {}) {
  const review = { review_name: "accounts/1/locations/2/reviews/3", location_name: "locations/2", rating: 2, cm_noted_on: null, ...over };
  model.useDb({ query: (async (sql: string) => [/FROM n_gbp_review r WHERE r.review_name/.test(sql) ? [review] : []]) as any });
}

async function blocked(p: Promise<unknown>, status: number, re: RegExp) {
  await assert.rejects(p, (e: any) => e instanceof ApprovalBlockedError && e.status === status && re.test(e.message));
}

test("a 1-2 star reply waits for the CM's note", async () => {
  fakeReview();
  await blocked(publishGbp("gbp_review_reply", { review_name: "accounts/1/locations/2/reviews/3", reply: "We are sorry. Please call our office." }), 409, /Waiting for the CM/);
});

test("a reply that confirms a client or names a condition is blocked, even after the CM note", async () => {
  fakeReview({ cm_noted_on: "2026-12-29 10:00:00" });
  await blocked(publishGbp("gbp_review_reply", { review_name: "accounts/1/locations/2/reviews/3", reply: "Sorry about your father's dementia care." }), 409, /condition/);
});

test("empty reply, unknown review", async () => {
  fakeReview({ rating: 5 });
  await blocked(publishGbp("gbp_review_reply", { review_name: "x", reply: "" }), 400, /empty/);
  model.useDb({ query: (async () => [[]]) as any });
  await blocked(publishGbp("gbp_review_reply", { review_name: "nope", reply: "Thanks" }), 404, /not found/);
});

test("a post with a health claim is blocked; unknown type refused", async () => {
  model.useDb({ query: (async () => [[]]) as any });
  await blocked(publishGbp("gbp_post", { location_name: "locations/2", account_name: "accounts/1", post_body: { summary: "Our nurses cure dementia." } }), 409, /cure/);
  await blocked(publishGbp("gbp_post", { location_name: "locations/2", post_body: { summary: "A good tip." } }), 409, /Unknown profile/);
  await blocked(publishGbp("meta_rewrite", {}), 400, /Not a GBP item/);
});
