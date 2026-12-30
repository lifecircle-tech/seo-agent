/**
 * Job runner alerts — one plain Slack message to the SEO channel (SEO_ALERT_SLACK_CHANNEL, else
 * SLACK_CHANNEL_ID, the channel the SEO reports already use). Never throws: an alert that cannot be sent
 * is written to the log and the job carries on.
 */
import { logger } from "../utils/logger.js";

type Poster = (text: string) => Promise<void>;

const slackPost: Poster = async (text) => {
  const token = process.env.SLACK_BOT_TOKEN;
  const channel = process.env.SEO_ALERT_SLACK_CHANNEL || process.env.SLACK_CHANNEL_ID;
  if (!token || !channel) {
    logger.warn(`[jobs] Slack alert not sent (SLACK_BOT_TOKEN / SLACK_CHANNEL_ID not set): ${text}`);
    return;
  }
  const res = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ channel, text }),
  });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!json.ok) throw new Error(`Slack ${json.error || res.status}`);
};

let poster: Poster = slackPost;
/** Tests swap in a recorder. */
export function usePoster(p: Poster) {
  poster = p;
}

export async function alert(text: string): Promise<void> {
  try {
    await poster(text);
  } catch (err: any) {
    logger.warn(`[jobs] Slack alert failed (${err?.message}): ${text}`);
  }
}
