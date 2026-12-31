// Run: npx tsx --test MCPs/services/lc-support.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { ticketDate, ticketForAgent, ticketPayload, ticketStatus } from "./lc-support.rules";

const base = { user_id: 5, title: "t", description: "d" };

test("the amount and the leave dates are stored", () => {
  const p = (x: any) => { const r = ticketPayload({ ...base, ...x }); return [r.request_param1, r.request_param2]; };
  assert.deepEqual(p({ support_id: 7, amount: 5000 }), [5000, null]);
  assert.deepEqual(p({ support_id: 8, from_date: "2026-12-20", to_date: "08-01-2027" }), ["20-12-2026", "08-01-2027"]);
  assert.deepEqual(p({ support_id: 9, from_date: "2026-12-12" }), ["12-12-2026", null]);
  assert.deepEqual(p({ support_id: 2, amount: 5000 }), [null, null]);
  assert.equal(ticketDate("next week"), "next week");
});

test("only status 19 is closed", () => {
  assert.deepEqual([18, 19, 20, 21, null].map(ticketStatus), ["open", "closed", "in_progress", "unknown", "unknown"]);
});

test("a ticket read back: staff note shown, empty and 'null' values left out", () => {
  const t = ticketForAgent({ ...base, id: 1, support_type_id: 8, request_param1: null, request_param2: "null", comments: "", status: 20, created_on: "x" });
  assert.equal(t.status, "in_progress");
  for (const k of ["from", "to", "amount", "staff_note"]) assert.equal(k in t, false, k);
  const a = ticketForAgent({ id: 2, support_type_id: "7", request_param1: "5000", comments: "Not in the first week", status: 19 });
  assert.deepEqual([a.amount, a.staff_note, a.status], ["5000", "Not in the first week", "closed"]);
});
