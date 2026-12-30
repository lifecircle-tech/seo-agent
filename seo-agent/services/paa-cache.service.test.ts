import { test } from "node:test";
import assert from "node:assert/strict";
import { paaFor, usePaaDeps } from "./paa-cache.service.js";

test("stored questions are reused; otherwise fetched once and stored", async () => {
  let fetched = 0;
  const inserts: unknown[][] = [];
  let stored = true;
  usePaaDeps(
    {
      async query(sql: string, p: unknown[] = []) {
        if (/FROM keywords k/.test(sql))
          return [stored ? [{ keyword_id: "k1", question: "How much is a home nurse in Pune?", answer: "a", source_url: null }] : [{ keyword_id: "k1", question: null, answer: null, source_url: null }]];
        if (/INSERT INTO paa_questions/.test(sql)) inserts.push(p);
        return [[]];
      },
    },
    async () => { fetched++; return [{ question: "Q new?", answer: null, source_url: "https://x" }]; },
  );
  assert.deepEqual((await paaFor(1, "home nurse pune")).map((q) => q.question), ["How much is a home nurse in Pune?"]);
  assert.equal(fetched, 0);
  stored = false;
  assert.deepEqual((await paaFor(1, "home nurse pune")).map((q) => q.question), ["Q new?"]);
  assert.equal(fetched, 1);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][2], "k1");
});
