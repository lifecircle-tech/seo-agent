import { logger } from "../seo-agent/utils/logger";

// ── WP Auth helper ────────────────────────────────────────────────────
export function getWpAuth(siteId: number): {
  baseUrl: string;
  authHeader: string;
} {
  const urlKey = `CMS_API_URL_SITE_${siteId}`;
  const keyKey = `CMS_API_KEY_SITE_${siteId}`;
  const baseUrl = process.env[urlKey]?.trim();
  const apiKey = process.env[keyKey]?.trim();
  if (!baseUrl) throw new Error(`Missing env var ${urlKey}`);
  if (!apiKey) throw new Error(`Missing env var ${keyKey}`);
  const authHeader = `Basic ${Buffer.from(apiKey).toString("base64")}`;
  return { baseUrl, authHeader };
}

// ── WP REST API fetch helper ──────────────────────────────────────────
export async function wpFetch(
  siteId: number,
  method: string,
  endpoint: string,
  body?: object,
): Promise<unknown> {
  const { baseUrl, authHeader } = getWpAuth(siteId);
  const url = `${baseUrl}${endpoint}`;
  const options: RequestInit = {
    method,
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
  };
  if (body) options.body = JSON.stringify(body);
  logger.info("============= WP Getting Page ***************");
  logger.info(url);
  const host = new URL(url).host;
  // Reads are safe to repeat; writes are never repeated (the first try may have gone through)
  const waits = method.toUpperCase() === "GET" ? retryWaits : [];
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(host, url, options);
    } catch (err: any) {
      if (attempt >= waits.length || !(err instanceof WpTemporaryError)) throw err;
      logger.warn(`[wp] ${err.message.slice(0, 200)}; trying again in ${waits[attempt] / 1000}s`);
      await new Promise((r) => setTimeout(r, waits[attempt]));
    }
  }
}

/** The site did not answer, or answered 5xx (e.g. WordPress could not reach its database). */
class WpTemporaryError extends Error {}

/** Waits between tries of a read. Tests shorten them. */
let retryWaits = [2000, 8000, 20000];
export function setRetryWaits(ms: number[]) {
  retryWaits = ms;
}

async function once(host: string, url: string, options: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, options);
  } catch (err: any) {
    throw new WpTemporaryError(`WP ${host} not reachable: ${err?.cause?.message ?? err?.message}`);
  }
  const fail = (msg: string) => (res.status >= 500 ? new WpTemporaryError(msg) : new Error(msg));
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const text = await res.text();
    throw fail(
      `WP API (${host}) returned non-JSON (${res.status} ${res.statusText}). ` +
        `Content-Type: ${contentType}. Body starts with: ${text.slice(0, 200)}`,
    );
  }
  const data = (await res.json()) as any;
  if (!res.ok) {
    throw fail(`WP API error ${res.status} (${host}): ${String(data?.message ?? res.statusText).replace(/<[^>]+>/g, "")}`);
  }
  return data;
}
