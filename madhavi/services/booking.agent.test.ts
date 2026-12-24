// Run: npx tsx --test madhavi/services/booking.agent.test.ts
// The tool loop with a scripted model and fake tools: no API call, no server call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runBookingTurn, type ToolOutcome } from "./booking.agent";

const usage = { input_tokens: 100, output_tokens: 20 };
const msg = (stop_reason: string, content: any[]) => ({ model: "claude-opus-5-5", stop_reason, usage, content });
const text = (t: string) => ({ type: "text", text: t });
const call = (id: string, name: string, input: any = {}) => ({ type: "tool_use", id, name, input });
const CARD = { type: "booking_draft", v: 1, serviceCityId: 101 };

function script(responses: any[]) {
  const seen: any[] = [];
  return {
    seen,
    create: async (params: any) => {
      seen.push(JSON.parse(JSON.stringify(params)));
      const r = responses.shift();
      if (!r) throw new Error("no more scripted responses");
      return r;
    },
  };
}
const tools = (log: string[], cardFor: (input: any) => ToolOutcome["card"] = () => ({ card: CARD, text: "Night nurse in Hyderabad" })) =>
  async (name: string, input: any, userId: number): Promise<ToolOutcome> => {
    log.push(`${name}:${userId}`);
    if (name === "propose_booking") {
      const card = cardFor(input);
      return { content: JSON.stringify(card ? { ok: true } : { ok: false, problems: [{ field: "start_date" }] }), card };
    }
    return { content: "{}" };
  };
const base = { userId: 2452, conversationRef: "7", transcript: [], userMessage: "[Today: …]\nI need a night nurse for my mother from Monday" };

test("tools run for the app login's user, the card from propose_booking comes back with the reply", async () => {
  const m = script([
    msg("tool_use", [call("a", "my_seniors_and_addresses"), call("b", "list_cities")]),
    msg("tool_use", [text("Checking."), call("c", "propose_booking", { start_date: "2026-12-28" })]),
    msg("end_turn", [text("Here are the details. Tap Review & book to send it.")]),
  ]);
  const log: string[] = [];
  let rounds = 0;
  const r = await runBookingTurn({ ...base, create: m.create, runTool: tools(log), onRound: async () => { rounds++; } });
  assert.equal(r.kind, "reply");
  assert.deepEqual(log, ["my_seniors_and_addresses:2452", "list_cities:2452", "propose_booking:2452"]);
  if (r.kind === "reply") {
    assert.deepEqual(r.card, CARD);
    assert.equal(r.cardText, "Night nurse in Hyderabad");
    assert.equal(r.text, "Here are the details. Tap Review & book to send it.");
  }
  assert.equal(rounds, 3, "typing refreshed before each model call");
  assert.deepEqual(r.usage, { input_tokens: 300, output_tokens: 60 });
  // the loop appends: assistant turn unchanged, then the tool results, ids matched
  const last = m.seen[2].messages;
  assert.equal(last.length, 5);
  assert.deepEqual(last[3].content.map((b: any) => b.type), ["text", "tool_use"]);
  assert.deepEqual(last[4].content.map((b: any) => [b.type, b.tool_use_id]), [["tool_result", "c"]]);
  // request shape: cached system prompt, strict tools, no forced tool choice, no thinking switch-off
  const p = m.seen[0];
  assert.equal(p.system[0].cache_control.type, "ephemeral");
  assert.equal(p.cache_control.type, "ephemeral");
  assert.equal(p.tool_choice, undefined);
  assert.equal(p.thinking, undefined);
  assert.ok(p.tools.every((t: any) => t.strict === true));
});

test("a later failed check takes the card away", async () => {
  const m = script([
    msg("tool_use", [call("a", "propose_booking", { start_date: "2026-12-28" })]),
    msg("tool_use", [call("b", "propose_booking", { start_date: "2027-03-01" })]),
    msg("end_turn", [text("That date is too far out. Which date in the next 30 days?")]),
  ]);
  const r = await runBookingTurn({ ...base, create: m.create, runTool: tools([], (i) => (i.start_date === "2026-12-28" ? { card: CARD, text: "x" } : null)) });
  assert.equal(r.kind, "reply");
  if (r.kind === "reply") assert.equal(r.card, null);
});

test("hand_off_to_team wins over other calls in the turn, with Madhavi's words and the summary", async () => {
  const m = script([msg("tool_use", [text("Our team will call you to help."), call("a", "list_cities"), call("b", "hand_off_to_team", { reason: "price_or_discount", summary: "Wants 10% off a live-in caregiver" })])]);
  const log: string[] = [];
  const r = await runBookingTurn({ ...base, create: m.create, runTool: tools(log) });
  assert.deepEqual(log, [], "no tool runs once it hands off");
  assert.deepEqual(r.kind === "handoff" && [r.reason, r.summary, r.text], ["price_or_discount", "Wants 10% off a live-in caregiver", "Our team will call you to help."]);
});

test("stop_booking: other_topic carries no reply (normal triage answers); not ready keeps her words", async () => {
  let r = await runBookingTurn({ ...base, create: script([msg("tool_use", [text("Sure!"), call("a", "stop_booking", { reason: "other_topic" })])]).create, runTool: tools([]) });
  assert.deepEqual(r.kind === "stop" && [r.reason, r.text], ["other_topic", null]);
  r = await runBookingTurn({ ...base, create: script([msg("tool_use", [text("No problem, just tell me when."), call("a", "stop_booking", { reason: "client_not_ready" })])]).create, runTool: tools([]) });
  assert.deepEqual(r.kind === "stop" && [r.reason, r.text], ["client_not_ready", "No problem, just tell me when."]);
});

test("refusal, a cut-off reply and a loop that never ends go to a person", async () => {
  let r = await runBookingTurn({ ...base, create: script([msg("refusal", [])]).create, runTool: tools([]) });
  assert.deepEqual(r.kind === "handoff" && r.reason, "refusal");
  r = await runBookingTurn({ ...base, create: script([msg("max_tokens", [text("Hi")])]).create, runTool: tools([]) });
  assert.deepEqual(r.kind === "handoff" && r.reason, "cut_off");
  const forever = Array.from({ length: 10 }, (_, i) => msg("tool_use", [call(`t${i}`, "list_cities")]));
  const log: string[] = [];
  r = await runBookingTurn({ ...base, create: script(forever).create, runTool: tools(log) });
  assert.deepEqual(r.kind === "handoff" && r.reason, "too_many_steps");
  assert.equal(log.length, 6);
});

test("the model being unreachable throws to the caller (which hands the chat to a person)", async () => {
  await assert.rejects(runBookingTurn({ ...base, create: async () => { throw Object.assign(new Error("overloaded"), { status: 529 }); } }));
});

test("a service request card comes from propose_service_request; the switches reach the tools", async () => {
  const REQ = { type: "service_draft", v: 1, serviceCityId: 103, what: "Wheelchair" };
  const seenAllow: any[] = [];
  const m = script([
    msg("tool_use", [call("a", "propose_service_request", { what: "Wheelchair" })]),
    msg("end_turn", [text("Here is your wheelchair request. Tap Review & send.")]),
  ]);
  const r = await runBookingTurn({
    ...base, create: m.create, allow: { booking: false, requests: true },
    runTool: async (name, input, userId, allow) => {
      seenAllow.push(allow);
      return { content: "{\"ok\":true}", card: name === "propose_service_request" ? { card: REQ, text: "Wheelchair in Hyderabad" } : null };
    },
  });
  assert.equal(r.kind, "reply");
  assert.deepEqual(r.kind === "reply" && r.card, REQ);
  assert.deepEqual(seenAllow, [{ booking: false, requests: true }]);
  assert.ok(m.seen[0].tools.some((t: any) => t.name === "propose_service_request"));
});

test("runBookingTool: a switched-off kind of draft is refused without calling the server", async () => {
  const { runBookingTool } = await import("./booking.agent");
  const off = await runBookingTool("propose_service_request", { what: "x" }, 2452, { booking: true, requests: false });
  assert.equal(off.isError, true);
  assert.match(off.content, /not available/);
  const offB = await runBookingTool("propose_booking", {}, 2452, { booking: false, requests: true });
  assert.equal(offB.isError, true);
});
