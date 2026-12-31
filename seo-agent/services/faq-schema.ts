/**
 * Step 9 (F9 / G13): FAQPage JSON-LD for a page, built from the *live* page so the schema matches what
 * visitors see (Google's rule). Questions are h2–h4 headings ending in "?" inside the article body; the
 * answer is the text up to the next heading. Needs at least 2 questions. Stored through the plugin
 * (v1.4 route claude-seo/v1/schema/<id>) and printed by the plugin in <head>.
 */
import * as cheerio from "cheerio";
import { getWpAuth, wpFetch } from "../../libs/wordpress.js";
import { logger } from "../utils/logger.js";

export interface FaqItem { question: string; answer: string }

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

export function faqFromHtml(html: string, max = 10): FaqItem[] {
  const $ = cheerio.load(html);
  $("script, style, nav, header, footer, aside, form, noscript").remove();
  const root = $("article").first().length ? $("article").first() : $("main").first().length ? $("main").first() : $("body");
  const out: FaqItem[] = [];
  const seen = new Set<string>();
  root.find("h2, h3, h4").each((_, el) => {
    const q = clean($(el).text());
    if (!q.endsWith("?") || q.length < 8 || q.length > 200 || seen.has(q.toLowerCase())) return;
    const parts: string[] = [];
    let n = $(el).next();
    while (n.length && !/^h[1-4]$/i.test(n.prop("tagName") || "")) {
      const t = clean(n.text());
      if (t) parts.push(t);
      n = n.next();
    }
    const answer = clean(parts.join(" ")).slice(0, 1000);
    if (answer.length < 20) return;
    seen.add(q.toLowerCase());
    out.push({ question: q, answer });
  });
  return out.slice(0, max);
}

export function faqSchema(items: FaqItem[]): Record<string, unknown> | null {
  if (items.length < 2) return null;
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((i) => ({ "@type": "Question", name: i.question, acceptedAnswer: { "@type": "Answer", text: i.answer } })),
  };
}

/** WordPress id and REST type (pages / posts) for a URL, by slug. */
async function resolvePost(siteId: number, pageUrl: string): Promise<{ id: number; type: "pages" | "posts" } | null> {
  const slug = new URL(pageUrl).pathname.replace(/^\/|\/$/g, "").split("/").pop() ?? "";
  if (!slug) return null;
  for (const type of ["pages", "posts"] as const) {
    const rows = (await wpFetch(siteId, "GET", `/${type}?slug=${encodeURIComponent(slug)}&_fields=id`)) as Array<{ id: number }>;
    if (rows?.length) return { id: rows[0].id, type };
  }
  return null;
}

/** Stores JSON-LD on the post through the plugin route (never touches status or content). */
export async function storeSchema(siteId: number, pageUrl: string, schema: Record<string, unknown> | null) {
  const post = await resolvePost(siteId, pageUrl);
  if (!post) throw new Error(`Page not found for URL: ${pageUrl}`);
  const { baseUrl, authHeader } = getWpAuth(siteId);
  const url = `${baseUrl.replace(/\/wp\/v2\/?$/, "")}/claude-seo/v1/schema/${post.id}`;
  const res = await fetch(url, {
    method: schema ? "POST" : "DELETE",
    headers: { Authorization: authHeader, "Content-Type": "application/json" },
    body: schema ? JSON.stringify({ schema }) : undefined,
  });
  if (res.status === 404) throw new Error("The site's Claude SEO plugin is older than 1.4 (no schema route)");
  if (!res.ok) throw new Error(`schema store failed ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return { ok: true, id: post.id, type: post.type };
}

/** After "Mark published": FAQ schema from the live page. Never throws; returns what happened. */
export async function syncFaqSchema(siteId: number, pageUrl: string): Promise<string> {
  try {
    const res = await fetch(pageUrl, { headers: { "User-Agent": "LifeCircle-SEO-Agent" } });
    if (!res.ok) return `page answered ${res.status}`;
    const schema = faqSchema(faqFromHtml(await res.text()));
    if (!schema) return "no FAQ section (fewer than 2 questions)";
    await storeSchema(siteId, pageUrl, schema);
    return `FAQ schema stored (${(schema.mainEntity as unknown[]).length} questions)`;
  } catch (err: any) {
    logger.warn(`[faq-schema] ${pageUrl}: ${err?.message}`);
    return `not stored: ${err?.message}`;
  }
}
