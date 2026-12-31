import { canonicalJson, sha256Hex } from "../reviewItems";
import { sectionText, type ApprovedScriptInput } from "../sourceSpanResolver";
import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";

/**
 * Pre-15C Milestone P3A (OFFLINE). Deterministic, application-owned sentence index of the approved script.
 *
 * TRUST: sentence ids, offsets and source text are produced HERE and nowhere else. A language model only ever
 * SELECTS ids from this index; it never supplies text for an exact quote, offsets or a fingerprint.
 *
 * OFFSETS: UTF-16 code units (JavaScript string indices), relative to `sectionText` = `heading + "\n" + content`
 * (the P1 convention). `endOffset` is exclusive. For every unit: `sectionText.slice(start, end) === text`.
 *
 * SEGMENTATION POLICY (`seg-policy-1`), deterministic and documented. It is not a general tokenizer:
 *  1. The heading is one unit (kind "heading", ordinal 0) when it is not blank.
 *  2. `content` is split at every newline first (a line never continues into the next line).
 *  3. Inside a line, leading/trailing whitespace is excluded from spans; inner whitespace is never touched.
 *  4. A run of terminators (. ! ? … and the full-width 。！？) plus any closing quotes/brackets ends a sentence when it is
 *     followed by whitespace or the end of the line; full-width terminators end a sentence without whitespace.
 *  5. A period is NOT a boundary (the text stays together, exactly preserved) when it follows a number-only list marker
 *     ("1."), a single capital letter (an initial), or a known abbreviation (e.g., i.e., Mr., Dr., vs., ...), or when the
 *     next word starts with a lowercase letter. Decimals ("3.5") and domains have no following whitespace, so they never split.
 *  6. An ellipsis, ! or ? followed by whitespace always ends a sentence.
 * Fallback for every ambiguous case is to KEEP the text together. Text is never reconstructed or normalised.
 * After segmentation the indexer verifies: spans are ordered and disjoint, each slice equals its text, and every
 * non-whitespace character of the content is covered by exactly one span. Any violation throws.
 */
export const SENTENCE_INDEX_VERSION = "sentence-index-1";
export const SEGMENTATION_POLICY_VERSION = "seg-policy-1";

export interface IndexedSentence {
  /** `<8 hex of the script fingerprint>-S<nnn>`; generated only by this module. */
  id: string;
  sectionId: string;
  kind: "heading" | "sentence";
  /** 0 for the heading, then 1.. for content sentences in order. */
  ordinal: number;
  startOffset: number;
  endOffset: number;
  text: string;
}

export interface SentenceIndex {
  indexVersion: typeof SENTENCE_INDEX_VERSION;
  segmentationPolicy: typeof SEGMENTATION_POLICY_VERSION;
  scriptVersionId: string;
  scriptFingerprint: string;
  idPrefix: string;
  sentences: IndexedSentence[];
}

export class SentenceIndexError extends Error {
  readonly diagnostics: PlannerDiagnostic[];
  constructor(diagnostics: PlannerDiagnostic[]) {
    super(diagnostics.map((d) => `${d.code}: ${d.message}`).join("; "));
    this.name = "SentenceIndexError";
    this.diagnostics = diagnostics;
  }
}

/** Binds the index to the exact script version AND the exact content of every section. */
export function scriptFingerprint(script: ApprovedScriptInput): string {
  return sha256Hex(
    canonicalJson({
      scriptVersionId: script.scriptVersionId,
      sections: script.sections.map((s) => ({
        id: s.id ?? null,
        heading: s.heading,
        content: s.content,
      })),
    }),
  );
}

const TERMINATORS = new Set([".", "!", "?", "…", "。", "！", "？"]);
const FULL_WIDTH_TERMINATORS = new Set(["。", "！", "？"]);
const CLOSERS = new Set(['"', "'", "”", "’", ")", "]", "}", "»", "」", "』"]);
const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "vs",
  "e.g",
  "i.e",
  "approx",
  "inc",
  "ltd",
  "st",
  "no",
  "fig",
]);
const isWs = (c: string): boolean => /\s/u.test(c);

export interface Span {
  start: number;
  end: number;
}

function isNonBoundaryPeriod(
  content: string,
  segStart: number,
  periodAt: number,
  after: number,
  lineEnd: number,
): boolean {
  const before = content.slice(segStart, periodAt);
  if (/^\d{1,3}$/.test(before)) return true; // list marker "1."
  const m = /([A-Za-z][A-Za-z.]*)$/.exec(before);
  if (m) {
    const tok = m[1] as string;
    if (/^[A-Z]$/.test(tok)) return true; // an initial
    if (ABBREVIATIONS.has(tok.toLowerCase())) return true;
  }
  let j = after;
  while (j < lineEnd && isWs(content[j] as string)) j++;
  return j < lineEnd && /[a-z]/.test(content[j] as string);
}

function segmentLine(content: string, from: number, to: number, out: Span[]): void {
  let a = from;
  let b = to;
  while (a < b && isWs(content[a] as string)) a++;
  while (b > a && isWs(content[b - 1] as string)) b--;
  if (a >= b) return;
  let segStart = a;
  let k = a;
  while (k < b) {
    const c = content[k] as string;
    if (!TERMINATORS.has(c)) {
      k++;
      continue;
    }
    let e = k;
    while (e + 1 < b && TERMINATORS.has(content[e + 1] as string)) e++;
    let f = e;
    while (f + 1 < b && CLOSERS.has(content[f + 1] as string)) f++;
    const atEnd = f + 1 >= b;
    const next = atEnd ? "" : (content[f + 1] as string);
    const fullWidth = FULL_WIDTH_TERMINATORS.has(content[e] as string);
    if (!(atEnd || fullWidth || isWs(next))) {
      k = f + 1;
      continue;
    }
    if (
      !atEnd &&
      !fullWidth &&
      c === "." &&
      e === k &&
      isNonBoundaryPeriod(content, segStart, k, f + 1, b)
    ) {
      k = f + 1;
      continue;
    }
    out.push({ start: segStart, end: f + 1 });
    segStart = f + 1;
    while (segStart < b && isWs(content[segStart] as string)) segStart++;
    k = segStart;
  }
  if (segStart < b) out.push({ start: segStart, end: b });
}

/** Spans (relative to `content`) of the sentences of one section body. */
export function segmentContent(content: string): Span[] {
  const spans: Span[] = [];
  let lineStart = 0;
  while (lineStart <= content.length) {
    let lineEnd = content.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = content.length;
    segmentLine(content, lineStart, lineEnd, spans);
    lineStart = lineEnd + 1;
  }
  return spans;
}

export function buildSentenceIndex(script: ApprovedScriptInput): SentenceIndex {
  const problems: PlannerDiagnostic[] = [];
  if (typeof script.scriptVersionId !== "string" || script.scriptVersionId.trim() === "")
    problems.push(blocking("index-script-invalid", "scriptVersionId", "scriptVersionId is empty"));
  const seen = new Set<string>();
  script.sections.forEach((s, i) => {
    if (typeof s.id !== "string" || s.id === "")
      problems.push(blocking("index-script-invalid", `sections[${i}].id`, "section has no id"));
    else if (seen.has(s.id))
      problems.push(
        blocking("index-script-invalid", `sections[${i}].id`, `duplicate section id "${s.id}"`),
      );
    else seen.add(s.id);
  });
  if (problems.length) throw new SentenceIndexError(problems);

  const fp = scriptFingerprint(script);
  const prefix = fp.slice(0, 8);
  const sentences: IndexedSentence[] = [];
  let n = 0;
  const nextId = () => `${prefix}-S${String(++n).padStart(3, "0")}`;

  script.sections.forEach((section, si) => {
    const sectionId = section.id as string;
    const text = sectionText(section);
    const push = (
      kind: "heading" | "sentence",
      ordinal: number,
      start: number,
      end: number,
    ): void => {
      sentences.push({
        id: nextId(),
        sectionId,
        kind,
        ordinal,
        startOffset: start,
        endOffset: end,
        text: text.slice(start, end),
      });
    };
    // heading unit
    const h = section.heading;
    let hs = 0;
    let he = h.length;
    while (hs < he && isWs(h[hs] as string)) hs++;
    while (he > hs && isWs(h[he - 1] as string)) he--;
    if (he > hs) push("heading", 0, hs, he);
    // content units
    const base = h.length + 1;
    const spans = segmentContent(section.content);
    let prevEnd = -1;
    let covered = 0;
    spans.forEach((sp, k) => {
      const start = base + sp.start;
      const end = base + sp.end;
      if (sp.end <= sp.start || start < prevEnd || text.slice(start, end).trim() === "")
        problems.push(
          blocking(
            "index-invariant-violated",
            `sections[${si}]`,
            `invalid or overlapping span at ordinal ${k + 1}`,
          ),
        );
      prevEnd = end;
      covered += section.content.slice(sp.start, sp.end).replace(/\s/gu, "").length;
      push("sentence", k + 1, start, end);
    });
    const nonWs = section.content.replace(/\s/gu, "").length;
    if (covered !== nonWs)
      problems.push(
        blocking(
          "index-invariant-violated",
          `sections[${si}]`,
          "some non-whitespace content is not covered by exactly one sentence",
        ),
      );
  });
  if (problems.length) throw new SentenceIndexError(problems);

  // Final consistency check: every unit equals its slice and ids are unique.
  const ids = new Set<string>();
  for (const s of sentences) {
    const section = script.sections.find((x) => x.id === s.sectionId);
    if (
      !section ||
      sectionText(section).slice(s.startOffset, s.endOffset) !== s.text ||
      ids.has(s.id)
    )
      throw new SentenceIndexError([
        blocking("index-invariant-violated", s.id, "a unit does not equal its source slice"),
      ]);
    ids.add(s.id);
  }
  return {
    indexVersion: SENTENCE_INDEX_VERSION,
    segmentationPolicy: SEGMENTATION_POLICY_VERSION,
    scriptVersionId: script.scriptVersionId,
    scriptFingerprint: fp,
    idPrefix: prefix,
    sentences,
  };
}

/**
 * Re-derives the index from the script and compares it with the one supplied. A different script / version gives
 * `script-index-mismatch`; any other difference (edited text, offsets, ids, metadata) gives `index-tampered`.
 */
export function verifyIndexAgainstScript(
  script: ApprovedScriptInput,
  index: SentenceIndex,
): PlannerDiagnostic[] {
  let fresh: SentenceIndex;
  try {
    fresh = buildSentenceIndex(script);
  } catch (e) {
    return e instanceof SentenceIndexError
      ? e.diagnostics
      : [blocking("index-script-invalid", "script", "the script could not be indexed")];
  }
  if (
    !index ||
    index.scriptFingerprint !== fresh.scriptFingerprint ||
    index.scriptVersionId !== fresh.scriptVersionId
  )
    return [
      blocking(
        "script-index-mismatch",
        "index",
        "the sentence index was not built from this exact script version and content",
      ),
    ];
  if (canonicalJson(index) !== canonicalJson(fresh))
    return [
      blocking(
        "index-tampered",
        "index",
        "the sentence index differs from the index derived from the script",
      ),
    ];
  return [];
}
