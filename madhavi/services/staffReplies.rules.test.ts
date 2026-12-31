// Run: npx tsx --test madhavi/services/staffReplies.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { withStaffReplies } from "./staffReplies.rules";

const m = (timestamp: string, sender: "madhavi" | "caregiver", message: string) => ({ timestamp, sender, message });

test("a staff reply is placed in time order and marked as staff's words", () => {
  const h = [m("2026-12-30T10:00:00.000Z", "caregiver", "Any update?"), m("2026-12-30T08:00:00.000Z", "caregiver", "Payment?")];
  const r = withStaffReplies(h, [{ timestamp: "2026-12-30T09:00:00.000Z", by: "Asha", text: "Paid today" }]);
  assert.deepEqual(r.map((x) => x.message), ["Any update?", "[Our staff member Asha wrote:] Paid today", "Payment?"]);
  assert.equal(r[1].sender, "madhavi");
});

test("no staff reply, an empty one or one already there changes nothing", () => {
  const h = [m("2026-12-30T10:00:00.000Z", "madhavi", "Hello")];
  assert.equal(withStaffReplies(h, []), h);
  assert.equal(withStaffReplies(h, [{ timestamp: "2026-12-30T09:00:00.000Z", by: null, text: "Hello" }, { timestamp: null, by: null, text: "x" }]), h);
});
