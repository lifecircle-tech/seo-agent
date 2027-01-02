import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "./trends.rules.js";
import { communityFor, trendsFor, type Spend } from "./trends.sources.js";
import { callInr, replyText, shortCall } from "../services/short-call.js";

const spend = (): Spend => ({ budget: new R.Budget(0, 6000), rate: 85, record: async () => undefined });
const ok = (rising: Array<{ query: string; value: number }>) => ({
  tasks: [{ status_code: 20000, cost: 0.009, result: [{ items: [{ type: "google_trends_queries_list", data: { rising, top: [] } }] }] }],
});
const refused = { tasks: [{ status_code: 40501, status_message: "Invalid Field: 'keywords'.", cost: 0, result: null }] };
const loc = { names: ["Pune,Maharashtra,India", "Maharashtra,India", "India"], code: "PUN" };

test("trendsFor asks for one keyword per call and keeps each term", async () => {
  const asked: any[] = [];
  const r = await trendsFor(loc, ["home nurse", "elder care"], spend(), new Map(), async (_e, body) => {
    asked.push(body[0]);
    return ok([{ query: `${(body[0] as any).keywords[0]} pune`, value: 100 }]);
  });
  assert.deepEqual(asked.map((a) => a.keywords), [["home nurse"], ["elder care"]]);
  assert.equal(r.scope, "Pune,Maharashtra,India");
  assert.deepEqual(r.rising.map((x) => x.term), ["home nurse", "elder care"]);
});

test("trendsFor falls back to the state, and a second city reuses that answer", async () => {
  const names: string[] = [];
  const post = async (_e: string, body: object[]) => {
    const name = (body[0] as any).location_name;
    names.push(name);
    return name === "Maharashtra,India" ? ok([{ query: "home nurse", value: 50 }]) : refused;
  };
  const cache = new Map();
  assert.equal((await trendsFor(loc, ["home nurse"], spend(), cache, post)).scope, "Maharashtra,India");
  await trendsFor({ names: ["Mumbai,Maharashtra,India", "Maharashtra,India"], code: "MUM" }, ["home nurse"], spend(), cache, post);
  assert.equal(names.filter((n) => n === "Maharashtra,India").length, 1);
});

test("trendsFor reports a request refused everywhere; an empty answer is not an error", async () => {
  await assert.rejects(trendsFor(loc, ["a"], spend(), new Map(), async () => refused), /40501 Invalid Field/);
  assert.deepEqual(await trendsFor(loc, ["a"], spend(), new Map(), async () => ok([])), { scope: "India", rising: [] });
});

test("communityFor reports a refusal; no results is empty", async () => {
  await assert.rejects(communityFor("elder care", "Pune", spend(), async () => refused), /40501/);
  assert.deepEqual(await communityFor("elder care", "Pune", spend(), async () => ({ tasks: [{ status_code: 40102, status_message: "No Search Results." }] })), []);
});

test("short Claude calls: no thinking on Haiku 5, room for it elsewhere, cut-off replies refused", () => {
  assert.deepEqual(shortCall("claude-haiku-5-5", 400), { max_tokens: 400, thinking: { type: "disabled" } });
  assert.deepEqual(shortCall("claude-haiku-4-5", 400), { max_tokens: 400 });
  assert.equal(shortCall("claude-sonnet-5-6", 1800).max_tokens, 7800);
  assert.equal(shortCall("claude-sonnet-5", 1800).max_tokens, 7800);
  assert.throws(() => replyText({ content: [], stop_reason: "max_tokens" }), /cut off/);
  assert.equal(callInr("claude-haiku-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 }, 85), 51);
});
