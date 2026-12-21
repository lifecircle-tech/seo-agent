// Run: npx tsx --test madhavi/services/lc-recruitment.rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_CLOSE_PREFIX,
  bookingCloseOutcome,
  decideThreadPost,
  isBookingRecruiting,
  SEARCH_THREAD_POST_REFUSED,
  toSlackMrkdwn,
} from "./lc-recruitment.rules";

const booking = (status_code: string | null, lead_potential: number | null, status_name = "x") => ({
  booking_id: 1,
  status_code,
  status_name,
  lead_potential,
});

test("open bookings recruit; lost, cancelled and started ones do not", () => {
  assert.equal(isBookingRecruiting(booking("00", null)), true);
  assert.equal(isBookingRecruiting(booking("01", 2)), true);
  assert.equal(isBookingRecruiting(booking("02", 1)), true);
  // Booking 21327: status stays 01 "Booking submitted", lead potential 4 = Lost
  assert.equal(isBookingRecruiting(booking("01", 4)), false);
  assert.equal(isBookingRecruiting(booking("93", 2)), false);
  assert.equal(isBookingRecruiting(booking("10", 5)), false);
  assert.equal(isBookingRecruiting(booking("s4", 2)), false);
  assert.equal(isBookingRecruiting(booking(null, null)), false);
});

test("close outcome: lost/cancelled release as booking_closed, started as recruitment_completed", () => {
  assert.deepEqual(bookingCloseOutcome(booking("01", 4, "Booking submitted")), {
    close_reason: `${AUTO_CLOSE_PREFIX}marked Lost`,
    release_reason: "booking_closed",
  });
  assert.deepEqual(bookingCloseOutcome(booking("93", 2, "Booking cancelled")), {
    close_reason: `${AUTO_CLOSE_PREFIX}Booking cancelled`,
    release_reason: "booking_closed",
  });
  assert.deepEqual(bookingCloseOutcome(booking("10", 5, "Service started")), {
    close_reason: `${AUTO_CLOSE_PREFIX}service started (Service started)`,
    release_reason: "recruitment_completed",
  });
  assert.ok(bookingCloseOutcome(booking(null, null, null as any)).close_reason.startsWith(AUTO_CLOSE_PREFIX));
});

test("search thread: post only with a status change, once per run", () => {
  const p = "caregiver_search";
  assert.deepEqual(
    decideThreadPost({ purpose: p, status_changed_this_run: false, already_posted_this_run: false }),
    { allow: false, reason: SEARCH_THREAD_POST_REFUSED },
  );
  assert.deepEqual(
    decideThreadPost({ purpose: p, status_changed_this_run: true, already_posted_this_run: false }),
    { allow: true },
  );
  assert.equal(
    decideThreadPost({ purpose: p, status_changed_this_run: true, already_posted_this_run: true }).allow,
    false,
  );
});

test("report and suggestion threads are not limited here", () => {
  for (const purpose of ["report", "suggestion", null, undefined]) {
    assert.equal(
      decideThreadPost({ purpose, status_changed_this_run: false, already_posted_this_run: true }).allow,
      true,
    );
  }
});

test("toSlackMrkdwn: the booking 21327 search reply", () => {
  const reply = [
    "All 10 messages sent successfully. Here's the update for the thread:",
    "",
    "---",
    "",
    "**Booking 21327 — Caregiver search started**",
    "",
    "Sent case offers to 10 caregivers:",
    "",
    "| Name | Area | Monthly pay offered |",
    "|---|---|---|",
    "| Reshma Ashok Yadav | Thane | ₹22,680 |",
    "| Poonam Sunil Bhojane | Navi Mumbai (Ghansoli) | ₹21,000 (her usual rate) |",
    "",
    "## Next",
    "- I'll post here as caregivers reply.",
  ].join("\n");

  assert.equal(
    toSlackMrkdwn(reply),
    [
      "*Booking 21327 — Caregiver search started*",
      "",
      "Sent case offers to 10 caregivers:",
      "",
      "• Reshma Ashok Yadav · Thane · ₹22,680",
      "• Poonam Sunil Bhojane · Navi Mumbai (Ghansoli) · ₹21,000 (her usual rate)",
      "",
      "*Next*",
      "• I'll post here as caregivers reply.",
    ].join("\n"),
  );
});

test("toSlackMrkdwn leaves Slack mrkdwn alone and keeps long text above a rule", () => {
  const slack = "*Booking 1*\n• Asha · Thane\n_note_";
  assert.equal(toSlackMrkdwn(slack), slack);

  const long = `${"word ".repeat(60)}\n---\nrest`;
  assert.equal(toSlackMrkdwn(long), `${"word ".repeat(60).trimEnd()}\nrest`);
});
