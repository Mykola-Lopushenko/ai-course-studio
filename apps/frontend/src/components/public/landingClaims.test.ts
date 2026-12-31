import { describe, expect, it } from "vitest";
import {
  FAQ_CONTENT,
  FEATURES_CONTENT,
  FINAL_CTA_CONTENT,
  FOOTER_CONTENT,
  HERO_CONTENT,
  HOW_IT_WORKS_CONTENT,
  PRICING_COPY,
  PUBLIC_NAV_ITEMS,
  SHOWCASE_CONTENT,
  SIGN_IN_BRAND_CONTENT,
} from "./landingContent";

/**
 * Marketing-truth regression guard (UX-2G, D4/D15, finding M-01).
 *
 * It inspects the actual public copy definitions. Passing is NOT proof that the
 * marketing is accurate overall: it only guards the specific unsupported claims
 * the audit identified and checks that the capabilities that ARE advertised are
 * stated with the qualifiers they need. Rendered text is checked separately in
 * LandingPage.test.tsx.
 */

/** Every string reachable from the content definitions (icons and other functions are skipped). */
function collectStrings(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, into));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => collectStrings(item, into));
  return into;
}

const ALL_COPY = collectStrings([
  HERO_CONTENT,
  SHOWCASE_CONTENT,
  HOW_IT_WORKS_CONTENT,
  FEATURES_CONTENT,
  PRICING_COPY,
  FAQ_CONTENT,
  FINAL_CTA_CONTENT,
  FOOTER_CONTENT,
  SIGN_IN_BRAND_CONTENT,
  PUBLIC_NAV_ITEMS,
]);

const UNSUPPORTED: ReadonlyArray<[string, RegExp]> = [
  ["finished video courses / video lessons", /video/i],
  ["complete course export packages", /export/i],
  ["platform-specific packages and named platforms", /udemy|skillshare|teachable|thinkific|kajabi|corporate lms|youtube|platform[- ]specific|formatted for/i],
  ["automatic LMS upload", /\blms\b|auto(matic(ally)?)? upload|upload to your/i],
  ["guaranteed course creation times", /hours?,? not months|in hours|within hours|within minutes|in minutes|~\s*\d+\s*min|\b\d+\s*(min|minutes|hours?)\b|overnight|instantly|in a day|in a weekend/i],
  ["guaranteed uniqueness", /unique|original content|plagiari|undetectable/i],
  ["exclusive ownership guarantees", /\byou own\b|ownership|exclusive|copyright|royalt/i],
  ["refund promises", /refund|money[- ]back|guarantee/i],
  ["invented social proof", /testimonial|\bcustomers?\b|\busers?\b.*\blove|\brated\b|\d[\d,.]*\s*(stars?|reviews?)|★|trusted by|join \d|thousands|millions/i],
  ["certifications and accreditation", /certif|accredit|\bISO\b|\bSOC\s?2\b|gdpr/i],
  ["guaranteed outcomes", /\bearn(s|ing|ings)?\b|revenue|income|make money|sell more|guaranteed|pass (the|your) exam|get hired/i],
  ["Slides V2 / slide plan generation", /slides? v2|slide[- ]plan|\bv2\b/i],
  ["fake urgency, discounts or popularity", /limited time|hurry|countdown|only \d+ left|% off|discount|save \$?\d|best value|most popular|bestseller|per[- ]credit/i],
  ["subscription plans", /per month|monthly plan|\/\s?mo\b|annual plan|cancel anytime|free trial/i],
  ["fabricated legal text", /terms of service|privacy policy|by continuing you agree/i],
];

describe("unsupported public claims stay out of the content definitions", () => {
  it("has real copy to inspect (the guard is not vacuous)", () => {
    expect(ALL_COPY.length).toBeGreaterThan(40);
  });

  it.each(UNSUPPORTED)("contains no %s", (_label, pattern) => {
    const offending = ALL_COPY.filter((text) => pattern.test(text));
    expect(offending).toEqual([]);
  });

  it("contains no hard-coded dollar amounts (prices come only from the shared catalog)", () => {
    expect(ALL_COPY.filter((text) => /\$\s?\d/.test(text))).toEqual([]);
  });
});

describe("advertised capabilities are stated accurately", () => {
  it("qualifies every mention of narration as optional or conditional on being enabled", () => {
    const mentions = ALL_COPY.filter((text) => /narrat/i.test(text));
    expect(mentions.length).toBeGreaterThan(0);
    for (const text of mentions) expect(text).toMatch(/optional|where (it is |narration is )?enabled|optionally/i);
  });

  it("describes downloads only as per-lesson PPTX and (where enabled) MP3", () => {
    const text = ALL_COPY.join("\n");
    expect(text).toMatch(/PPTX/);
    expect(text).toMatch(/MP3/);
    for (const faq of FAQ_CONTENT.items.filter((item) => /download/i.test(item.question))) {
      expect(faq.answer).toMatch(/per lesson/i);
      expect(faq.answer).toMatch(/where narration is enabled/i);
    }
  });

  it("describes slides as editable and created from an approved script, never as finished or guaranteed", () => {
    const slideCopy = ALL_COPY.filter((text) => /slide/i.test(text));
    expect(slideCopy.length).toBeGreaterThan(0);
    for (const text of slideCopy) expect(text).not.toMatch(/professional|ready to present|ready to publish|for every lesson/i);
    expect(FEATURES_CONTENT.features.find((f) => /presentations/i.test(f.title))?.body).toMatch(/approved lesson script/i);
  });

  it("states that estimates are shown before supported paid steps and that failed jobs release credits", () => {
    const faq = Object.fromEntries(FAQ_CONTENT.items.map((item) => [item.question, item.answer]));
    expect(faq["How do generation estimates work?"]).toMatch(/estimated credit cost/i);
    expect(faq["How do generation estimates work?"]).toMatch(/supported paid generation step/i);
    expect(faq["What happens to my credits if a generation fails?"]).toMatch(/reserved .* released/i);
  });

  it("tells visitors to review AI-generated content before publishing", () => {
    expect(ALL_COPY.some((text) => /review/i.test(text) && /AI/.test(text))).toBe(true);
    expect(FAQ_CONTENT.items.some((item) => /review ai-generated content/i.test(item.question))).toBe(true);
  });

  it("describes credits as one-time purchases, not a subscription", () => {
    expect(PRICING_COPY.body).toMatch(/one-time purchases, not a subscription/i);
    expect(FAQ_CONTENT.items.find((item) => /subscription/i.test(item.question))?.answer).toMatch(/one-time/i);
  });

  it("keeps the feature list to the five supported capabilities", () => {
    expect(FEATURES_CONTENT.features.map((feature) => feature.title)).toEqual([
      "Course planning and outline",
      "Lesson script generation",
      "AI-assisted script editing",
      "Editable lesson presentations",
      "Optional research and narration",
    ]);
  });

  it("keeps the how-it-works flow to the four supported stages without any timing", () => {
    expect(HOW_IT_WORKS_CONTENT.steps.map((step) => step.title)).toEqual([
      "Define your course",
      "Build and review your outline",
      "Generate and refine lesson scripts",
      "Create editable slides and optional narration",
    ]);
  });

  it("labels the showcase as an illustration rather than a screenshot", () => {
    expect(SHOWCASE_CONTENT.caption).toMatch(/illustrative workspace preview/i);
    expect(SHOWCASE_CONTENT.caption).toMatch(/not a screenshot/i);
  });
});
