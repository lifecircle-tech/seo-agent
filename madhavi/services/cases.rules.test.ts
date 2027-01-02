// npx tsx --test madhavi/services/cases.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { casesPrompt, draftBlocks, isThreadAnswer, isVaguePromise, newsText, plainSlack, rrrText, type OpenCase } from "./cases.rules";

const c: OpenCase = { ticket_id: 10, about: "monthly payment", title: "November payment", status: "Open", owner: "Accounts", reply_by: "2027-01-02T11:00:00+05:30", late: false, asked_if_solved: false, result_told: null };

test("prompt: the real owner and date, late said as late, nothing when there is no ticket", () => {
  assert.equal(casesPrompt([]), "");
  assert.match(casesPrompt([c]), /#10.*Accounts will reply by Sat,? 2 Jan/);
  assert.match(casesPrompt([{ ...c, late: true }]), /this date has passed/);
  assert.match(casesPrompt([{ ...c, asked_if_solved: true, result_told: "Paid" }]), /told them the result \("Paid"\)/);
  assert.match(casesPrompt([{ ...c, owner: null, reply_by: null }]), /no owner yet/);
});

test("a promise needs a date", () => {
  for (const t of ["Our team will get back to you soon.", "I will update you shortly", "We will inform you soon about it", "The team will reply soon", "Main aapko jaldi bata dungi", "हम जल्द ही बताएंगे", "త్వరలో తెలియజేస్తాము", "We will let you know soon"]) assert.equal(isVaguePromise(t), true, t);
  for (const t of ["Accounts will reply by Friday 2 January.", "We will update you soon, by 2 Jan.", "I have informed the team.", "Get well soon", "Your leave is approved", "Please send the photo as soon as possible", "हम 2 दिन में, जल्द ही बताएंगे"]) assert.equal(isVaguePromise(t), false, t);
});

test("draft: Send and Internal only; no Send while sending is off; markup in the text is harmless", () => {
  const d = { id: 7, message: "Hello <!channel>\n\nPaid & done", english: null, name: "Satyam", sending_on: true };
  const b = draftBlocks(d);
  assert.deepEqual(b.blocks[1].elements.map((e: any) => [e.action_id, e.value]), [["case_send", "7"], ["case_internal", "7"]]);
  assert.match(b.blocks[0].text.text, />Hello &lt;!channel&gt;\n>\n>Paid &amp; done/);
  assert.deepEqual(draftBlocks({ ...d, sending_on: false }).blocks[1].elements.map((e: any) => e.action_id), ["case_internal"]);
  assert.ok(draftBlocks({ ...d, message: "x".repeat(5000), english: "y".repeat(900) }).blocks[0].text.text.length <= 3000, "Slack takes 3000 letters");
});

test("which Slack messages are an answer", () => {
  const e = { user: "U1", text: "Paid today", ts: "2", thread_ts: "1" };
  assert.equal(isThreadAnswer(e, "UBOT"), true);
  for (const x of [{ ...e, thread_ts: undefined }, { ...e, thread_ts: "2" }, { ...e, bot_id: "B" }, { ...e, user: "UBOT" }, { ...e, subtype: "message_changed" }, { ...e, text: "<@UBOT> tell him" }, { ...e, text: " " }]) assert.equal(isThreadAnswer(x, "UBOT"), false, JSON.stringify(x));
  assert.equal(plainSlack("Paid &amp; sent <https://a.in/x|receipt> <@U123>"), "Paid & sent receipt");
});

test("news in the thread", () => {
  const n = { id: 1, ticket_id: 10, event: "told", detail: "Hello\nPaid", by_name: "Madhavi", channel: "C", ts: "1" };
  assert.match(newsText(n), />Hello\n>Paid\n_Ticket #10_/);
  assert.match(newsText({ ...n, event: "call_needed", detail: "Please call them: they replied STOP." }), /telephone.*STOP/);
  assert.match(newsText({ ...n, event: "other", detail: "x" }), /^x/);
});

test("RRR post: priority, what she told them, harmless markup", () => {
  const t = { ticket_id: 7, about: "replacement needed", title: "Wants to leave the duty", message: "please change <!channel>", name: "Sunita", who: "caregiver" as const, reply_by: "2027-01-04T11:00:00+05:30", said: "Our Replacement team will reply by Mon 4 Jan.", priority: "high" as const, slack_group: "a" as const };
  const s = rrrText(t);
  assert.match(s, /Ticket #7[\s\S]*Priority: HIGH[\s\S]*&lt;!channel&gt;[\s\S]*Madhavi told them:\* Our Replacement team[\s\S]*Reply by:\* Mon,? 4 Jan/);
  assert.match(rrrText({ ...t, said: null, reply_by: null }), /told them:\* nothing yet/);
});
