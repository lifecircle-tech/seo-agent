// Run: npx tsx --test madhavi/services/regAgent.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  regAgentOn, splitPending, inboundKind, describeForModel, earlierTurns, transcriptMessages, allowedMediaIds, fillFromPhoto,
  safeRegReply, inQuietHours, voiceLine, handoffLine, noticeText, FROM_PHOTO, type WaMessage,
} from "./regAgent.rules";
import { runRegTurn, runRegTool, regSetup, REG_TOOLS, REG_SYSTEM, FAST_TOOLS, type RegTurnContext } from "./regAgent.agent";
import { AGREE_TEXT } from "./regAgent.rules";
import { systemNote } from "./regAgent.service";

const msg = (o: Partial<WaMessage>): WaMessage => ({ wamid: "w", direction: "inbound", type: "text", text: "", timestamp: "", media: null, ...o });

test("regAgentOn: only '1'", () => {
  assert.equal(regAgentOn("1"), true);
  for (const v of [undefined, "", "0", "true", "on"]) assert.equal(regAgentOn(v), false);
});

test("splitPending: caregiver messages after our last reply, oldest first", () => {
  const newestFirst = [
    msg({ wamid: "c3", text: "c3" }), msg({ wamid: "c2", text: "c2" }),
    msg({ wamid: "b1", direction: "outbound", text: "bot" }), msg({ wamid: "c1", text: "c1" }),
  ];
  const { earlier, pending } = splitPending(newestFirst);
  assert.deepEqual(pending.map((m) => m.wamid), ["c2", "c3"]);
  assert.deepEqual(earlier.map((m) => m.wamid), ["c1", "b1"]);
  assert.deepEqual(splitPending([msg({ direction: "outbound" })]).pending, []);
});

test("inboundKind + describeForModel: media id, location pin, voice", () => {
  const img = msg({ type: "image", text: "[image] my aadhaar", media: { media_id: "123", mime_type: "image/jpeg" } });
  assert.equal(inboundKind(img), "MEDIA");
  assert.equal(describeForModel(img), "[image media_id=123 image/jpeg] my aadhaar");
  const loc = msg({ type: "location", raw: { location: { latitude: 17.4, longitude: 78.5, name: "Ameerpet" } } });
  assert.equal(inboundKind(loc), "LOCATION");
  assert.match(describeForModel(loc), /lat=17.4 long=78.5 place="Ameerpet"/);
  assert.equal(inboundKind(msg({ type: "audio" })), "VOICE");
  assert.equal(inboundKind(msg({ type: "sticker", media: { media_id: "9", mime_type: null } })), "TEXT");
});

test("earlierTurns: media ids are not repeated from older messages; ours are assistant", () => {
  const t = earlierTurns([
    msg({ type: "image", text: "[image]", media: { media_id: "1", mime_type: "image/png" } }),
    msg({ direction: "outbound", text: "Thanks" }),
  ]);
  assert.equal(t[0].role, "user");
  assert.doesNotMatch(t[0].text, /media_id/);
  assert.equal(t[1].role, "assistant");
});

test("transcriptMessages: starts with user, merges same-role turns", () => {
  const out = transcriptMessages([{ role: "assistant", text: "hi" }, { role: "user", text: "a" }, { role: "user", text: "b" }], "c");
  assert.deepEqual(out, [{ role: "user", content: "a\nb\nc" }]);
});

test("allowedMediaIds: only inbound photos and documents", () => {
  const ids = allowedMediaIds([
    msg({ type: "image", media: { media_id: "a", mime_type: null } }),
    msg({ type: "document", media: { media_id: "b", mime_type: null } }),
    msg({ type: "image", direction: "outbound", media: { media_id: "c", mime_type: null } }),
    msg({ type: "audio", media: { media_id: "d", mime_type: null } }),
  ]);
  assert.deepEqual([...ids].sort(), ["a", "b"]);
});

test("fillFromPhoto: replaces FROM_PHOTO from memory, reports what is missing", () => {
  const r = fillFromPhoto({ name: "Lakshmi", aadhaar: FROM_PHOTO }, { aadhaar: "234567890124" });
  assert.equal(r.value.aadhaar, "234567890124");
  assert.deepEqual(r.missing, []);
  const m = fillFromPhoto({ account_number: FROM_PHOTO, ifsc: "SBIN0001234" }, {});
  assert.deepEqual(m.missing, ["account_number"]);
  assert.equal(m.value.ifsc, "SBIN0001234");
});

test("safeRegReply: no links, contractor words, length cap", () => {
  assert.equal(safeRegReply("Open https://x.y/abc now"), "Open  now");
  assert.equal(safeRegReply("Your salary depends on city"), "Your payment depends on city");
  assert.equal(safeRegReply("You are not an employee"), "You are not an care professional");
  assert.equal(safeRegReply("   "), null);
  assert.equal(safeRegReply("x".repeat(1200))!.length, 1000);
});

test("inQuietHours: 21:00–08:00 IST", () => {
  assert.equal(inQuietHours(new Date("2026-12-26T16:00:00Z")), true); // 21:30 IST
  assert.equal(inQuietHours(new Date("2026-12-26T02:00:00Z")), true); // 07:30 IST
  assert.equal(inQuietHours(new Date("2026-12-26T06:00:00Z")), false); // 11:30 IST
});

test("fixed lines fall back to English; notice carries the privacy link", () => {
  assert.match(voiceLine("te"), /టైప్/);
  assert.equal(voiceLine("fr"), voiceLine("en"));
  assert.match(handoffLine(null), /team/);
  assert.match(noticeText("https://lc.example/privacy"), /Privacy notice: https:\/\/lc.example\/privacy/);
});

test("tools and prompt: strict tools are valid, prompt has no salary wording", () => {
  for (const t of REG_TOOLS as any[]) {
    if (t.strict) assert.equal(t.input_schema.additionalProperties, false, t.name);
  }
  assert.doesNotMatch(REG_SYSTEM.replace(/Never say salary, job, employee or employer/, ""), /\bsalary\b/i);
});

test("systemNote: checklist, next, lead facts, cg_message", () => {
  const n = systemNote({
    mode: "REGISTER", is_new: true, lead_facts: { years_experience: 3 }, cg_message: "You can apply again from 2027-01-10.",
    snapshot: { next: "PHOTO", pct_complete: 40, first_name: "Lakshmi", items: [
      { key: "AADHAAR_FRONT", required: true, done: true }, { key: "PHOTO", required: true, done: false }, { key: "PAN", required: false, skipped: true },
    ] },
  }, "te");
  assert.match(n, /done=\[AADHAAR_FRONT\]/);
  assert.match(n, /still needed=\[PHOTO\]/);
  assert.match(n, /skipped=\[PAN\]/);
  assert.match(n, /next=PHOTO/);
  assert.match(n, /years_experience/);
  assert.match(n, /cg_message/);
  assert.match(n, /language te/);
});

const ctx = (over: Partial<RegTurnContext> = {}): RegTurnContext => ({
  conversationId: 7, allowedMedia: new Set(["m1"]), download: async () => ({ data: Buffer.from("x"), mime_type: "image/jpeg" }),
  prefill: {}, lang: "en", latestWamid: "w1", ...over,
});

test("runRegTool: media must be from this chat; FROM_PHOTO needs a remembered value", async () => {
  const c = ctx();
  const r1 = await runRegTool("check_document", { media_id: "other", doc_type: "AADHAAR_FRONT" }, c);
  assert.equal(r1.isError, true);
  const r2 = await runRegTool("create_profile", { name: "A", dob: "1990-01-01", genderid: 2, aadhaar: FROM_PHOTO }, c);
  assert.equal(r2.isError, true);
  assert.match(r2.content, /Aadhaar front photo again/);
  const r3 = await runRegTool("set_language", { lang: "kn" }, c);
  assert.equal(r3.isError, undefined);
  assert.equal(c.lang, "kn");
});

const noRecord = async () => true; // tests never write AI usage rows
const reply = (content: any[], stop = "end_turn") => ({ content, stop_reason: stop, usage: { input_tokens: 10, output_tokens: 5 }, model: "m" }) as any;

test("runRegTurn: tool loop then reply; hand-off wins; refusal hands off", async () => {
  let calls = 0;
  const create = async () => (++calls === 1
    ? reply([{ type: "tool_use", id: "t1", name: "get_checklist", input: {} }], "tool_use")
    : reply([{ type: "text", text: "Please send your Aadhaar front photo." }]));
  const seen: string[] = [];
  const r = await runRegTurn({ record: noRecord, ctx: ctx(), transcript: [], userMessage: "[note]\nhi", create, runTool: async (n) => { seen.push(n); return { content: "{}" }; } });
  assert.equal(r.kind, "reply");
  assert.deepEqual(seen, ["get_checklist"]);
  if (r.kind === "reply") assert.match(r.text!, /Aadhaar/);

  const h = await runRegTurn({ record: noRecord, ctx: ctx(), transcript: [], userMessage: "x", create: async () => reply([
    { type: "text", text: "A person will reply soon." },
    { type: "tool_use", id: "a", name: "save_fields", input: {} },
    { type: "tool_use", id: "b", name: "hand_off_to_team", input: { reason: "ASKED_PERSON", note: "wants a call" } },
  ], "tool_use"), runTool: async () => { throw new Error("must not run"); } });
  assert.equal(h.kind, "handoff");

  const f = await runRegTurn({ record: noRecord, ctx: ctx(), transcript: [], userMessage: "x", create: async () => reply([], "refusal") });
  assert.equal(f.kind, "handoff");
});

import { nudgeText, pickTemplate } from "./regAgent.rules";

test("nudgeText: language, first name, no name", () => {
  assert.equal(nudgeText("RESUME", "en", "Lakshmi"), "Hi Lakshmi, your LifeCircle registration is waiting for you. Reply here and I'll help you finish it in a few minutes.");
  assert.match(nudgeText("AGREEMENT", "hi", null), /^नमस्ते, खुशखबरी/);
  assert.match(nudgeText("DOC_FIX", "fr", "<b>x</b>1"), /^Hi bxb, /);
});

test("pickTemplate: caregiver's language, then English, only approved + supported", () => {
  const t = [
    { name: "reg_resume", language: "en", status: "APPROVED", supported: true },
    { name: "reg_resume", language: "te", status: "APPROVED", supported: true },
    { name: "reg_resume", language: "hi", status: "PENDING", supported: true },
    { name: "reg_doc", language: "en_US", status: "APPROVED", supported: true },
  ];
  assert.equal(pickTemplate(t, "reg_resume", "te"), "te");
  assert.equal(pickTemplate(t, "reg_resume", "hi"), "en");
  assert.equal(pickTemplate(t, "reg_doc", "kn"), "en_US");
  assert.equal(pickTemplate(t, "missing", "en"), null);
});

test("pay: the agent says pay is fixed at approval and never quotes it", () => {
  assert.match(REG_SYSTEM, /fixed at the time of their approval/);
  assert.match(REG_SYSTEM, /Never quote, estimate or note down an amount/);
  assert.doesNotMatch(REG_SYSTEM, /₹/);
});

import { isStopWord, stoppedLine } from "./regAgent.rules";
test("STOP: only the bare word stops reminders", () => {
  for (const t of ["STOP", " stop. ", "Unsubscribe", "stop reminders"]) assert.equal(isStopWord(t), true, t);
  for (const t of ["don't stop", "stop the job?", "", null]) assert.equal(isStopWord(t as any), false, String(t));
  assert.match(stoppedLine("ta"), /நினைவூட்டல்கள்/);
});

test("fast verification: prompt + tools swap the passbook for DigiLocker / PAN lookup / penny drop", () => {
  const classic = regSetup(false);
  assert.equal(classic.systemText, REG_SYSTEM);
  assert.ok(classic.tools.some((t) => t.name === "save_bank"));
  assert.ok(!classic.tools.some((t) => t.name === "verify_bank"));
  const fast = regSetup(true);
  const names = fast.tools.map((t) => t.name);
  for (const n of ["agree_to_checks", "send_digilocker_link", "check_digilocker", "digilocker_did_not_work", "find_pan", "confirm_pan", "verify_bank"]) assert.ok(names.includes(n), n);
  assert.ok(!names.includes("save_bank"), "typed + penny drop replaces the passbook save");
  assert.ok(fast.systemText.includes(AGREE_TEXT));
  assert.equal(new Set(names).size, names.length, "no duplicate tool names");
  assert.ok(!/salary|employee/i.test(AGREE_TEXT));
  for (const t of FAST_TOOLS) assert.equal(t.strict, true, t.name);
});

test("fast tools: confirm_pan needs an answer before calling the backend", async () => {
  const c = ctx();
  const out = await runRegTool("confirm_pan", { yes: null, pan: null }, c);
  assert.equal(out.isError, true);
});

import { hasContactCode, relayLine } from "./regAgent.rules";

test("contact confirmation: add_contact replaces add_reference only when contacts are on", () => {
  const names = (t: { name: string }[]) => t.map((x) => x.name);
  const off = regSetup(true);
  assert.ok(names(off.tools).includes("add_reference"));
  assert.ok(!names(off.tools).includes("add_contact"));
  const on = regSetup(true, true);
  assert.ok(!names(on.tools).includes("add_reference"));
  assert.ok(!names(on.tools).includes("save_bank"));
  assert.ok(names(on.tools).includes("add_contact") && names(on.tools).includes("confirm_contact_code"));
  assert.match(on.systemText, /Reference and family confirmation is ON/);
  const classicOn = regSetup(false, true);
  assert.ok(names(classicOn.tools).includes("save_bank"), "classic flow keeps the passbook step");
  assert.equal(new Set(names(on.tools)).size, on.tools.length, "no duplicate tool names");
});

test("contact codes and relay lines", () => {
  assert.ok(hasContactCode("CONFIRM LC-4821"));
  assert.ok(hasContactCode("lc4821"));
  assert.ok(!hasContactCode("my pin is 482100"));
  assert.match(relayLine("en", "Ravi"), /Ravi/);
  assert.match(relayLine("xx", ""), /them/);
});

test("add_contact queues the forward message and hides the code from the model", async () => {
  const backend = await import("./regAgent.backend");
  const orig = backend.regApi.addContact;
  (backend.regApi as any).addContact = async () => ({ ok: true, status: 200, data: { ok: true, contact_id: 5, code: "LC-1111", forward_text: "Hi, tap https://wa.me/91x?text=CONFIRM%20LC-1111", calls_now: false } });
  try {
    const ctx = { conversationId: 1 } as unknown as RegTurnContext;
    const out: any = await runRegTool("add_contact", { kind: "REFERENCE", name: "Ravi", phone: "9876543210", relation: "neighbour", uses_whatsapp: "YES", works_at_lc: false }, ctx);
    const text = JSON.stringify(out);
    assert.ok(!text.includes("LC-1111"), "code never shown to the model");
    assert.equal(ctx.forwardMessages?.length, 1);
    assert.match(ctx.forwardMessages![0], /LC-1111/);
  } finally {
    (backend.regApi as any).addContact = orig;
  }
});

// D23 freelancer Pool
test("nudgeText POOL_INVITE: work line added, digits and rupee removed, no pay", () => {
  const t = nudgeText("POOL_INVITE", "en", "Rekha", "Live-in elder care in Kondapur ₹18000 from 5 Jan");
  assert.match(t, /^Hi Rekha, there is caregiving work near you \(Live-in elder care in Kondapur from Jan\)\./);
  assert.doesNotMatch(t, /\d|₹/);
  assert.equal(nudgeText("POOL_INVITE", "hi", null).includes("{a}"), false);
  assert.match(nudgeText("POOL_CHECK", "te", "Rekha"), /Rekha/);
});

test("regSetup: Pool tools and prompt only when pool is on", () => {
  const off = regSetup(false, false, false);
  assert.equal(off.tools.some((t) => t.name === "join_pool"), false);
  assert.doesNotMatch(off.systemText, /The Pool is ON/);
  const on = regSetup(false, false, true);
  for (const n of ["pool_cities", "join_pool", "start_full_registration", "decline_invite", "pool_check_answer"]) {
    assert.ok(on.tools.some((t) => t.name === n), n);
  }
  assert.match(on.systemText, /ONLY when they hesitate on documents/);
});

// ── Step 9: app chat ─────────────────────────────────────────────────────────────
import { appChatToWa, chatAttachmentId, regAppChatOn } from "./regAgent.rules";

test("appChatToWa: newest first, photos get chat:<id>, marker-only body becomes no caption", () => {
  const wa = appChatToWa([
    { id: 1, direction: "inbound", body: "hi" },
    { id: 2, direction: "outbound", body: "Send your Aadhaar front" },
    { id: 3, direction: "inbound", body: "[Photo]", attachment: { id: 40, kind: "IMAGE", mime: "image/jpeg" } },
    { id: 4, direction: "inbound", body: "back side", attachment: { id: 41, kind: "PDF", mime: "application/pdf" } },
  ]);
  assert.deepEqual(wa.map((m) => m.wamid), ["app:4", "app:3", "app:2", "app:1"]);
  const { earlier, pending } = splitPending(wa);
  assert.deepEqual(pending.map((m) => m.wamid), ["app:3", "app:4"]);
  assert.equal(earlier.length, 2);
  assert.equal(describeForModel(pending[0]), "[image media_id=chat:40 image/jpeg]");
  assert.equal(describeForModel(pending[1]), "[document media_id=chat:41 application/pdf] back side");
  assert.deepEqual([...allowedMediaIds(wa)].sort(), ["chat:40", "chat:41"]);
});

test("chatAttachmentId: only chat:<digits>", () => {
  assert.equal(chatAttachmentId("chat:12"), 12);
  for (const v of ["12", "chat:", "chat:1a", "wa:12", "chat:12/../x"]) assert.equal(chatAttachmentId(v), null);
});

test("regAppChatOn: only '1'", () => {
  assert.equal(regAppChatOn("1"), true);
  for (const v of [undefined, "", "0", "true"]) assert.equal(regAppChatOn(v), false);
});

test("app chat: send_to_support offered only in app chat and ends the turn", async () => {
  assert.equal(regSetup(false).tools.some((t) => t.name === "send_to_support"), false);
  const on = regSetup(false, false, false, true);
  assert.equal(on.tools.some((t) => t.name === "send_to_support"), true);
  assert.match(on.systemText, /partner app/);
  const create = async () => reply([{ type: "tool_use", id: "s", name: "send_to_support", input: { topic: "payment question" } }], "tool_use");
  const r = await runRegTurn({ record: noRecord, ctx: ctx(), transcript: [], userMessage: "when is my payment", create, appChat: true,
    runTool: async () => { throw new Error("must not run"); } });
  assert.equal(r.kind, "support");
  if (r.kind === "support") assert.equal(r.topic, "payment question");
});
