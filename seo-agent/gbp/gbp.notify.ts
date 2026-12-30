/**
 * GBP engine (L5) — messages out: staff alerts (Slack DM + mail) and client review asks
 * (WhatsApp template + mail). Every sender reports a status string instead of throwing, so one
 * failed channel never stops the other or the job.
 *
 * Env:
 *   MAIL_SMTP_HOST / _PORT / _USER / _PASS, MAIL_FROM, MAIL_FROM_NAME   (same names as server/.env)
 *   SLACK_BOT_TOKEN_MADHAVI                       staff DMs (the bot must be in the workspace)
 *   GBP_REVIEW_WA_TEMPLATE                        approved WhatsApp template, params {{1}} first name,
 *                                                 {{2}} city, {{3}} review link. Unset → WhatsApp skipped.
 *   GBP_REVIEW_WA_REMINDER_TEMPLATE               optional reminder template (same params); default = the ask template
 *   GBP_REVIEW_LINK_BASE                          public base of the click-tracking link, e.g.
 *                                                 https://mylifecircle.cloud/web/api/public/review
 */
import { createRequire } from "node:module";
import { webApi } from "@slack/bolt";
import { whatsapp } from "../../whatsapp/client.js";

// nodemailer ships no types and @types/nodemailer is not installed: load it untyped, behind this shape.
type Transporter = { sendMail(m: { from: string; to: string; subject: string; html: string }): Promise<unknown> };
const nodemailer = createRequire(import.meta.url)("nodemailer") as { createTransport(o: Record<string, unknown>): Transporter };

let transport: Transporter | null | undefined;
function mailer(): Transporter | null {
  if (transport !== undefined) return transport;
  const host = process.env.MAIL_SMTP_HOST;
  const user = process.env.MAIL_SMTP_USER;
  const pass = process.env.MAIL_SMTP_PASS;
  transport = host && user && pass
    ? nodemailer.createTransport({ host, port: Number(process.env.MAIL_SMTP_PORT || 587), secure: false, auth: { user, pass } })
    : null;
  return transport;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export async function sendMail(to: string, subject: string, html: string): Promise<string> {
  const t = mailer();
  if (!t) return "no_mail_config";
  try {
    await t.sendMail({
      from: `"${process.env.MAIL_FROM_NAME || "Life Circle"}" <${process.env.MAIL_FROM || "lifecircle@lifecircle.in"}>`,
      to,
      subject,
      html,
    });
    return "sent";
  } catch (err: any) {
    console.error("[gbp mail]", err?.message);
    return "failed";
  }
}

export async function slackDm(userId: string, text: string): Promise<string> {
  const token = process.env.SLACK_BOT_TOKEN_MADHAVI;
  if (!token) return "no_slack_config";
  try {
    await new webApi.WebClient(token).chat.postMessage({ channel: userId, text });
    return "sent";
  } catch (err: any) {
    console.error("[gbp slack]", err?.data?.error ?? err?.message);
    return "failed";
  }
}

/** The link a client gets: our redirect (counts the click), else the review box itself. */
export function askLink(token: string, fallback: string): string {
  const base = String(process.env.GBP_REVIEW_LINK_BASE || "").replace(/\/+$/, "");
  return /^https:\/\//.test(base) ? `${base}/${token}` : fallback;
}

export async function sendAskWhatsapp(to: string, p: { firstName: string; city: string; link: string }, reminder = false): Promise<string> {
  const name = (reminder && process.env.GBP_REVIEW_WA_REMINDER_TEMPLATE) || process.env.GBP_REVIEW_WA_TEMPLATE;
  if (!name) return "no_template";
  try {
    await whatsapp.sendTemplate(to, { name, language: "en", parameters: { "1": p.firstName, "2": p.city, "3": p.link } });
    return "sent";
  } catch (err: any) {
    console.error("[gbp wa]", err?.code ?? err?.message);
    return "failed";
  }
}

export function askMailHtml(p: { firstName: string; city: string; link: string }, reminder = false): { subject: string; html: string } {
  const subject = reminder ? "A quick reminder: share your Life Circle experience" : "How was your experience with Life Circle?";
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1f2937;max-width:560px">
<p>Dear ${esc(p.firstName)},</p>
<p>Thank you for choosing Life Circle in ${esc(p.city)}. ${reminder ? "If you have a minute, " : ""}we would be grateful if you could share your experience on Google. It helps other families find the right care.</p>
<p><a href="${esc(p.link)}" style="display:inline-block;background:#1d4ed8;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Write a Google review</a></p>
<p>If anything did not go well, please reply to this mail or call your care manager; we want to hear it.</p>
<p>Warm regards,<br>Team Life Circle</p>
</div>`;
  return { subject, html };
}

export function lowReviewText(r: { rating: number; title: string; cities: string | null; comment: string | null; reviewer: string | null }, screenUrl: string): string {
  const where = r.cities ? `${r.cities} (${r.title})` : r.title;
  return [
    `:warning: New ${r.rating}★ Google review for ${where}`,
    r.comment ? `> ${r.comment.slice(0, 500).replace(/\n/g, "\n> ")}` : "(no text)",
    `Reviewer (as shown on Google): ${r.reviewer || "Anonymous"}`,
    `Please contact the family within 24 h, then write what was done on the GBP screen: ${screenUrl}`,
    "The reply to the review waits until your note is saved.",
  ].join("\n");
}

export function lowReviewMail(text: string): string {
  return `<div style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap">${esc(text.replace(":warning: ", ""))}</div>`;
}
