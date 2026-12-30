import { test } from "node:test";
import assert from "node:assert/strict";
import { choosePack, insightPackFor, useDb, NO_PACK, type PackRow } from "./insights.js";

const row = (city_id: number, city_name: string, cond: string, match_words = "", prompt_text = `${city_name}/${cond}`): PackRow =>
  ({ city_id, city_name, cond, match_words, prompt_text });
const rows: PackRow[] = [
  row(0, "India", "all"),
  row(0, "India", "dementia", "dementia|alzheimer"),
  row(0, "India", "stroke", "stroke|paralysis"),
  row(5, "Pune", "all"),
  row(5, "Pune", "dementia", "dementia|alzheimer"),
];

test("city + condition wins", () => {
  assert.equal(choosePack(rows, "dementia care at home pune", "Pune")?.prompt_text, "Pune/dementia");
});
test("city without that condition falls back to city all", () => {
  assert.equal(choosePack(rows, "stroke care pune", "Pune")?.prompt_text, "Pune/all");
});
test("no city → India + condition, else India all", () => {
  assert.equal(choosePack(rows, "paralysis care at home", null)?.prompt_text, "India/stroke");
  assert.equal(choosePack(rows, "home nursing", null)?.prompt_text, "India/all");
  assert.equal(choosePack(rows, "home nursing", "Mysore")?.prompt_text, "India/all");
});
test("condition named first wins; words match on word starts only", () => {
  assert.equal(choosePack(rows, "stroke and dementia", null)?.prompt_text, "India/stroke");
  assert.equal(choosePack(rows, "backstroke swimming", null)?.prompt_text, "India/all");
  assert.equal(choosePack(rows, "Alzheimer's day care", null)?.prompt_text, "India/dementia");
});
test("insightPackFor never throws and falls back to NO_PACK", async () => {
  useDb({ query: async () => { throw Object.assign(new Error("x"), { code: "ER_NO_SUCH_TABLE" }); } } as any);
  assert.equal(await insightPackFor(["/dementia-care-pune/"], "Pune"), NO_PACK);
  useDb({ query: async () => [rows.map((r) => ({ ...r, city_id: String(r.city_id) }))] } as any);
  assert.equal(await insightPackFor(["/dementia-care-pune/"], "Pune"), "Pune/dementia");
});
