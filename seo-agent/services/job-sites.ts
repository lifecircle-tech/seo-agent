/**
 * Step 2 (F2 / G20): which sites the scheduled jobs work on. Was hard-coded [1, 2] in ten jobs; now
 * SEO_JOB_SITES (comma-separated site ids, default "1,2", so nothing changes until it is set).
 */
export function jobSites(env: NodeJS.ProcessEnv = process.env): number[] {
  const ids = String(env.SEO_JOB_SITES ?? "1,2")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return ids.length ? [...new Set(ids)] : [1, 2];
}
