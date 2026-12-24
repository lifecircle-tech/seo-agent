// Run: npx tsx --test madhavi/services/lc-agent-log.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentLabel,
  buildOverview,
  chatAgent,
  conversationsCsv,
  csvCell,
  deliveryByWamid,
  deliveryOf,
  finalDelivery,
  istDays,
  median,
  parseOverviewRange,
  topicOptions,
  windowClosesAt,
  agentOptions,
  applyFilters,
  byTime,
  likePattern,
  parseConversationKey,
  parseLogFilters,
  phoneKey,
  runNote,
  sortConversations,
  summarize,
  triageConversations,
  triageItemMessages,
  waConversations,
  type CandidateAttribution,
  type LogFilters,
  type RunAttribution,
  type TriageConvRow,
  type WaChatRow,
} from "./lc-agent-log.rules";

const NOW = new Date("2026-12-22T06:30:00Z"); // 12:00 IST

const wa = (over: Partial<WaChatRow> = {}): WaChatRow => ({
  chat_id: "919876543210",
  phone: "+919876543210",
  profile_name: "Saloni",
  messages: 4,
  from_person: 2,
  from_agent: 2,
  failed: 0,
  last_at: new Date("2026-12-21T10:00:00Z"),
  last_id: 50,
  last_state: "outbound:accepted",
  last_out_wamid: "wamid.LAST",
  text_hit: 0,
  ...over,
});

const triage = (over: Partial<TriageConvRow> = {}): TriageConvRow => ({
  channel: "wa_business",
  conversation_ref: "31",
  phone: "+919441354242",
  sender_type: "client",
  sender_ref: "27802",
  name: "Manoj",
  messages: 3,
  from_agent: 1,
  failed: 0,
  handed_off: 1,
  last_at: new Date("2026-12-20T05:00:00Z"),
  last_id: 9,
  last_state: "agent:handed_off",
  topic: "money_dispute",
  severity_rank: 3,
  text_hit: 0,
  ...over,
});

const filters = (over: Partial<LogFilters> = {}): LogFilters => ({ from: "2026-12-16", limit: 50, offset: 0, ...over });

test("filters: from defaults to the last 7 IST days, bad values are dropped, bad dates refused", () => {
  const r = parseLogFilters({ channel: "sms", last_by: "person", status: "x", limit: "9999" }, NOW);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.filters.from, "2026-12-16");
  assert.equal(r.filters.channel, undefined);
  assert.equal(r.filters.last_by, "person");
  assert.equal(r.filters.status, undefined);
  assert.equal(r.filters.limit, 200);
  assert.deepEqual(parseLogFilters({ from: "2026-02-30" }, NOW), { ok: false, error: "from must be YYYY-MM-DD" });
  assert.equal(parseLogFilters({ from: "2026-12-20", to: "2026-12-19" }, NOW).ok, false);
});

test("a WhatsApp chat takes the agent of its latest run, else Sevanthi for a job-offer candidate", () => {
  const runs = new Map<string, RunAttribution>([
    ["919876543210", { chat_id: "919876543210", agent_key: "welfare_manager", name: "Saloni Devi", hp_unique_id: 5130, escalated: 1, failed_runs: 1, topic: "leave_request", severity_rank: 2 }],
  ]);
  const cands = new Map<string, CandidateAttribution>([["9000000001", { phone_key: "9000000001", name: "Aasha", hp_unique_id: 77 }]]);
  const [a, b] = waConversations(
    [wa(), wa({ chat_id: "919000000001", phone: null, profile_name: null, from_agent: 1, last_state: "inbound:received" })],
    runs,
    cands,
  );
  assert.equal(a.agent_key, "welfare_manager");
  assert.equal(a.person.name, "Saloni Devi");
  assert.equal(a.person.ref, "5130");
  assert.equal(a.failed, 1);
  assert.equal(a.handed_off, 1);
  assert.equal(a.last_by, "agent");
  assert.equal(a.topic, "leave_request");
  assert.equal(a.severity, "medium");
  assert.equal(a.last_out_wamid, "wamid.LAST");
  assert.equal(b.agent_key, "Search_placement_manager");
  assert.equal(b.person.phone, "+919000000001");
  assert.equal(b.last_by, "person");
  assert.equal(b.last_status, "received");
});

test("a chat no agent took part in is left out (triage reports those)", () => {
  assert.equal(waConversations([wa({ from_agent: 0 })], new Map(), new Map()).length, 0);
  assert.equal(waConversations([wa()], new Map(), new Map())[0].agent_key, "unknown");
});

test("triage: last line by agent only when a reply was really sent", () => {
  const [c] = triageConversations([triage()]);
  assert.equal(c.key, "triage:wa_business:31");
  assert.equal(c.agent_key, "support_triage");
  assert.equal(c.channel, "whatsapp");
  assert.equal(c.last_by, "agent");
  const [g] = triageConversations([triage({ channel: "wa_group", last_state: "person:dry_run" })]);
  assert.equal(g.channel, "wa_group");
  assert.equal(g.last_by, "person");
});

test("to bounds the LAST message (inclusive IST day); last_by, status, channel and search filter", () => {
  const list = [...waConversations([wa()], new Map(), new Map()), ...triageConversations([triage()])];
  // wa last 2026-12-21 15:30 IST, triage last 2026-12-20 10:30 IST
  assert.equal(applyFilters(list, filters({ to: "2026-12-20" })).length, 1);
  assert.equal(applyFilters(list, filters({ to: "2026-12-21" })).length, 2);
  assert.equal(applyFilters(list, filters({ last_by: "person" })).length, 0);
  assert.equal(applyFilters(list, filters({ status: "handed_off" }))[0].agent_key, "support_triage");
  assert.equal(applyFilters(list, filters({ channel: "app_chat" })).length, 0);
  assert.equal(applyFilters(list, filters({ q: "manoj" })).length, 1);
  assert.equal(applyFilters(list, filters({ q: "98765 43210" })).length, 1);
  assert.equal(applyFilters(list, filters({ q: "27802" })).length, 1);
  assert.equal(applyFilters(list, filters({ q: "12" })).length, 0, "short digit strings do not match phones");
});

test("a message-text hit from SQL keeps the conversation in a search", () => {
  const list = waConversations([wa({ text_hit: 1 })], new Map(), new Map());
  assert.equal(applyFilters(list, filters({ q: "advance" })).length, 1);
});

test("sort newest first, summary and agent options", () => {
  const list = sortConversations([...triageConversations([triage()]), ...waConversations([wa({ last_state: "inbound:received" })], new Map(), new Map())]);
  assert.equal(list[0].source, "whatsapp");
  assert.deepEqual(summarize(list), { conversations: 2, messages: 7, from_agent: 3, waiting: 1, failed: 0, handed_off: 1, serious: 1 });
  assert.deepEqual(topicOptions(list), [{ topic: "money_dispute", conversations: 1 }]);
  const opts = agentOptions(list, new Map());
  assert.equal(opts.length, 2);
  assert.equal(agentLabel("welfare_manager"), "Madhavi · caregiver welfare");
  assert.equal(agentLabel("New_agent", new Map([["New_agent", "Kavya"]])), "Kavya");
  assert.equal(agentLabel("New_agent"), "New agent");
});

test("conversation keys", () => {
  assert.deepEqual(parseConversationKey("wa:919876543210"), { source: "whatsapp", chat_id: "919876543210" });
  assert.deepEqual(parseConversationKey("triage:app_chat:100"), { source: "triage", channel: "app_chat", conversation_ref: "100" });
  assert.equal(parseConversationKey("wa:abc"), null);
  assert.equal(parseConversationKey("triage:App Chat:1"), null);
  assert.equal(parseConversationKey(undefined), null);
});

test("triage item → message, reply, and a note for a hand-off", () => {
  const lines = triageItemMessages({
    id: 5, channel: "wa_business", message_text: "Bill is wrong", reply_text: "Our team will call you", status: "handed_off",
    route: "HUMAN", route_reason: null, topic: "money_dispute", severity: "high", owner_name: "Moola Shankar", error: null,
    created_at: new Date("2026-12-20T05:00:00Z"), answered_at: new Date("2026-12-20T05:00:05Z"), agent_run_id: 3,
  });
  assert.deepEqual(lines.map((l) => l.by), ["person", "agent", "note"]);
  assert.equal(lines[1].status, "sent");
  assert.equal(lines[2].text, "Handed to Moola Shankar · topic money dispute · high severity");
  const dry = triageItemMessages({
    id: 6, channel: "app_chat", message_text: "hi", reply_text: "Hello", status: "dry_run", route: "AUTO_ANSWER", route_reason: null,
    topic: null, severity: null, owner_name: null, error: null, created_at: new Date(), answered_at: null, agent_run_id: null,
  });
  assert.equal(dry[1].status, "not sent (dry run)");
  assert.equal(dry.length, 2);
});

test("run note and ordering: a note sorts before a message of the same time", () => {
  const at = new Date("2026-12-21T10:00:00Z");
  const note = runNote({ id: 9, agent_key: "welfare_manager", trigger_source: "scheduled_outreach", status: "completed", topic: "leave_request", severity: "medium", summary: "Asked about leave.", escalated: 1, error: null, started_at: at });
  assert.equal(note.text, "Madhavi · caregiver welfare ran: scheduled outreach · escalated to the team · topic leave request · medium severity\nAsked about leave.");
  const msg = { id: "m1", at, by: "agent" as const, text: "Hi" };
  assert.deepEqual([msg, note].sort(byTime).map((m) => m.id), ["r9", "m1"]);
  // A triage hand-off note of the same second stays after its message and reply.
  const tri = triageItemMessages({
    id: 7, channel: "app_chat", message_text: "Bill?", reply_text: "Our team will call", status: "handed_off", route: "HUMAN",
    route_reason: null, topic: null, severity: null, owner_name: null, error: null, created_at: at, answered_at: null, agent_run_id: null,
  });
  assert.deepEqual([...tri].sort(byTime).map((m) => m.by), ["person", "agent", "note"]);
});

test("helpers", () => {
  assert.equal(likePattern("50%_off"), "%50\\%\\_off%");
  assert.equal(phoneKey("+91 98765-43210"), "9876543210");
  assert.equal(phoneKey("123"), null);
});

test("severity filter means this or worse; topic filter is exact", () => {
  const list = [...waConversations([wa()], new Map(), new Map()), ...triageConversations([triage()])]; // triage = high
  assert.deepEqual(applyFilters(list, filters({ severity: "high" })).map((c) => c.source), ["triage"]);
  assert.equal(applyFilters(list, filters({ severity: "critical" })).length, 0);
  assert.equal(applyFilters(list, filters({ topic: "money_dispute" })).length, 1);
  const p = parseLogFilters({ severity: "urgent", topic: "DROP TABLE", format: "csv" }, NOW);
  assert.ok(p.ok && p.filters.severity === undefined && p.filters.topic === undefined && p.filters.format === "csv");
});

test("delivery: failed wins, else the furthest status, else pending", () => {
  const ev = (wamid: string, status: string, error_code: string | null = null, error_title: string | null = null) => ({ wamid, status, error_code, error_title });
  assert.deepEqual(finalDelivery([ev("a", "sent"), ev("a", "read"), ev("a", "delivered")]), { status: "read", error: null });
  assert.deepEqual(finalDelivery([ev("a", "sent"), ev("a", "failed", "131049", "Message not delivered to maintain healthy ecosystem engagement")]), {
    status: "failed", error: "131049 Message not delivered to maintain healthy ecosystem engagement",
  });
  assert.deepEqual(finalDelivery([]), { status: "pending", error: null });
  const map = deliveryByWamid([ev("a", "delivered"), ev("b", "sent")]);
  assert.equal(map.get("a")!.status, "delivered");
  assert.deepEqual(deliveryOf({ wamid: null, status: "failed", error_message: "outside_session_window" }, map), { status: "failed", error: "outside_session_window" });
  assert.deepEqual(deliveryOf({ wamid: "zzz", status: "accepted" }, map), { status: "pending", error: null });
});

test("chat agent: run, else Sevanthi candidate, else unknown only when the agent wrote", () => {
  const runs = new Map<string, RunAttribution>([["911", { chat_id: "911", agent_key: "welfare_manager", name: null, hp_unique_id: null, escalated: 0, failed_runs: 0, topic: null, severity_rank: null }]]);
  const cands = new Map<string, CandidateAttribution>([["9000000001", { phone_key: "9000000001", name: null, hp_unique_id: 1 }]]);
  assert.equal(chatAgent("911", false, runs, cands), "welfare_manager");
  assert.equal(chatAgent("919000000001", false, runs, cands), "Search_placement_manager");
  assert.equal(chatAgent("918888888888", true, runs, cands), "unknown");
  assert.equal(chatAgent("918888888888", false, runs, cands), null);
});

test("overview: reply rate, reply time per burst, waiting, delivery, templates, runs, triage, silent agents, daily", () => {
  const t = (iso: string) => new Date(iso);
  const msg = (id: number, chat_id: string, direction: "inbound" | "outbound", at: string, extra: Partial<{ wamid: string; status: string; template: string }> = {}) => ({
    id, chat_id, direction, at: t(at), status: extra.status ?? (direction === "inbound" ? "received" : "accepted"),
    wamid: extra.wamid ?? null, template: extra.template ?? null, error_message: null,
  });
  const messages = [
    // chat A (welfare): offer template, two-message burst, reply 10 min after the burst began
    msg(1, "91A", "outbound", "2026-12-20T04:00:00Z", { wamid: "w1", template: "madhavi_lc_work_on_bench" }),
    msg(2, "91A", "inbound", "2026-12-20T05:00:00Z"),
    msg(3, "91A", "inbound", "2026-12-20T05:02:00Z"),
    msg(4, "91A", "outbound", "2026-12-20T05:10:00Z", { wamid: "w4" }),
    // chat B (welfare): agent wrote, person never answered
    msg(5, "91B", "outbound", "2026-12-21T04:00:00Z", { wamid: "w5" }),
    // chat C (welfare): person waiting since 06:00
    msg(6, "91C", "inbound", "2026-12-21T06:00:00Z"),
    // chat D: no agent at all (left out)
    msg(7, "91D", "inbound", "2026-12-21T07:00:00Z"),
  ];
  const delivery = new Map([
    ["w1", { status: "read" as const, error: null }],
    ["w4", { status: "delivered" as const, error: null }],
    ["w5", { status: "failed" as const, error: "131049 ecosystem" }],
  ]);
  const { agents, daily } = buildOverview({
    days: istDays("2026-12-20", "2026-12-21"),
    messages,
    agentOfChat: (chat) => (chat === "91D" ? null : "welfare_manager"),
    delivery,
    runs: [
      { agent_key: "welfare_manager", status: "completed", escalated: 1, topic: "leave_request", severity: "high", at: t("2026-12-20T05:09:00Z") },
      { agent_key: "welfare_manager", status: "failed", escalated: 0, topic: "leave_request", severity: null, at: t("2026-12-21T06:01:00Z") },
    ],
    triage: [
      { channel: "wa_business", conversation_ref: "31", status: "answered", topic: "invoice_balance", severity: "low", reply_sent: 1, at: t("2026-12-20T05:00:00Z"), answered_at: t("2026-12-20T05:00:30Z") },
      { channel: "wa_business", conversation_ref: "31", status: "handed_off", topic: "money_dispute", severity: "high", reply_sent: 1, at: t("2026-12-21T05:00:00Z"), answered_at: t("2026-12-21T05:00:10Z") },
      { channel: "app_chat", conversation_ref: "9", status: "open", topic: null, severity: null, reply_sent: 0, at: t("2026-12-21T08:00:00Z"), answered_at: null },
    ],
    lastActive: new Map([["welfare_manager", t("2026-12-21T06:01:00Z")], ["Caregiver_Registration_Manager", t("2026-11-30T10:00:00Z")]]),
    names: new Map(),
  });
  const w = agents.find((a) => a.key === "welfare_manager")!;
  assert.equal(w.conversations, 3);
  assert.equal(w.agent_messages, 3);
  assert.equal(w.person_messages, 3);
  assert.equal(w.reached, 2);
  assert.equal(w.replied, 1);
  assert.equal(w.answered, 1);
  assert.equal(w.median_reply_secs, 600);
  assert.equal(w.waiting, 1);
  assert.equal(w.oldest_wait_at!.toISOString(), "2026-12-21T06:00:00.000Z");
  assert.deepEqual(w.delivery, { pending: 0, sent: 0, delivered: 1, read: 1, failed: 1 });
  assert.deepEqual(w.failure_reasons, [{ reason: "131049 ecosystem", count: 1 }]);
  assert.deepEqual(w.templates, [{ name: "madhavi_lc_work_on_bench", sent: 1, failed: 0 }]);
  assert.equal(w.runs, 2);
  assert.equal(w.failed_runs, 1);
  assert.equal(w.escalated, 1);
  assert.equal(w.severities.high, 1);
  assert.deepEqual(w.topics, [{ topic: "leave_request", count: 2 }]);

  const tr = agents.find((a) => a.key === "support_triage")!;
  assert.equal(tr.conversations, 2);
  assert.equal(tr.person_messages, 3);
  assert.equal(tr.runs, 3, "one triage run per item");
  assert.equal(tr.agent_messages, 2);
  assert.equal(tr.median_reply_secs, 20);
  assert.equal(tr.handed_off, 1);
  assert.equal(tr.waiting, 1, "the open app chat");
  assert.equal(tr.reached, 0, "no reply rate for triage");

  const silent = agents.find((a) => a.key === "Caregiver_Registration_Manager")!;
  assert.equal(silent.conversations, 0, "a silent agent is still listed");
  assert.equal(silent.last_active_at!.toISOString(), "2026-11-30T10:00:00.000Z");

  assert.equal(daily.length, agents.length * 2, "every day for every agent");
  const d20 = daily.find((d) => d.agent_key === "welfare_manager" && d.date === "2026-12-20")!;
  assert.deepEqual([d20.sent, d20.received], [2, 2]);
});

test("overview range: to defaults to today, longer than 92 days is cut", () => {
  assert.deepEqual(parseOverviewRange({}, NOW), { ok: true, from: "2026-12-16", to: "2026-12-22", clamped: false });
  const r = parseOverviewRange({ from: "2026-01-01", to: "2026-12-22" }, NOW);
  assert.ok(r.ok && r.clamped && r.from === "2026-09-22");
});

test("csv: formulas neutralised, quotes doubled, IST times", () => {
  assert.equal(csvCell('=HYPERLINK("x")'), "\"'=HYPERLINK(\"\"x\"\")\"");
  assert.equal(csvCell(null), '""');
  const [c] = waConversations([wa()], new Map(), new Map());
  c.last_text = "Salary is 18000";
  const csv = conversationsCsv([c], new Map());
  const [head, row] = csv.trim().split("\r\n");
  assert.ok(head.startsWith('"Last message (IST)","Agent"'));
  assert.ok(row.startsWith('"2026-12-21 15:30","Madhavi · agent not recorded","whatsapp","Saloni"'));
  assert.ok(row.endsWith('"Salary is 18000"'));
});

test("median, 24 h window", () => {
  assert.equal(median([]), null);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 10]), 3);
  assert.equal(windowClosesAt(new Date("2026-12-21T10:00:00Z"))!.toISOString(), "2026-12-22T10:00:00.000Z");
  assert.equal(windowClosesAt(null), null);
});
