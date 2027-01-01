/**
 * "Run now" buttons: a weekly run makes dozens of AI drafts one after another and can take many minutes,
 * longer than a web request lives. replyWithin waits a short while; a run that needs longer goes on in the
 * background and the screen is told so. A second press joins the run already going instead of paying twice.
 */
import { logger } from "../utils/logger.js";

export const REPLY_WAIT_MS = 40_000;
export const STILL_RUNNING = "The run has started and takes a few minutes. Refresh this page to see the results.";

const running = new Map<string, Promise<unknown>>();

export async function replyWithin<T>(
  key: string, run: () => Promise<T>, waitMs = REPLY_WAIT_MS,
): Promise<{ done: true; result: T } | { done: false }> {
  let p = running.get(key) as Promise<T> | undefined;
  if (!p) {
    p = run();
    running.set(key, p);
    const clear = () => void running.delete(key);
    // Logged here too: after the reply nobody else is waiting for the error.
    p.then(clear, (err) => { clear(); logger.error(`[run now] ${key} failed:`, err?.message); });
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<{ done: false }>((resolve) => { timer = setTimeout(() => resolve({ done: false }), waitMs); });
  try {
    return await Promise.race([p.then((result) => ({ done: true as const, result })), late]);
  } finally {
    clearTimeout(timer);
  }
}
