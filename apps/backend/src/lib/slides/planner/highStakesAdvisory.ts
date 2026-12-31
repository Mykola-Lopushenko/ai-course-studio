import type { SentenceIndex } from "./sentenceIndexer";
import type { SlidePlanDraft } from "./slidePlanDraftSchema";
import { warning, type PlannerDiagnostic } from "./plannerDiagnostics";

/**
 * A4-R3-1 (D8). A NON-BLOCKING, PURE advisory over an untrusted planner DRAFT and the application's sentence index.
 * It points a human reviewer at narrated sentences that contain an indicator of detail that often matters (a number, a
 * negation, a condition, an exception, an obligation) when that detail is not visible on any slide, or when a
 * faithful-summary that cites such a sentence does not repeat the indicator.
 *
 * WHAT THIS IS NOT: it is a lexical heuristic. It does not understand meaning. It will miss important details that
 * contain none of the listed indicators, and it will flag details that are harmless. A quiet result is NOT evidence that
 * the slides are faithful, and a flag is NOT evidence that they are not. It never returns a blocking diagnostic, never
 * changes validation state, never creates or resolves a review item, never approves anything, and is not a substitute
 * for source grounding (the real validator) or for the human review the application already requires.
 *
 * It is deliberately NOT attached to the shared validator: that would change validation output for plans the render
 * and approval flows recompute. A later phase may surface the returned warnings next to the existing review items.
 */
export const HIGH_STAKES_ADVISORY_VERSION = "r3-1-high-stakes-advisory-1";

export const MAX_ADVISORIES = 50;

interface Indicator {
  label: string;
  re: RegExp;
}

// Whole-word, case-insensitive. "if" alone is intentionally absent: it is far too common to be useful.
const INDICATORS: readonly Indicator[] = [
  { label: "number", re: /\d/ },
  { label: "negation", re: /\b(?:not|never|no|none|cannot|without|neither|nor)\b|n['’]t\b/i },
  {
    label: "condition-or-exception",
    re: /\b(?:unless|except|exception|only if|provided that|as long as|otherwise)\b/i,
  },
  {
    label: "obligation-or-limit",
    re: /\b(?:must|shall|required|requires|prohibited|forbidden|at least|at most|no more than|no later than|up to)\b/i,
  },
];

export function indicatorsIn(text: string): string[] {
  return INDICATORS.filter((i) => i.re.test(text)).map((i) => i.label);
}

const digitRuns = (text: string): string[] =>
  (text.match(/\d[\d,.]*/g) ?? []).map((d) => d.replace(/[,.]+$/g, "").replace(/,/g, ""));

/** Returns advisories as `warning` diagnostics. Never throws on a well-formed draft; unknown sentence ids are ignored. */
export function detectHighStakesAdvisories(input: {
  index: SentenceIndex;
  draft: SlidePlanDraft;
}): PlannerDiagnostic[] {
  const byId = new Map(input.index.sentences.map((s) => [s.id, s] as const));
  const out: PlannerDiagnostic[] = [];

  // Every sentence cited by any visible title or element, on any slide.
  const visible = new Set<string>();
  for (const s of input.draft.slides) {
    for (const id of s.title.sentenceIds) visible.add(id);
    for (const e of s.elements) for (const id of e.sentenceIds ?? []) visible.add(id);
  }

  input.draft.slides.forEach((slide, si) => {
    // (1) narrated by this slide, but not cited by any visible text anywhere.
    const reported = new Set<string>();
    (slide.narration ?? []).forEach((n, ni) => {
      for (const id of n.sentenceIds) {
        const sentence = byId.get(id);
        if (!sentence || sentence.kind !== "sentence" || visible.has(id) || reported.has(id)) continue;
        const found = indicatorsIn(sentence.text);
        if (found.length === 0) continue;
        reported.add(id);
        out.push(
          warning(
            "advisory-narrated-detail-not-visible",
            `slides[${si}].narration[${ni}]`,
            `narrated sentence ${id} contains ${found.join(", ")} and does not appear in any visible slide text; confirm the narration alone is enough`,
          ),
        );
      }
    });

    // (2) a faithful-summary that cites a sentence with an indicator but does not repeat it.
    const check = (path: string, provenance: string, text: string | undefined, ids: readonly string[]) => {
      if (provenance !== "faithful-summary" || text === undefined) return;
      const cited = ids.map((id) => byId.get(id)).filter((s) => s !== undefined);
      const missing = new Set<string>();
      for (const sentence of cited) {
        if (sentence.kind !== "sentence") continue;
        for (const label of indicatorsIn(sentence.text)) {
          if (label === "number") {
            const have = new Set(digitRuns(text));
            if (digitRuns(sentence.text).some((d) => !have.has(d))) missing.add("number");
          } else if (!INDICATORS.find((i) => i.label === label)?.re.test(text)) {
            missing.add(label);
          }
        }
      }
      if (missing.size > 0)
        out.push(
          warning(
            "advisory-summary-may-omit-detail",
            path,
            `a summary cites source text containing ${[...missing].join(", ")} that the summary does not repeat; confirm no condition, exception or figure was lost`,
          ),
        );
    };
    check(`slides[${si}].title`, slide.title.provenance, slide.title.text, slide.title.sentenceIds);
    slide.elements.forEach((e, ei) =>
      check(`slides[${si}].elements[${ei}]`, e.provenance, e.text, e.sentenceIds ?? []),
    );
  });

  return out.slice(0, MAX_ADVISORIES);
}
