/**
 * Step 1 (F11): content prompts used to carry every page on the site as JSON objects. Internal-link
 * candidates are now the LINK_CANDIDATES (60) pages whose URL shares the most words with the page's own
 * keywords / URL / city, as plain URLs (one per line). Ties keep the site's order. Pure, no I/O.
 */
const STOP = new Set(["the", "and", "for", "in", "of", "to", "a", "at", "with", "near", "me", "best", "services", "service", "https", "http", "www", "com", "in", "html"]);

export const words = (s: string): string[] =>
  String(s || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOP.has(w));

export function linkCandidates(pages: Array<{ url?: string | null }>, hints: string[], max = Number(process.env.LINK_CANDIDATES) || 60): string[] {
  const want = new Set(hints.flatMap(words));
  const scored = pages
    .map((p, i) => ({ url: String(p?.url || ""), i }))
    .filter((p) => p.url)
    .map((p) => ({ ...p, score: words(p.url).filter((w) => want.has(w)).length }));
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return [...new Set(scored.slice(0, max).map((p) => p.url))];
}

export const linkList = (pages: Array<{ url?: string | null }>, hints: string[], max?: number) => linkCandidates(pages, hints, max).join("\n");
