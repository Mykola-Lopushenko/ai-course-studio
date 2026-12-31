import type { ScriptSection } from "@ai-course-builder/shared";

/**
 * Pre-15C Milestone P1. Deterministic quote -> script span resolver.
 *
 * The planner supplies a `sectionId` and an exact `quote`. It never supplies
 * authoritative offsets: THIS module computes them from the approved script. No
 * LLM, no fuzzy matching, no network, no filesystem.
 *
 * OFFSET CONVENTION
 *  - Offsets are JavaScript UTF-16 code-unit indices (what `String.prototype.indexOf`/`slice` use),
 *    NOT Unicode code points. A character outside the BMP (e.g. an emoji) counts as 2.
 *  - Offsets are relative to the SECTION TEXT, defined as `${heading}\n${content}` (see `sectionText`),
 *    not to the whole script and not to `content` alone. The heading is therefore addressable (slide titles
 *    are usually section headings) and `contentRange` gives the narratable body.
 *  - `endOffset` is exclusive, so `sectionText(section).slice(startOffset, endOffset) === quote`.
 *
 * MATCHING RULES
 *  - Exact, case-sensitive, whitespace- and punctuation-sensitive. Nothing is trimmed or normalised.
 *  - The search is limited to the declared section. Other sections are never searched.
 *  - Overlapping matches are counted (the quote "aa" occurs twice in "aaa").
 *  - More than one match is `ambiguous`; the first match is never silently chosen.
 */

export type ResolutionStatus = "unique" | "ambiguous" | "missing" | "bad-section" | "empty-quote";

export interface ApprovedScriptInput {
  /** The approved ScriptVersion id supplied by the application (never taken from the plan). */
  scriptVersionId: string;
  sections: ScriptSection[];
}

/** Only these two fields of a reference are read. Any other property (e.g. forged offsets) is ignored here. */
export interface SourceRefInput {
  sectionId: string;
  quote: string;
}

export interface ResolvedSpan {
  sectionId: string;
  status: ResolutionStatus;
  /** Set only when `status === "unique"`. UTF-16 code units, relative to `sectionText`. */
  startOffset: number | null;
  endOffset: number | null;
  matchCount: number;
  /** Start offsets of up to the first 10 matches (diagnostic; also set for `ambiguous`). */
  matchOffsets: number[];
  /** Human-readable reason. Never contains script text. */
  diagnostic: string;
}

export const MAX_REPORTED_MATCHES = 10;

export function sectionText(section: Pick<ScriptSection, "heading" | "content">): string {
  return `${section.heading}\n${section.content}`;
}

/** The narratable body of a section (its `content`), as offsets into `sectionText`. Empty when content is empty. */
export function contentRange(section: Pick<ScriptSection, "heading" | "content">): {
  start: number;
  end: number;
} {
  const start = section.heading.length + 1;
  return { start, end: start + section.content.length };
}

/** Finds a section by id. Returns `duplicate` if the approved script itself has two sections with that id. */
export function findSection(
  script: ApprovedScriptInput,
  sectionId: string,
): { section: ScriptSection; index: number } | "missing" | "duplicate" {
  let found: { section: ScriptSection; index: number } | null = null;
  for (let i = 0; i < script.sections.length; i++) {
    const s = script.sections[i];
    if (s && s.id === sectionId) {
      if (found) return "duplicate";
      found = { section: s, index: i };
    }
  }
  return found ?? "missing";
}

export function resolveSourceRef(script: ApprovedScriptInput, ref: SourceRefInput): ResolvedSpan {
  const sectionId = typeof ref?.sectionId === "string" ? ref.sectionId : "";
  const quote = ref?.quote;
  const base = {
    sectionId,
    startOffset: null,
    endOffset: null,
    matchCount: 0,
    matchOffsets: [] as number[],
  };

  if (typeof quote !== "string" || quote.length === 0) {
    return { ...base, status: "empty-quote", diagnostic: "the quote is empty or not a string" };
  }
  const found = sectionId ? findSection(script, sectionId) : "missing";
  if (found === "missing")
    return {
      ...base,
      status: "bad-section",
      diagnostic: `section "${sectionId}" does not exist in the approved script`,
    };
  if (found === "duplicate")
    return {
      ...base,
      status: "bad-section",
      diagnostic: `section id "${sectionId}" is not unique in the approved script`,
    };

  const haystack = sectionText(found.section);
  const offsets: number[] = [];
  let count = 0;
  for (let i = haystack.indexOf(quote); i !== -1; i = haystack.indexOf(quote, i + 1)) {
    count++;
    if (offsets.length < MAX_REPORTED_MATCHES) offsets.push(i);
  }
  if (count === 0)
    return {
      ...base,
      status: "missing",
      diagnostic: `the quote does not occur (exact match) in section "${sectionId}"`,
    };
  if (count > 1)
    return {
      ...base,
      status: "ambiguous",
      matchCount: count,
      matchOffsets: offsets,
      diagnostic: `the quote occurs ${count} times in section "${sectionId}"; refusing to choose one`,
    };
  const start = offsets[0] as number;
  return {
    ...base,
    status: "unique",
    startOffset: start,
    endOffset: start + quote.length,
    matchCount: 1,
    matchOffsets: offsets,
    diagnostic: "unique exact match",
  };
}
