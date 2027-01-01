// Google Ads failing (1 Jan 2027: discovery stopped there and saved nothing) → Search Console queries are still returned.
import { test } from "node:test";
import assert from "node:assert/strict";
import { google } from "googleapis";
import { discoverSiteKeywords } from "./server.js";

process.env.GBP_OAUTH_SITE = JSON.stringify({ refresh_token: "x" });
process.env.GSC_OAUTH_SITE = JSON.stringify({ client_email: "a@b.c", private_key: "x" });

const ads = (request: () => Promise<any>) => { (google.auth.OAuth2 as any).prototype.request = request; };
(google as any).searchconsole = () => ({
  searchanalytics: { query: async () => ({ data: { rows: [{ keys: ["home nurse pune", "https://lifecircle.in/pune/"], clicks: 3, impressions: 50, position: 8 }] } }) },
});
const run = () => discoverSiteKeywords("https://lifecircle.in/", [{ city: "Pune", services: ["nursing"] }]);

test("Google Ads refuses: the Search Console queries are kept", async () => {
  ads(async () => { throw Object.assign(new Error("invalid_grant"), { config: { headers: { Authorization: "secret" } } }); });
  const out = await run();
  assert.deepEqual(out.map((k) => [k.keyword, k.current_position]), [["home nurse pune", 8]]);
});

test("an idea without metrics does not lose the others", async () => {
  ads(async () => ({ data: { results: [{ text: "elder care pune" }, { text: "nurse pune", keywordIdeaMetrics: { avgMonthlySearches: "90" } }] } }));
  const words = (await run()).map((k) => k.keyword);
  for (const w of ["elder care pune", "nurse pune", "home nurse pune"]) assert.ok(words.includes(w), w);
});
