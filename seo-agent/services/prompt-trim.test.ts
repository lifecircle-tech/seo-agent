import { test } from "node:test";
import assert from "node:assert/strict";
import { linkCandidates, linkList } from "./prompt-trim.js";

test("keeps the pages that share words with the hints, capped, URLs only", () => {
  const pages = [
    { url: "https://lifecircle.in/about-us/" },
    { url: "https://lifecircle.in/home-nursing-pune/" },
    { url: "https://lifecircle.in/dementia-care-pune/" },
    { url: "https://lifecircle.in/dementia-care-hyderabad/" },
    { url: "https://lifecircle.in/careers/" },
  ];
  assert.deepEqual(linkCandidates(pages, ["dementia care pune"], 2), [
    "https://lifecircle.in/dementia-care-pune/",
    "https://lifecircle.in/dementia-care-hyderabad/",
  ], "same topic (2 shared words) before same city (1)");
  assert.equal(linkCandidates(pages, [], 3).length, 3, "no hints: site order");
  assert.equal(linkList(pages, ["careers"], 1), "https://lifecircle.in/careers/");
});
