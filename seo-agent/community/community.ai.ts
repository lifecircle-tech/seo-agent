/**
 * Community finder (L7b) — one helpful answer in a named staff member's voice (Claude Haiku).
 */
import { complete, SOCIAL_MODEL } from "../trends/trends.ai.js";
import { firstJson } from "../trends/trends.rules.js";
import { SITES, Site } from "./community.rules.js";

export const MODEL = process.env.COMMUNITY_MODEL || SOCIAL_MODEL;
export const EST_DRAFT_INR = 2;

const STYLE: Record<Site, string> = {
  quora: "A Quora answer of 150 to 300 words. Practical, step-by-step help first; short paragraphs; no headings.",
  reddit: "A Reddit comment of 80 to 200 words. Plain and conversational, like a helpful local; no marketing tone, no headings.",
  facebook: "A reply in a Facebook group of 40 to 100 words. Friendly and to the point.",
};

export async function draftAnswer(
  p: {
    site: Site; city: string; title: string; snippet?: string | null; profileName: string | null; roleLine: string;
    link: string | null; waCode: string; insightPack: string; brandFacts: string; groupRules?: string | null;
  },
  rate: number,
): Promise<{ answer: string; inr: number }> {
  const linkRule =
    p.site === "facebook"
      ? `You may end with "WhatsApp ${p.waCode}"${p.link ? ` or the link ${p.link}` : ""}, only one of them${p.groupRules ? `, and only if the group rules allow it (rules: ${p.groupRules})` : ""}.`
      : p.link
        ? `You may include the link ${p.link} once, only where it genuinely helps (e.g. "more detail here"). No other links.`
        : "Do not include any link.";
  const prompt = `You are ${p.profileName ? `${p.profileName}, who works at Life Circle` : "a staff member at Life Circle"}, a home care company in India (caregivers, nurses and attendants at home for elderly people). You are answering a question on ${SITES[p.site].label} from someone in or around ${p.city}.

Question / post: ${p.title}
${p.snippet ? `More context: ${p.snippet}\n` : ""}
BRAND FACTS (the only facts about Life Circle you may state):
${p.brandFacts}

INSIGHT PACK (anonymised numbers from our own work; you may use at most one, exactly as given, or none):
${p.insightPack}

Format: ${STYLE[p.site]}
Rules:
- Answer the actual question honestly and helpfully first, as if Life Circle did not exist: what to look for, questions to ask any provider, typical options in India.
- Mention Life Circle at most once, briefly, after the helpful part.
- The last line must be exactly: "${p.roleLine}"
- ${linkRule}
- No medical advice (no doses, diagnoses, cure or recovery promises), no "the best", "No. 1" or "100%".
- Never say "salary" about caregivers: they are independent professionals paid for work done.
- No invented numbers, prices, awards or testimonials. Never name or criticise other companies. No phone numbers, no hashtags, no emojis.

Return only JSON: {"answer":"..."}`;
  const r = await complete(MODEL, `seo.community_${p.site}`, prompt, 1200, rate);
  const raw = firstJson(r.text) as any;
  const answer = String(raw?.answer ?? "").replace(/\r/g, "").trim().slice(0, 6000);
  if (!answer) throw new Error("The draft came back empty");
  return { answer, inr: r.inr };
}
