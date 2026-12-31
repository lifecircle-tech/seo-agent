import { test } from "node:test";
import assert from "node:assert/strict";
import { faqFromHtml, faqSchema } from "./faq-schema.js";

test("FAQ questions come from question headings in the article, with their text as answers", () => {
  const html = `<html><body><nav><h3>Menu?</h3></nav><article>
    <h2>Dementia care in Pune</h2><p>Intro text that is long enough.</p>
    <h3>How soon can a caregiver start?</h3><p>Usually within three days of the first call.</p>
    <h3>Do caregivers speak Marathi?</h3><p>Many do; tell us the language you need</p><ul><li>and we match it.</li></ul>
    <h3>Short?</h3><p>no</p>
  </article><footer><h3>Contact us?</h3><p>Footer text long enough to count here.</p></footer></body></html>`;
  const items = faqFromHtml(html);
  assert.deepEqual(items.map((i) => i.question), ["How soon can a caregiver start?", "Do caregivers speak Marathi?"]);
  assert.match(items[1].answer, /and we match it/);
  const s = faqSchema(items)!;
  assert.equal(s["@type"], "FAQPage");
  assert.equal(faqSchema(items.slice(0, 1)), null);
});
