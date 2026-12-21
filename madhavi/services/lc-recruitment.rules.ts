// Pure rules for caregiver recruitment and its Slack threads (no DB, no I/O),
// so they can be unit tested. Run the tests with:
//   npx tsx --test madhavi/services/lc-recruitment.rules.test.ts

// LC booking state, as read from n_bookings + n_master_status.
export type BookingState = {
  booking_id: number;
  status_code: string | null; // n_master_status.code, e.g. '01'
  status_name: string | null; // n_master_status.webapp_display_name
  lead_potential: number | null;
};

// Same rules as the server's Lead Funnel (server app/modules/pca/my/my.rules.js):
// a booking is still being worked on while its status is 00/01/02; lead
// potential 4 is Lost, even though the status stays 01.
const OPEN_BOOKING_CODES = new Set(["00", "01", "02"]);
const STARTED_BOOKING_CODES = new Set(["10", "11"]);
const LEAD_POTENTIAL_LOST = 4;

// Leads closed by the sync below carry this prefix, so only those are
// reopened when the booking is worked on again. A lead staff closed
// through Madhavi stays closed.
export const AUTO_CLOSE_PREFIX = "LC booking ";

// True while the client may still need a caregiver for the booking.
export function isBookingRecruiting(b: BookingState) {
  return (
    OPEN_BOOKING_CODES.has(String(b.status_code ?? "")) &&
    Number(b.lead_potential ?? 0) !== LEAD_POTENTIAL_LOST
  );
}

// Why recruitment for a booking stops, and how its waiting caregivers are
// released. A started service was filled by the team ('recruitment_completed');
// a lost or cancelled booking never needs anyone ('booking_closed').
export function bookingCloseOutcome(b: BookingState): {
  close_reason: string;
  release_reason: "booking_closed" | "recruitment_completed";
} {
  const code = String(b.status_code ?? "");
  if (STARTED_BOOKING_CODES.has(code)) {
    return {
      close_reason: `${AUTO_CLOSE_PREFIX}service started (${b.status_name ?? code})`,
      release_reason: "recruitment_completed",
    };
  }
  if (OPEN_BOOKING_CODES.has(code) && Number(b.lead_potential) === LEAD_POTENTIAL_LOST) {
    return {
      close_reason: `${AUTO_CLOSE_PREFIX}marked Lost`,
      release_reason: "booking_closed",
    };
  }
  return {
    close_reason: `${AUTO_CLOSE_PREFIX}${b.status_name ?? `status ${code || "unknown"}`}`,
    release_reason: "booking_closed",
  };
}

// ---------------------------------------------------------------------------
// Slack posts from the WhatsApp agent into a caregiver-search thread
// ---------------------------------------------------------------------------

// Slack purpose of the threads a caregiver search runs in (the booking's
// thread in the leads channel).
export const CAREGIVER_SEARCH_PURPOSE = "caregiver_search";

export const SEARCH_THREAD_POST_REFUSED =
  "Not posted. In a caregiver-search (booking) thread only a change in this caregiver's job-offer " +
  "status is posted, once: interested (on_hold) or declined (released). Greetings, acknowledgements, " +
  "unclear replies, repeats, questions you answered and unrelated topics are not posted there. " +
  "Reply to the caregiver on WhatsApp only. Do not retry this post.";

// Booking 21327 (Dec 2026): the agent posted an update for every WhatsApp
// message ("Ok", an image, "Batati hu"), ~25 posts in one booking thread.
// In a search thread a post is allowed only when this run recorded a
// status change for the caregiver, and only once per run. Other threads
// (reports, suggestions) keep the prompt's own rules.
export function decideThreadPost(args: {
  purpose: string | null | undefined;
  status_changed_this_run: boolean;
  already_posted_this_run: boolean;
}): { allow: true } | { allow: false; reason: string } {
  if (args.purpose !== CAREGIVER_SEARCH_PURPOSE) return { allow: true };
  if (!args.status_changed_this_run || args.already_posted_this_run) {
    return { allow: false, reason: SEARCH_THREAD_POST_REFUSED };
  }
  return { allow: true };
}

// ---------------------------------------------------------------------------
// Slack formatting of the search agent's reply
// ---------------------------------------------------------------------------

const PREAMBLE_MAX_CHARS = 200;

// Turns Markdown the model sometimes writes into Slack mrkdwn, and drops a
// "Here's the update for the thread:" preamble written before a '---' rule.
// Slack shows Markdown tables and **bold** as raw characters.
export function toSlackMrkdwn(text: string) {
  let lines = text.replace(/\r\n/g, "\n").split("\n");

  // Preamble: short text above the first '---' line near the top
  const rule = lines.findIndex((l) => /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l));
  if (rule > 0 && rule <= 3) {
    const before = lines.slice(0, rule).join(" ").trim();
    if (before.length <= PREAMBLE_MAX_CHARS) lines = lines.slice(rule + 1);
  }

  const out: string[] = [];
  let header: string[] | null = null;
  for (const raw of lines) {
    const line = raw.trimEnd();

    // Horizontal rules
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) continue;

    // Markdown tables: header row dropped, each data row as a bullet
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // separator row
      if (!header) {
        header = cells;
        continue;
      }
      out.push(`• ${cells.filter(Boolean).join(" · ")}`);
      continue;
    }
    header = null;

    out.push(
      line
        // Headings -> bold line
        .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/, "*$1*")
        // **bold** / __bold__ -> *bold*
        .replace(/\*\*(.+?)\*\*/g, "*$1*")
        .replace(/__(.+?)__/g, "*$1*")
        // "- item" / "* item" bullets -> •
        .replace(/^(\s*)[-*]\s+/, "$1• "),
    );
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
