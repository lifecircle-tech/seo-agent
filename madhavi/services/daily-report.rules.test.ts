// npx tsx --test madhavi/services/daily-report.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { attentionLines, caseLines, type CaseReport } from "./daily-report.rules";

const report: CaseReport = {
  enabled: true, totals: { opened: 3, told: 2, finished: 1, reopened: 0, open: 2, overdue: 1, not_delivered: 0 },
  people: [{ user_id: 1, hp_unique_id: 501, name: "Mutyala", tickets: [
    { ticket_id: 10, about: "monthly payment", owner: "Accounts", days: 3, reply_by: "2027-01-02T11:00:00+05:30", late: true, next: "Accounts must answer now" },
    { ticket_id: 11, about: "leave", owner: "Asha", days: 0, reply_by: null, late: false, next: "Care Manager answers" }] }],
};
const run = (id: number, severity: string, topic = "payment", over = {}) => ({ hp_unique_id: id, caregiver_name: `CG ${id}`, topic, severity, summary: `${topic} text`, escalated: false, ...over });

test("tickets: totals and one line per person with owner, days, promised date and next step", () => {
  const l = caseLines(report);
  assert.match(l[0]!, /3 opened, 2 told, 1 finished/);
  const people = l.filter((x) => x.startsWith("• "));
  assert.equal(people.length, 1);
  assert.match(people[0]!, /Mutyala.*#10, Accounts, waiting 3 days, promised Sat,? 2 Jan :red_circle: late, next: Accounts must answer now; leave #11, Asha, waiting today, next/);
  assert.deepEqual(caseLines(null), []);
  assert.deepEqual(caseLines({ enabled: false }), []);
});

test("needs attention: the same person once, with the worst; high ones with a ticket are not repeated, critical ones are", () => {
  const l = attentionLines([run(7, "high", "duty_booking"), run(7, "critical", "health", { escalated: true }), run(501, "high")], report);
  assert.equal(l.length, 1);
  assert.match(l[0]!, /^• \[critical\] CG 7 \(duty booking, health\) - escalated, 2 conversations: health text/);
  assert.equal(attentionLines([run(501, "critical")], report).length, 1);
  assert.equal(attentionLines([run(501, "high")], null).length, 1, "tickets off: nobody is lost");
});
