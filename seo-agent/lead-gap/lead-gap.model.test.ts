import { test } from "node:test";
import assert from "node:assert/strict";
import * as M from "./lead-gap.model.js";

type Call = { sql: string; params: unknown[] };
/** A fake pool: `answer(sql, params)` returns rows (array) or a result header; throw to simulate errors. */
function fakeDb(answer: (sql: string, params: unknown[]) => any) {
  const calls: Call[] = [];
  return {
    calls,
    db: {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return [answer(sql, params), []];
      },
    } as any,
  };
}
const missing = (code = "ER_BAD_FIELD_ERROR") => Object.assign(new Error(code), { code });

test("tagKeywords writes only changed rows and keeps manual values", async () => {
  const seo = fakeDb((sql) => {
    if (sql.startsWith("SELECT id, keyword")) {
      return [
        { id: "k1", keyword: "elder care pune", city: null, intent: null, intended_page_url: null, city_manual: 0, intent_manual: 0, page_manual: 0 },
        { id: "k2", keyword: "home nurse hyderabad", city: "Hyderabad", intent: "service", intended_page_url: null, city_manual: 0, intent_manual: 0, page_manual: 0 },
        { id: "k3", keyword: "attendant gurgaon", city: "Delhi", intent: "info", intended_page_url: "https://x.in/keep/", city_manual: 1, intent_manual: 1, page_manual: 1 },
      ];
    }
    if (sql.includes("FROM page_keywords")) return [{ keyword_id: "k1", url: "https://x.in/elder-care-pune/", impressions: 40 }];
    if (sql.startsWith("UPDATE")) return { affectedRows: 1 };
    return [];
  });
  const lc = fakeDb(() => [{ id: 7, name: "Pune" }]);
  M.useDbs(seo.db, lc.db);
  const n = await M.tagKeywords(1);
  assert.equal(n, 1, "k2 unchanged, k3 all manual");
  const upd = seo.calls.filter((c) => c.sql.startsWith("UPDATE"));
  assert.deepEqual(upd[0].params, ["Pune", "service", "https://x.in/elder-care-pune/", "k1"]);
});

test("tagKeywords returns -1 before the 006 SQL", async () => {
  const seo = fakeDb(() => {
    throw missing();
  });
  M.useDbs(seo.db, fakeDb(() => []).db);
  assert.equal(await M.tagKeywords(1), -1);
  assert.equal((await M.keywordCities(1)).size, 0);
  assert.equal(await M.latestFacts(1), null);
  assert.equal(await M.listMergeTasks(1), null);
});

test("syncTargetKeywords adds new targets and marks existing ones", async () => {
  const seo = fakeDb((sql) => {
    if (sql.includes("FROM keywords_config")) return [{ target_keywords: JSON.stringify(["Home Care Pune", "elder care", "home care pune"]) }];
    if (sql.includes("SELECT LOWER(keyword)")) return [{ keyword: "elder care", source: "discovered" }];
    if (sql.startsWith("UPDATE") || sql.startsWith("INSERT")) return { affectedRows: 1 };
    return [];
  });
  M.useDbs(seo.db, fakeDb(() => []).db);
  const r = await M.syncTargetKeywords(1);
  assert.deepEqual(r, { added: 1, marked: 1 });
  const ins = seo.calls.find((c) => c.sql.startsWith("INSERT IGNORE INTO keywords"));
  assert.equal(ins!.params[2], "home care pune");
});

test("leadGaps groups NCR and Hyderabad like the board", async () => {
  const lc = fakeDb((sql) => {
    if (sql.includes("FROM n_master_cities WHERE")) {
      return ["Hyderabad", "Secunderabad", "Pune", "Delhi", "Gurugram", "Noida", "Vizag"].map((name, i) => ({ id: i + 1, name }));
    }
    if (sql.includes("n_app_settings")) return [];
    if (sql.includes("FROM n_user")) return [
      { city: "Hyderabad", n: 280 },
      { city: "Pune", n: 28 },
      { city: "Noida", n: 84 },
    ];
    return [];
  });
  M.useDbs(fakeDb(() => []).db, lc.db);
  const gaps = (await M.leadGaps())!;
  const by = Object.fromEntries(gaps.map((g) => [g.key, g]));
  assert.equal(by.hyderabad.weight, 0.2);
  assert.equal(by.pune.weight, 0.8);
  assert.equal(by["delhi-ncr"].per_day, 3);
  assert.equal(by.vizag.weight, 1);
  const q = lc.calls.find((c) => c.sql.includes("FROM n_user"))!;
  assert.match(q.sql, /lead_status = 1/);
  assert.match(q.sql, /hp_unique_id/, "caregiver partner accounts left out");
});

test("leadGaps is null (ranking unchanged) when lifecirclefamily can't be read", async () => {
  M.useDbs(fakeDb(() => []).db, fakeDb(() => {
    throw new Error("ECONNREFUSED");
  }).db);
  assert.equal(await M.leadGaps(), null);
});

test("urlEvents collects every change type and survives missing tables", async () => {
  const seo = fakeDb((sql) => {
    if (sql.includes("FROM approvals")) {
      return [{ type: "canonical", status: "pending", at: "2026-12-01", url: "https://x.in/a/", competing: '["https://x.in/b/"]' }];
    }
    if (sql.includes("FROM page_content")) return [{ url: "https://x.in/c/", at: "2026-12-20" }];
    if (sql.includes("FROM change_impact")) throw missing("ER_NO_SUCH_TABLE");
    if (sql.includes("FROM merge_tasks")) return [{ from_url: "https://x.in/d/", to_url: "https://x.in/e/", status: "done", at: new Date() }];
    return [];
  });
  M.useDbs(seo.db, fakeDb(() => []).db);
  const blocks = await M.getUrlChangeBlocks(1);
  assert.deepEqual([...blocks.keys()].sort(), ["https://x.in/a", "https://x.in/b", "https://x.in/c", "https://x.in/d", "https://x.in/e"]);
  assert.match(blocks.get("https://x.in/e")!, /merge/);
});

test("saveFacts adds a version, never overwrites", async () => {
  let max = 2;
  const seo = fakeDb((sql) => {
    if (sql.includes("MAX(version)")) return [{ v: max }];
    if (sql.startsWith("INSERT INTO brand_facts")) return { affectedRows: 1 };
    return [];
  });
  M.useDbs(seo.db, fakeDb(() => []).db);
  const v = await M.saveFacts(1, { brand_name: "Life Circle", founded_year: null, caregivers_trained: null, cities: [{ name: "Pune", prices: [] }], services: [], other_facts: [] }, "42", "first");
  assert.equal(v, 3);
  assert.ok(!seo.calls.some((c) => /UPDATE brand_facts/.test(c.sql)));
  max = 0;
});

test("setKeywordTags: a value is manual; auto hands it back and re-tags", async () => {
  const seo = fakeDb((sql) => {
    if (sql.startsWith("UPDATE keywords SET")) return { affectedRows: 1 };
    if (sql.startsWith("SELECT site_id, keyword")) return [{ site_id: 1, keyword: "elder care pune" }];
    if (sql.startsWith("SELECT id, keyword")) return [];
    return [];
  });
  M.useDbs(seo.db, fakeDb(() => []).db);
  await M.setKeywordTags("k1", { city: "Pune", intent: "service" });
  assert.match(seo.calls[0].sql, /city = \?, city_manual = 1, intent = \?, intent_manual = 1/);
  await M.setKeywordTags("k1", { auto: ["city"] });
  assert.match(seo.calls.at(-3)!.sql, /city_manual = 0/);
  await assert.rejects(M.setKeywordTags("k1", { intent: "shopping" }));
});
