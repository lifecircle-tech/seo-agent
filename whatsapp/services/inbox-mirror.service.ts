/**
 * Copies each message this service sends to the LifeCircle WhatsApp inbox
 * (server: POST /internal/api/whatsapp-inbox/agent-messages). The inbox runs
 * on the same number and already receives the caregivers' replies through
 * Meta's webhook. With this copy, staff reading a reply there also see the
 * offer or answer it replies to, and the inbox shows each message's
 * delivered / read / failed ticks from that same webhook.
 *
 * Runs in the background with retries, so a slow or unreachable inbox never
 * delays or fails a send. Off when WHATSAPP_INBOX_MIRROR_URL is unset.
 */

import { setTimeout } from "node:timers/promises";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { OutboundMessage } from "../types.js";

const RETRY_DELAYS_MS = [0, 2_000, 10_000, 60_000];
const TEMPLATE_PREFIX = /^\[template: [^\]]*\]\s*/;

export type InboxCopy = {
  phone_number_id: string;
  to: string;
  wamid: string;
  type: string;
  body: string | null;
  template_name?: string;
  template_language?: string;
  media_id?: string;
  media_filename?: string;
  sent_by_name: string;
  source: string;
};

// What the person read. `text` is what the history stores: for a template
// it starts with "[template: name]", which the inbox shows on its own.
export function toInboxCopy(
  chat_id: string,
  wamid: string,
  message: OutboundMessage,
  text: string,
): InboxCopy {
  const copy: InboxCopy = {
    phone_number_id: config.phoneNumberId,
    to: `+${chat_id}`,
    wamid,
    type: message.type,
    body: null,
    sent_by_name: config.inboxSenderName,
    source: "seo-agent",
  };

  switch (message.type) {
    case "text":
      return { ...copy, body: message.text };
    case "template":
      return {
        ...copy,
        body: text.replace(TEMPLATE_PREFIX, "").trim() || null,
        template_name: message.template.name,
        template_language: message.template.language ?? "en",
      };
    default:
      return {
        ...copy,
        body: message.caption ?? null,
        ...(message.media_id ? { media_id: message.media_id } : {}),
        ...(message.filename ? { media_filename: message.filename } : {}),
      };
  }
}

async function deliver(copy: InboxCopy) {
  const body = JSON.stringify(copy);
  let lastError = "";

  for (const delay of RETRY_DELAYS_MS) {
    if (delay) await setTimeout(delay);
    try {
      const res = await fetch(config.inboxMirrorUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-internal-secret": config.inboxMirrorSecret,
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const answer: any = await res.json().catch(() => null);
        if (answer?.data?.recorded === false) {
          // e.g. other_number: this service and the inbox are on different numbers
          logger.warn(
            `[whatsapp] inbox did not record ${copy.wamid}: ${answer.data.reason}`,
          );
        }
        return;
      }

      lastError = `${res.status} ${res.statusText}`;
      // A client error will not succeed on retry
      if (res.status < 500 && res.status !== 429) break;
    } catch (err: any) {
      lastError = String(err?.message ?? err);
    }
  }

  logger.error(`[whatsapp] could not copy ${copy.wamid} to the inbox: ${lastError}`);
}

export function copyToInbox(copy: InboxCopy) {
  if (!config.inboxMirrorUrl) return;
  void deliver(copy);
}
