/**
 * GBP engine (L5) — approving a GBP item publishes it to Google (G15: approving used to do nothing).
 * Called by approvals.controller.approveApproval for types gbp_post, gbp_review_reply and
 * gbp_profile_fix, BEFORE the approval is marked approved: if Google refuses, or a rule blocks it,
 * the item stays pending and the reviewer sees why.
 *
 * Blocks (409):
 *  - a post or reply that fails the health-claims check (R5) or, for replies, the privacy check (G-R3)
 *  - a reply to a 1-2 star review before the CM has noted what was done (L5-6)
 */
import * as R from "./gbp.rules.js";
import * as model from "./gbp.model.js";
import * as google from "./gbp.google.js";

export const GBP_TYPES = ["gbp_post", "gbp_review_reply", "gbp_profile_fix"];

export class ApprovalBlockedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Content = Record<string, any>;

/** Throws ApprovalBlockedError when the item can't be published; returns a short note when it was. */
export async function publishGbp(type: string, content: Content): Promise<string> {
  const now = R.istNow();

  if (type === "gbp_post") {
    const body = content.post_body as Content | undefined;
    // "summary" at the top level is the edit modal's field; it wins over the drafted post_body.summary.
    const summary = String(content.summary ?? body?.summary ?? "").trim();
    if (!summary) throw new ApprovalBlockedError(400, "The post has no text");
    const flags = R.claimsLint(summary);
    if (flags.length) throw new ApprovalBlockedError(409, `Edit the post first: ${flags.join("; ")}`);
    // Older queue items carry only location_id ("locations/<id>"); the account comes from the profile table.
    const locationName = String(content.location_name || content.location_id || "");
    const loc = await model.getLocation(locationName);
    const accountName = String(content.account_name || loc?.account_name || "");
    if (!locationName || !accountName) throw new ApprovalBlockedError(409, "Unknown profile: run the profile sync first");
    try {
      const res = await google.createLocalPost(accountName, locationName, { ...body, summary });
      return `Posted to Google${res.searchUrl ? `: ${res.searchUrl}` : ""}`;
    } catch (err: any) {
      throw new ApprovalBlockedError(502, `Google refused the post: ${googleMessage(err)}`);
    }
  }

  if (type === "gbp_review_reply") {
    const reviewName = String(content.review_name || "");
    const reply = String(content.reply || "").trim();
    const review = await model.getReview(reviewName);
    if (!review) throw new ApprovalBlockedError(404, "Review not found");
    if (!reply) throw new ApprovalBlockedError(400, "The reply is empty");
    if (R.isLowRating(Number(review.rating)) && !review.cm_noted_on) {
      throw new ApprovalBlockedError(409, "Waiting for the CM: save what was done for this family on the GBP screen first");
    }
    const flags = [...R.replyPrivacyLint(reply), ...R.claimsLint(reply)];
    if (flags.length) throw new ApprovalBlockedError(409, `Edit the reply first: ${flags.join("; ")}`);
    try {
      await google.putReply(reviewName, reply);
    } catch (err: any) {
      throw new ApprovalBlockedError(502, `Google refused the reply: ${googleMessage(err)}`);
    }
    await model.markReplied(reviewName, reply, now);
    return "Reply posted on Google";
  }

  if (type === "gbp_profile_fix") {
    const locationName = String(content.location_name || "");
    const title = String(content.title || "").trim();
    if (!locationName || title.length < 3) throw new ApprovalBlockedError(400, "Missing profile or name");
    try {
      await google.renameLocation(locationName, title);
    } catch (err: any) {
      throw new ApprovalBlockedError(502, `Google refused the new name: ${googleMessage(err)}`);
    }
    return "Name sent to Google (Google may review it before it shows)";
  }

  throw new ApprovalBlockedError(400, `Not a GBP item: ${type}`);
}

function googleMessage(err: any): string {
  const m = err?.response?.data?.error?.message ?? err?.errors?.[0]?.message ?? err?.message ?? "unknown error";
  return String(m).slice(0, 200);
}
