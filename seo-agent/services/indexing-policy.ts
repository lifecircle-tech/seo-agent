/**
 * Step 9c (G12): Google's Indexing API is only for JobPosting and BroadcastEvent (livestream) pages.
 * Normal pages are no longer sent; they rely on the sitemap and Search Console. A URL is sent only when
 * its path matches INDEXING_API_JOB_PATHS (a regex, e.g. "^/(jobs|careers)/"), unset by default = none.
 */
export function indexingAllowed(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pattern = String(env.INDEXING_API_JOB_PATHS || "").trim();
  if (!pattern) return false;
  try {
    return new RegExp(pattern, "i").test(new URL(url).pathname);
  } catch {
    return false;
  }
}
export const INDEXING_SKIPPED = "Not sent: Google's Indexing API is only for job and livestream pages (sitemap + Search Console instead)";
