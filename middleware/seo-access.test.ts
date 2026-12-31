import { test } from "node:test";
import assert from "node:assert/strict";
import { grants, hasForm, useDb, SEO_APPROVE, SEO_ACCESS } from "./seo-access.js";

test("grants: equal or parent path; approve is not under the dashboard form", () => {
  assert.equal(grants(["/digital-marketing/seo-dashboard"], SEO_ACCESS), true);
  assert.equal(grants(["/digital-marketing/seo-dashboard"], SEO_APPROVE), false);
  assert.equal(grants(["/digital-marketing/seo-approve"], SEO_APPROVE), true);
  assert.equal(grants(["/digital-marketing"], SEO_APPROVE), true);
  assert.equal(grants([], SEO_ACCESS), false);
});

test("hasForm: ADMIN always, employees by role, failures refuse", async () => {
  let calls = 0;
  useDb({
    async query(sql: string) {
      calls += 1;
      if (/life_emp_details/.test(sql)) return [[{ resource: "/web/digital-marketing/seo-dashboard" }, { resource: "digital-marketing/seo-approve" }], []] as any;
      if (/n_emp_details/.test(sql)) return [[{ resource: "/digital-marketing/seo-dashboard" }], []] as any;
      return [[], []] as any;
    },
  } as any);
  assert.equal(await hasForm({ userId: 1, type: "ADMIN" }, SEO_APPROVE), true);
  assert.equal(await hasForm({ userId: 2, type: "LIFE_EMPLOYEE" }, SEO_APPROVE), true);
  assert.equal(await hasForm({ userId: 3, type: "EMPLOYEE" }, SEO_APPROVE), false);
  assert.equal(await hasForm({ userId: 3, type: "EMPLOYEE" }, SEO_ACCESS), true);
  assert.equal(calls, 2); // second EMPLOYEE check came from the 60 s cache
  assert.equal(await hasForm({ userId: 4, type: "CLIENT" }, SEO_ACCESS), false);
  assert.equal(await hasForm(null, SEO_ACCESS), false);

  useDb({ async query() { throw new Error("db down"); } } as any);
  assert.equal(await hasForm({ userId: 5, type: "EMPLOYEE" }, SEO_ACCESS), false);
});
