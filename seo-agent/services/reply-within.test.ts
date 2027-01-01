import { test } from "node:test";
import assert from "node:assert/strict";
import { replyWithin } from "./reply-within.js";

const later = <T,>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));

test("a quick run is answered with its result", async () => {
  assert.deepEqual(await replyWithin("a", () => later(5, 7), 200), { done: true, result: 7 });
});

test("a long run is left going; a second press joins it, and a later one starts afresh", async () => {
  let starts = 0;
  const run = () => { starts += 1; return later(60, "x"); };
  assert.deepEqual(await replyWithin("b", run, 10), { done: false });
  assert.deepEqual(await replyWithin("b", run, 500), { done: true, result: "x" });
  assert.equal(starts, 1);
  await later(5, 0);
  await replyWithin("b", run, 500);
  assert.equal(starts, 2);
});

test("a failure in time reaches the caller, and one after the reply is not an unhandled rejection", async () => {
  await assert.rejects(replyWithin("c", async () => { throw new Error("no"); }, 100), /no/);
  assert.deepEqual(await replyWithin("d", () => later(20, 0).then(() => { throw new Error("late"); }), 5), { done: false });
  await later(40, 0);
});
