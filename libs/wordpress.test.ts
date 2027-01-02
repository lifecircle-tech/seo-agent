/** wpFetch retries with a fake fetch: no real site is called. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setRetryWaits, wpFetch } from "./wordpress.js";

process.env.CMS_API_URL_SITE_9 = "https://wp.example.test/wp-json/wp/v2";
process.env.CMS_API_KEY_SITE_9 = "agent:app-password";
setRetryWaits([1, 1, 1]);

const DB_DOWN = "<h1>Error establishing a database connection</h1>";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls = 0;
function answer(...list: Array<() => Response>) {
  calls = 0;
  (globalThis as any).fetch = async () => list[Math.min(calls++, list.length - 1)]();
}

test("a read survives a short WordPress database failure", async () => {
  answer(() => json(500, { message: DB_DOWN }), () => { throw new TypeError("fetch failed"); }, () => new Response("busy", { status: 503 }), () => json(200, [{ id: 1 }]));
  assert.deepEqual(await wpFetch(9, "GET", "/pages"), [{ id: 1 }]);
  assert.equal(calls, 4);
});

test("a long failure names the site, without HTML", async () => {
  answer(() => json(500, { message: DB_DOWN }));
  await assert.rejects(wpFetch(9, "GET", "/pages"), /^Error: WP API error 500 \(wp\.example\.test\): Error establishing a database connection$/);
  assert.equal(calls, 4);
});

test("4xx and writes are not repeated", async () => {
  answer(() => json(404, { message: "No route" }));
  await assert.rejects(wpFetch(9, "GET", "/nope"), /404/);
  assert.equal(calls, 1);
  answer(() => json(500, { message: DB_DOWN }));
  await assert.rejects(wpFetch(9, "POST", "/pages/1", { title: "x" }), /500/);
  assert.equal(calls, 1);
});
