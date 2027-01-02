import { test } from "node:test";
import assert from "node:assert/strict";
import dotenv from "dotenv";
import { codeFrom, explain, replaceSetting } from "./google-login.js";

test("codeFrom reads the pasted address and refuses a wrong one", () => {
  assert.equal(codeFrom(" http://localhost:3000/?state=s1&code=4%2F0Ab&scope=x ", "s1"), "4/0Ab");
  assert.throws(() => codeFrom("http://localhost:3000/?state=old&code=a", "s1"), /different sign-in/);
  assert.throws(() => codeFrom("http://localhost:3000/?error=access_denied", "s1"), /access_denied/);
  assert.throws(() => codeFrom("4/0Ab", "s1"), /full address/);
});

test("replaceSetting changes one line and keeps the rest, with Windows line ends", () => {
  const value = JSON.stringify({ refresh_token: "1//new$&x" });
  for (const eol of ["\n", "\r\n"]) {
    const text = ["A=1", 'GBP_OAUTH_SITE={"refresh_token":"old","access_token":"z"}', "B='two # x'", ""].join(eol);
    const out = replaceSetting(text, "GBP_OAUTH_SITE", value);
    assert.deepEqual(dotenv.parse(out), { A: "1", GBP_OAUTH_SITE: value, B: "two # x" });
    assert.equal(out.split(eol).length, 4);
    assert.equal(out.split(eol)[0], "A=1");
  }
});

test("replaceSetting refuses a missing, repeated or multi-line setting", () => {
  assert.throws(() => replaceSetting("A=1\n", "GBP_OAUTH_SITE", "{}"), /exactly one/);
  assert.throws(() => replaceSetting("GBP_OAUTH_SITE=1\nGBP_OAUTH_SITE=2\n", "GBP_OAUTH_SITE", "{}"), /exactly one/);
  assert.throws(() => replaceSetting("GBP_OAUTH_SITE='{\nX=1\n}'\nA=1\n", "GBP_OAUTH_SITE", "{}"), /safely/);
});

test("explain says when renewing helps and when it does not", () => {
  assert.match(explain({ response: { data: { error: "invalid_grant", error_description: "Token has been expired or revoked." } } }), /--renew/);
  assert.match(explain({ response: { data: { error: { message: "My Business API has not been used in project 1" } } } }), /switched off/);
});
