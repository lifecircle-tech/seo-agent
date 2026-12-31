// Run: npx tsx --test madhavi/services/agentTurn.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentHasTurn, agentTakesTurn, triageTurn } from "./agentTurn.rules";

test("the agent's turn: same person whatever the phone format, for 5 minutes", () => {
  agentTakesTurn("+91 98765 00001", 1000);
  assert.equal(agentHasTurn("919876500001", 2000), true);
  assert.equal(agentHasTurn("919876500002", 2000), false);
  assert.equal(agentHasTurn("919876500001", 1000 + 5 * 60000 + 1), false);
  agentTakesTurn("", 1000);
  assert.equal(agentHasTurn("", 1000), false);
});

test("one answer per message, and a person is still told", () => {
  const t = (x: any) => triageTurn({ channel: "wa_business", agentHasIt: true, aiFailed: false, textual: true, route: "AUTO_ANSWER", ...x });
  assert.equal(t({}), "leave");
  assert.equal(t({ route: "HUMAN" }), "quiet");
  assert.equal(t({ route: "CLOSE" }), "normal");
  assert.equal(t({ aiFailed: true }), "normal");
  assert.equal(t({ agentHasIt: false }), "normal");
  assert.equal(t({ channel: "app_chat" }), "normal");
});
