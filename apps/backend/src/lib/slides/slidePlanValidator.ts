import {
  slideSchema,
  type PlanReviewItem,
  type PlanReviewRisk,
  type PlanSourceRef,
  type PlanValidationState,
  type Slide,
  type SlidePlan,
} from "@ai-course-builder/shared";
import {
  buildReviewItem,
  groupLowRiskReviewItemsBySlide,
  sha256Hex,
  type ReviewGroup,
  type ReviewItemInput,
} from "./reviewItems";
import {
  contentRange,
  findSection,
  resolveSourceRef,
  sectionText,
  type ApprovedScriptInput,
  type ResolvedSpan,
} from "./sourceSpanResolver";

/**
 * Pre-15C Milestone P1. PURE, DETERMINISTIC pre-render validator for Slide Plan v2.
 *
 * - No network, no filesystem, no clock, no randomness, no LLM. Inputs are never mutated.
 * - Planner output is untrusted. The approved script version/sections come from the application.
 * - Nothing in the application calls this yet (P1 adds contracts and validators, not a workflow).
 *
 * WHAT A STATE MEANS
 *  FAIL                 at least one deterministic defect (invalid structure, unresolvable/ambiguous/misquoted source,
 *                       provider-generated text, ...). Blocks approval; cannot be overridden by a review decision.
 *  INCONCLUSIVE         the validator could not judge (unusable approved script, no v2 plan, legacy slides mixed in so
 *                       narration coverage is unknowable, internal error). Blocks approval; it is not approval.
 *  NEEDS_HUMAN_REVIEW   no deterministic defect, but at least one item requires a person (faithful summaries, declared
 *                       relationships, order differences, declared reuse/repeat). Each has its own ReviewItem.
 *  PASS                 no defects and nothing needs review.
 *  Precedence: FAIL > INCONCLUSIVE > NEEDS_HUMAN_REVIEW > PASS.
 *
 * WHAT THIS DOES NOT PROVE
 *  Exact quotes are verified deterministically. A faithful summary or a meaningful relation is NEVER proven by lexical
 *  checks; the heuristics below only catch obvious defects or raise risk indicators for the reviewer.
 */

export type ValidationLayer =
  | "schema"
  | "sourceFidelity"
  | "summaries"
  | "userAdditions"
  | "relations"
  | "narration"
  | "order"
  | "repetition"
  | "coverage"
  | "density";

export interface ValidationItem {
  layer: ValidationLayer;
  state: PlanValidationState;
  check: string;
  slideId: string | null;
  elementId: string | null;
  /** Never contains approved-script text beyond the planner's own short visible label. */
  message: string;
}

export interface ValidationWarning {
  slideId: string | null;
  check: string;
  message: string;
}

export interface DensityLimits {
  maxWordsPerSlide: number;
  maxElementsPerSlide: number;
  maxRelationsPerSlide: number;
}
export const DEFAULT_DENSITY_LIMITS: DensityLimits = {
  maxWordsPerSlide: 60,
  maxElementsPerSlide: 8,
  maxRelationsPerSlide: 6,
};

/** Application-controlled evidence that a user-approved addition was really approved. NEVER taken from the plan. */
export interface TrustedUserAdditionApproval {
  slideId: string;
  elementId: string;
  /** sha-256 hex of the exact addition text (see `userAdditionTextHash`). */
  textHash: string;
  approvedBy: string;
  approvedAt: string;
}
export const userAdditionTextHash = (text: string): string => sha256Hex(text);

export interface ValidateSlidePlansOptions {
  limits?: Partial<DensityLimits>;
  /** When true, density limit breaches are FAIL items instead of warnings. Default false (warnings only). */
  densityBlocking?: boolean;
  /** Require every non-empty script section to be narrated by some slide. Default true. */
  requireFullNarrationCoverage?: boolean;
  trustedUserAdditionApprovals?: readonly TrustedUserAdditionApproval[];
}

export interface ResolvedPlanSpans {
  title: ResolvedSpan[];
  elements: Record<string, ResolvedSpan[]>;
  relationSupport: Record<string, ResolvedSpan[]>;
  narration: ResolvedSpan[];
}

export interface PlanValidationResult {
  state: PlanValidationState;
  layers: Partial<Record<ValidationLayer, PlanValidationState>>;
  items: ValidationItem[];
  reviewItems: PlanReviewItem[];
  /** Presentation grouping of LOW-risk items only. The items above stay individually identifiable. */
  reviewGroups: ReviewGroup[];
  warnings: ValidationWarning[];
  /** Application-resolved spans (trusted output). Keyed by slide id. */
  resolved: Record<string, ResolvedPlanSpans>;
  stats: {
    slides: number;
    planSlides: number;
    legacySlides: number;
    elements: number;
    relations: number;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Summary heuristics (risk indicators, NOT proof of fidelity)
// ---------------------------------------------------------------------------------------------------------------

const STOP_WORDS = new Set(
  "a an the and or but of to in on for with by at from as is are was were be been it its this that these those you your we our they their can will may then than so if when while into out up".split(
    " ",
  ),
);
const STRENGTHENING = [
  "always",
  "never",
  "guarantee",
  "guarantees",
  "guaranteed",
  "everyone",
  "must",
  "proves",
  "proven",
  "ensures",
  "eliminates",
  "instantly",
  "completely",
  "only",
  "best",
  "all",
  "every",
  "100%",
];
const NEGATIONS = ["not", "no", "never", "without", "cannot", "none", "n't"];
const NUMBER_WORDS: Record<string, string> = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  hundred: "100",
  thousand: "1000",
};

const tokenize = (s: string): string[] =>
  s.toLowerCase().match(/[\p{L}\p{N}%]+(?:'[\p{L}]+)?/gu) ?? [];
const stem = (w: string): string => w.replace(/(ing|ed|ly|s)$/, "").replace(/e$/, "");
const contentStems = (s: string): Set<string> =>
  new Set(
    tokenize(s)
      .filter((w) => !STOP_WORDS.has(w))
      .map(stem),
  );
export const wordCount = (s: string): number => (s.trim() ? s.trim().split(/\s+/).length : 0);

/** Numbers mentioned in a text, with spelled-out numbers normalised ("three" and "3" are the same number). */
export function numbersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of tokenize(text)) {
    const digits = t.replace(/%$/, "").replace(/,/g, "");
    if (/^\d+(\.\d+)?$/.test(digits)) out.add(digits);
    else if (NUMBER_WORDS[t]) out.add(NUMBER_WORDS[t] as string);
  }
  return out;
}

export interface SummaryAnalysis {
  /** Explicitly identifiable defects: the summary FAILS. */
  hardFail: string[];
  /** Risk indicators raised to HIGH severity for the reviewer. */
  highRisk: string[];
  mediumRisk: string[];
  notes: string[];
}

export function analyzeSummary(summary: string, sourceText: string): SummaryAnalysis {
  const out: SummaryAnalysis = { hardFail: [], highRisk: [], mediumRisk: [], notes: [] };
  const srcTokens = new Set(tokenize(sourceText));
  const sumTokens = tokenize(summary);

  const srcNums = numbersIn(sourceText);
  const newNums = [...numbersIn(summary)].filter((n) => !srcNums.has(n));
  if (newNums.length)
    out.hardFail.push(
      `unsupported numerical claim (not in the cited source): ${newNums.join(", ")}`,
    );

  const strengthening = STRENGTHENING.filter((w) => sumTokens.includes(w) && !srcTokens.has(w));
  if (strengthening.length)
    out.highRisk.push(
      `absolute/strengthening wording not in the source: ${strengthening.join(", ")}`,
    );

  const srcNeg = NEGATIONS.some((w) => srcTokens.has(w));
  const sumNeg = NEGATIONS.some((w) => sumTokens.includes(w));
  if (srcNeg !== sumNeg) out.highRisk.push("negation differs between summary and source");

  const srcLower = sourceText.toLowerCase();
  const entities = summary
    .split(/\s+/)
    .slice(1)
    .filter(
      (w) =>
        /^\p{Lu}\p{Ll}+/u.test(w) && !srcLower.includes(w.replace(/[^\p{L}]/gu, "").toLowerCase()),
    );
  if (entities.length) out.highRisk.push(`possible new named entity: ${entities.join(", ")}`);

  const a = contentStems(summary);
  const b = contentStems(sourceText);
  const shared = [...a].filter((x) => b.has(x)).length;
  if (a.size > 0 && shared === 0)
    out.hardFail.push(
      "no content word shared with the cited source (it cannot be a summary of it)",
    );
  else if (a.size > 0 && shared / a.size < 0.34)
    out.highRisk.push(
      `low lexical overlap with the cited source (${Math.round((shared / a.size) * 100)}%)`,
    );

  if (wordCount(summary) > wordCount(sourceText))
    out.mediumRisk.push("the summary is longer than the quoted source");
  if (summary.trim() === sourceText.trim())
    out.notes.push("summary equals its source: it should be an exact-quote");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------------------------------------------

interface TextEntry {
  id: string; // "title" or element id
  isTitle: boolean;
  type: string;
  text: string;
  provenance: string;
  sources: PlanSourceRef[];
  allowRepeat: boolean;
  readingOrder: number | undefined;
  spans: ResolvedSpan[];
  /** Global script position of the first resolved span (section index, then offset). */
  pos: number | null;
}

interface NarrationRange {
  slideId: string;
  slideOrder: number;
  sectionIndex: number;
  start: number;
  end: number;
  reuse: boolean;
}

interface Ctx {
  script: ApprovedScriptInput;
  opts: {
    limits: DensityLimits;
    densityBlocking: boolean;
    requireCoverage: boolean;
    approvals: readonly TrustedUserAdditionApproval[];
  };
  items: ValidationItem[];
  reviews: PlanReviewItem[];
  warnings: ValidationWarning[];
  resolved: Record<string, ResolvedPlanSpans>;
  hashes: Map<string, string>;
}

const POS_STRIDE = 1_000_000_000;

function sectionHash(ctx: Ctx, sectionId: string): string {
  const cached = ctx.hashes.get(sectionId);
  if (cached) return cached;
  const found = findSection(ctx.script, sectionId);
  const h = typeof found === "object" ? sha256Hex(sectionText(found.section)) : "unresolved";
  ctx.hashes.set(sectionId, h);
  return h;
}
const hashesFor = (ctx: Ctx, refs: readonly PlanSourceRef[]): Record<string, string> => {
  const o: Record<string, string> = {};
  for (const r of refs) o[r.sectionId] = sectionHash(ctx, r.sectionId);
  return o;
};
const posOf = (ctx: Ctx, span: ResolvedSpan): number | null => {
  if (span.status !== "unique" || span.startOffset === null) return null;
  const f = findSection(ctx.script, span.sectionId);
  return typeof f === "object" ? f.index * POS_STRIDE + span.startOffset : null;
};

function add(
  ctx: Ctx,
  layer: ValidationLayer,
  state: PlanValidationState,
  check: string,
  slideId: string | null,
  elementId: string | null,
  message: string,
): void {
  ctx.items.push({ layer, state, check, slideId, elementId, message });
}

function review(
  ctx: Ctx,
  layer: ValidationLayer,
  check: string,
  elementId: string | null,
  input: Omit<ReviewItemInput, "scriptVersionId" | "sourceTextHashes">,
): void {
  const item = buildReviewItem({
    ...input,
    scriptVersionId: ctx.script.scriptVersionId,
    sourceTextHashes: hashesFor(ctx, input.sourceQuotes),
  });
  let id = item.id;
  for (let n = 2; ctx.reviews.some((r) => r.id === id); n++) id = `${item.id}#${n}`;
  ctx.reviews.push({ ...item, id });
  add(ctx, layer, "NEEDS_HUMAN_REVIEW", check, input.slideId, elementId, input.reason);
}

export function validateSlidePlans(
  slides: unknown,
  approvedScript: ApprovedScriptInput,
  options: ValidateSlidePlansOptions = {},
): PlanValidationResult {
  const ctx: Ctx = {
    script: approvedScript,
    opts: {
      limits: { ...DEFAULT_DENSITY_LIMITS, ...(options.limits ?? {}) },
      densityBlocking: options.densityBlocking ?? false,
      requireCoverage: options.requireFullNarrationCoverage ?? true,
      approvals: options.trustedUserAdditionApprovals ?? [],
    },
    items: [],
    reviews: [],
    warnings: [],
    resolved: {},
    hashes: new Map(),
  };
  const stats = { slides: 0, planSlides: 0, legacySlides: 0, elements: 0, relations: 0 };
  try {
    run(ctx, slides, stats);
  } catch {
    // Never let malformed data escape as an exception; the cause is deliberately not echoed (it may contain course content).
    add(
      ctx,
      "schema",
      "INCONCLUSIVE",
      "validator-error",
      null,
      null,
      "the validator hit an unexpected condition while reading the input; the plan could not be judged",
    );
  }
  return finish(ctx, stats);
}

function run(ctx: Ctx, rawSlides: unknown, stats: PlanValidationResult["stats"]): void {
  const script = ctx.script;
  if (
    !script ||
    typeof script.scriptVersionId !== "string" ||
    !script.scriptVersionId ||
    !Array.isArray(script.sections) ||
    script.sections.length === 0
  ) {
    add(
      ctx,
      "schema",
      "INCONCLUSIVE",
      "approved-script-invalid",
      null,
      null,
      "the approved script input is missing its version id or sections, so no source can be verified",
    );
    return;
  }
  if (!Array.isArray(rawSlides) || rawSlides.length === 0) {
    add(ctx, "schema", "INCONCLUSIVE", "no-slides", null, null, "there are no slides to validate");
    return;
  }
  stats.slides = rawSlides.length;

  // ---- 1. parse every slide with the real shared schema (strict plan) ----
  const parsed: { slide: Slide; index: number }[] = [];
  let anyUnparseable = false;
  rawSlides.forEach((raw: unknown, index: number) => {
    const p = slideSchema.safeParse(raw);
    if (p.success) {
      parsed.push({ slide: p.data, index });
      return;
    }
    anyUnparseable = true;
    const rid = (raw as { id?: unknown } | null)?.id;
    const slideId = typeof rid === "string" && rid ? rid : `#${index + 1}`;
    for (const issue of p.error.issues.slice(0, 25)) {
      const code =
        issue.code === "custom" ? (issue.params as { code?: string } | undefined)?.code : undefined;
      const inPlan = issue.path[0] === "plan";
      add(
        ctx,
        "schema",
        "FAIL",
        code ?? (inPlan ? "plan-schema" : "slide-schema"),
        slideId,
        null,
        `${issue.path.join(".") || "(slide)"}: ${issue.message}`,
      );
    }
  });

  // ---- 2. deck-level slide invariants (mirror the existing v1 invariants, no behaviour change there) ----
  const seenIds = new Set<string>();
  for (const { slide, index } of parsed) {
    if (seenIds.has(slide.id))
      add(
        ctx,
        "schema",
        "FAIL",
        "duplicate-slide-id",
        slide.id,
        null,
        `slide id "${slide.id}" is used more than once`,
      );
    seenIds.add(slide.id);
    if (!anyUnparseable && slide.order !== index + 1)
      add(
        ctx,
        "schema",
        "FAIL",
        "slide-order",
        slide.id,
        null,
        `slide order ${slide.order} is not sequential at position ${index + 1}`,
      );
  }

  const planSlides = parsed.filter((p) => p.slide.plan !== undefined);
  stats.planSlides = planSlides.length;
  stats.legacySlides = parsed.length - planSlides.length;
  if (planSlides.length === 0 && !anyUnparseable) {
    add(
      ctx,
      "schema",
      "INCONCLUSIVE",
      "no-plan",
      null,
      null,
      "no slide carries a v2 plan; nothing to validate",
    );
    return;
  }
  if (planSlides.length > 0 && stats.legacySlides > 0) {
    add(
      ctx,
      "coverage",
      "INCONCLUSIVE",
      "coverage-incomplete-legacy-slides",
      null,
      null,
      `${stats.legacySlides} slide(s) have no v2 plan, so narration coverage of the script cannot be established`,
    );
  }

  // ---- 3. per-slide validation ----
  const ranges: NarrationRange[] = [];
  const seenSpans = new Map<string, { slideId: string; elementId: string }>();
  for (const { slide } of planSlides) {
    const plan = slide.plan as SlidePlan;
    validateOnePlan(ctx, slide, plan, ranges, stats);
    // cross-slide repeated source spans (agenda chips are an intentional overview and exempt)
    const r = ctx.resolved[slide.id];
    for (const el of plan.elements) {
      if (el.type === "agenda-chip") continue;
      for (const sp of r?.elements[el.id] ?? []) {
        if (sp.status !== "unique") continue;
        const key = `${sp.sectionId}:${sp.startOffset}-${sp.endOffset}`;
        const prev = seenSpans.get(key);
        if (prev && prev.slideId !== slide.id) {
          review(ctx, "repetition", "cross-slide-repeat", el.id, {
            slideId: slide.id,
            category: "repetition",
            severity: "low",
            elementIds: [el.id],
            visibleContent: el.text ?? "",
            sourceQuotes: el.sources ?? [],
            reason: `the same script text is also shown on ${prev.slideId} (${prev.elementId})`,
            suggestedAction: "Confirm the repetition is intentional (for example a recap).",
            material: { other: `${prev.slideId}/${prev.elementId}` },
          });
        }
        seenSpans.set(key, { slideId: slide.id, elementId: el.id });
      }
    }
  }

  // ---- 4. narration: duplicates, coverage, order (deck-level) ----
  checkNarration(ctx, ranges, planSlides.length > 0 && stats.legacySlides === 0 && !anyUnparseable);
}

function textEntries(plan: SlidePlan): TextEntry[] {
  const base = (
    id: string,
    isTitle: boolean,
    type: string,
    e: {
      text?: string | null;
      provenance: string;
      sources?: PlanSourceRef[];
      allowRepeat?: boolean;
      readingOrder?: number;
    },
  ): TextEntry => ({
    id,
    isTitle,
    type,
    text: e.text ?? "",
    provenance: e.provenance,
    sources: e.sources ?? [],
    allowRepeat: e.allowRepeat === true,
    readingOrder: e.readingOrder,
    spans: [],
    pos: null,
  });
  return [
    base("title", true, "title", plan.title),
    ...plan.elements
      .filter((e) => e.provenance !== "decorative-non-text")
      .map((e) => base(e.id, false, e.type, e)),
  ];
}

function validateOnePlan(
  ctx: Ctx,
  slide: Slide,
  plan: SlidePlan,
  ranges: NarrationRange[],
  stats: PlanValidationResult["stats"],
): void {
  const sid = slide.id;
  const script = ctx.script;
  stats.elements += plan.elements.length;
  stats.relations += (plan.relations ?? []).length;
  const resolved: ResolvedPlanSpans = {
    title: [],
    elements: {},
    relationSupport: {},
    narration: [],
  };
  ctx.resolved[sid] = resolved;

  // script-version binding: never trust the id inside the plan
  if (plan.scriptVersionId !== script.scriptVersionId)
    add(
      ctx,
      "schema",
      "FAIL",
      "script-version",
      sid,
      null,
      `the plan targets script version "${plan.scriptVersionId}" but the approved version is "${script.scriptVersionId}"`,
    );
  if (slide.mapping.scriptVersionId !== script.scriptVersionId)
    add(
      ctx,
      "schema",
      "FAIL",
      "mapping-script-version",
      sid,
      null,
      `the slide mapping points at script version "${slide.mapping.scriptVersionId}", not the approved "${script.scriptVersionId}"`,
    );
  if (findSection(script, slide.mapping.scriptSectionId) === "missing")
    add(
      ctx,
      "schema",
      "FAIL",
      "mapping-section",
      sid,
      null,
      `the slide mapping points at unknown section "${slide.mapping.scriptSectionId}"`,
    );

  const entries = textEntries(plan);

  // ---- provenance / source checks ----
  for (const e of entries) {
    const label = e.isTitle ? "title" : e.id;
    if (e.provenance === "provider-generated-addition") {
      add(
        ctx,
        "sourceFidelity",
        "FAIL",
        "provider-addition",
        sid,
        e.id,
        `provider-generated text is a defect and is never trusted: ${JSON.stringify(e.text)}`,
      );
      continue;
    }
    if (e.provenance === "user-approved-addition") {
      const hash = userAdditionTextHash(e.text);
      const ok = ctx.opts.approvals.some(
        (a) =>
          a.slideId === sid &&
          a.elementId === e.id &&
          a.textHash === hash &&
          !!a.approvedBy &&
          !!a.approvedAt,
      );
      if (ok)
        add(
          ctx,
          "userAdditions",
          "PASS",
          "user-addition",
          sid,
          e.id,
          "an application-controlled approval record exists for this exact text",
        );
      else
        add(
          ctx,
          "userAdditions",
          "FAIL",
          "user-addition-unapproved",
          sid,
          e.id,
          `no application-controlled approval record for the user-approved addition ${JSON.stringify(e.text)}; a plan cannot approve itself`,
        );
      continue;
    }
    // exact-quote | faithful-summary
    if (e.sources.length === 0) {
      add(
        ctx,
        "sourceFidelity",
        "FAIL",
        "missing-source",
        sid,
        e.id,
        `${e.provenance} ${label} has no source reference: ${JSON.stringify(e.text)}`,
      );
      continue;
    }
    const spans = e.sources.map((s) => resolveSourceRef(script, s));
    if (e.isTitle) resolved.title.push(...spans);
    else resolved.elements[e.id] = spans;
    const bad = spans.filter((s) => s.status !== "unique");
    if (bad.length) {
      for (const b of bad)
        add(
          ctx,
          "sourceFidelity",
          "FAIL",
          `source-${b.status}`,
          sid,
          e.id,
          `${label}: ${b.diagnostic}`,
        );
      continue;
    }
    e.spans = spans;
    const first = spans.map((s) => posOf(ctx, s)).filter((p): p is number => p !== null);
    e.pos = first.length ? Math.min(...first) : null;

    if (e.provenance === "exact-quote") {
      const only = e.sources[0];
      if (e.sources.length !== 1 || !only || only.quote !== e.text)
        add(
          ctx,
          "sourceFidelity",
          "FAIL",
          "exact-mismatch",
          sid,
          e.id,
          `${label}: exact-quote text ${JSON.stringify(e.text)} is not identical to its single source quote`,
        );
      else
        add(
          ctx,
          "sourceFidelity",
          "PASS",
          "exact-quote",
          sid,
          e.id,
          "visible text equals a unique substring of the approved script",
        );
    } else {
      const a = analyzeSummary(e.text, e.sources.map((s) => s.quote).join(" "));
      if (a.hardFail.length) {
        add(
          ctx,
          "summaries",
          "FAIL",
          "summary-defect",
          sid,
          e.id,
          `${label}: ${a.hardFail.join("; ")} - ${JSON.stringify(e.text)}`,
        );
        continue;
      }
      const severity: PlanReviewRisk = a.highRisk.length
        ? "high"
        : a.mediumRisk.length
          ? "medium"
          : "low";
      review(ctx, "summaries", "faithful-summary", e.id, {
        slideId: sid,
        category: "faithful-summary",
        severity: severity === "low" ? "medium" : severity,
        elementIds: [e.id],
        visibleContent: e.text,
        sourceQuotes: e.sources,
        reason: `faithful summaries need semantic review${a.highRisk.length ? ` (HIGH RISK: ${a.highRisk.join("; ")})` : ""}`,
        suggestedAction:
          "Compare the label with the cited quote(s); approve only if the meaning is preserved and nothing is added or strengthened.",
        signals: [...a.highRisk, ...a.mediumRisk, ...a.notes],
      });
    }
  }

  // ---- repetition ----
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i] as TextEntry,
        b = entries[j] as TextEntry;
      if (a.text.trim().toLowerCase() === b.text.trim().toLowerCase() && a.text.trim()) {
        if (a.allowRepeat || b.allowRepeat)
          review(ctx, "repetition", "repeated-text", b.id, {
            slideId: sid,
            category: "repetition",
            severity: "low",
            elementIds: [a.id, b.id],
            visibleContent: b.text,
            sourceQuotes: b.sources,
            reason:
              "the same visible text appears twice; the plan declares this repetition intentional",
            suggestedAction: "Confirm the repetition is intentional.",
            material: { text: b.text },
          });
        else
          add(
            ctx,
            "repetition",
            "FAIL",
            "repeated-text",
            sid,
            b.id,
            `the same visible text appears twice on one slide: ${JSON.stringify(b.text)}`,
          );
      }
      for (const sa of a.spans)
        for (const sb of b.spans) {
          if (
            sa.sectionId === sb.sectionId &&
            sa.startOffset! < sb.endOffset! &&
            sb.startOffset! < sa.endOffset!
          ) {
            const exactInvolved = a.provenance === "exact-quote" || b.provenance === "exact-quote";
            const allowed = a.allowRepeat || b.allowRepeat;
            if (exactInvolved && !allowed)
              add(
                ctx,
                "repetition",
                "FAIL",
                "repeated-source",
                sid,
                b.id,
                `${a.id} and ${b.id} show overlapping script text on one slide`,
              );
            else
              review(ctx, "repetition", "repeated-source", b.id, {
                slideId: sid,
                category: "repetition",
                severity: allowed ? "low" : "medium",
                elementIds: [a.id, b.id],
                visibleContent: `${a.text} | ${b.text}`,
                sourceQuotes: [...a.sources, ...b.sources],
                reason: `${a.id} and ${b.id} cite overlapping script text${allowed ? " (declared intentional)" : ""}`,
                suggestedAction: "Confirm both labels are meant to draw on the same sentence.",
              });
          }
        }
    }
  }

  // ---- relationships (content, Decision B) ----
  validateRelations(ctx, slide, plan, entries, resolved);

  // ---- reading order ----
  const withOrder = plan.elements.filter(
    (e) => e.readingOrder !== undefined && e.provenance !== "decorative-non-text",
  );
  const orderSeen = new Set<number>();
  for (const e of withOrder) {
    if (orderSeen.has(e.readingOrder as number))
      add(
        ctx,
        "order",
        "FAIL",
        "reading-order-duplicate",
        sid,
        e.id,
        `readingOrder ${e.readingOrder} is used by more than one element`,
      );
    orderSeen.add(e.readingOrder as number);
  }
  const ordered = entries
    .filter((e) => !e.isTitle && e.readingOrder !== undefined && e.pos !== null)
    .sort((a, b) => (a.readingOrder as number) - (b.readingOrder as number));
  const inversions: string[] = [];
  for (let i = 1; i < ordered.length; i++)
    if ((ordered[i] as TextEntry).pos! < (ordered[i - 1] as TextEntry).pos!)
      inversions.push(`${(ordered[i - 1] as TextEntry).id} -> ${(ordered[i] as TextEntry).id}`);
  if (inversions.length)
    review(ctx, "order", "reading-order", null, {
      slideId: sid,
      category: "reading-order",
      severity: "low",
      elementIds: ordered.map((e) => e.id),
      visibleContent: ordered.map((e) => e.text).join(" / "),
      sourceQuotes: [],
      reason: `the visual reading order differs from the script order at ${inversions.join(", ")}`,
      suggestedAction: "Confirm the different order does not change the meaning.",
      material: { order: ordered.map((e) => e.id), inversions },
    });

  // ---- density (warnings unless declared blocking) ----
  const visible = entries;
  const words = visible.reduce((n, e) => n + wordCount(e.text), 0);
  const lim = ctx.opts.limits;
  const density = (check: string, over: boolean, msg: string) => {
    if (!over) return;
    if (ctx.opts.densityBlocking) add(ctx, "density", "FAIL", check, sid, null, msg);
    else ctx.warnings.push({ slideId: sid, check, message: msg });
  };
  density(
    "density-words",
    words > lim.maxWordsPerSlide,
    `${words} visible words exceed the limit of ${lim.maxWordsPerSlide}`,
  );
  density(
    "density-elements",
    visible.length - 1 > lim.maxElementsPerSlide,
    `${visible.length - 1} visible elements exceed the limit of ${lim.maxElementsPerSlide}`,
  );
  density(
    "density-relations",
    (plan.relations ?? []).length > lim.maxRelationsPerSlide,
    `${(plan.relations ?? []).length} relationships exceed the limit of ${lim.maxRelationsPerSlide}`,
  );

  // ---- narration ranges for the deck-level check ----
  for (const n of plan.narration ?? []) {
    const f = findSection(script, n.sectionId);
    if (typeof f !== "object") {
      add(
        ctx,
        "narration",
        "FAIL",
        "narration-section",
        sid,
        null,
        `narration points at ${f === "duplicate" ? "an ambiguous" : "an unknown"} section "${n.sectionId}"`,
      );
      continue;
    }
    if (n.mode === "section-body") {
      const r = contentRange(f.section);
      resolved.narration.push({
        sectionId: n.sectionId,
        status: r.end > r.start ? "unique" : "missing",
        startOffset: r.start,
        endOffset: r.end,
        matchCount: 1,
        matchOffsets: [r.start],
        diagnostic: "section body",
      });
      if (r.end <= r.start) {
        add(
          ctx,
          "narration",
          "FAIL",
          "narration-empty-section",
          sid,
          null,
          `slide narrates the body of "${n.sectionId}", which has no content`,
        );
        continue;
      }
      ranges.push({
        slideId: sid,
        slideOrder: slide.order,
        sectionIndex: f.index,
        start: r.start,
        end: r.end,
        reuse: n.reuse === true,
      });
    } else {
      const sp = resolveSourceRef(script, { sectionId: n.sectionId, quote: n.quote ?? "" });
      resolved.narration.push(sp);
      if (sp.status !== "unique") {
        add(
          ctx,
          "narration",
          "FAIL",
          `narration-quote-${sp.status}`,
          sid,
          null,
          `narration quote: ${sp.diagnostic}`,
        );
        continue;
      }
      ranges.push({
        slideId: sid,
        slideOrder: slide.order,
        sectionIndex: f.index,
        start: sp.startOffset as number,
        end: sp.endOffset as number,
        reuse: n.reuse === true,
      });
    }
  }
}

function validateRelations(
  ctx: Ctx,
  slide: Slide,
  plan: SlidePlan,
  entries: TextEntry[],
  resolved: ResolvedPlanSpans,
): void {
  const sid = slide.id;
  const rels = plan.relations ?? [];
  const byId = new Map(plan.elements.map((e) => [e.id, e]));
  const entry = new Map(entries.map((e) => [e.id, e]));
  const seen = new Map<string, string>();
  const directed = new Map<string, string[]>();

  for (const r of rels) {
    const from = byId.get(r.from),
      to = byId.get(r.to);
    if (!from || !to) continue; // already rejected by the schema
    if (from.provenance === "decorative-non-text" || to.provenance === "decorative-non-text") {
      add(
        ctx,
        "relations",
        "FAIL",
        "relation-decorative-endpoint",
        sid,
        r.id,
        `relation "${r.id}" connects a decorative element; a relationship must connect visible content`,
      );
      continue;
    }
    const symmetric =
      r.type === "juxtaposition" ||
      r.type === "grouping" ||
      r.type === "contrast" ||
      r.type === "none";
    const key = symmetric
      ? `${r.type}|${[r.from, r.to].sort().join("|")}`
      : `${r.type}|${r.from}|${r.to}`;
    if (seen.has(key)) {
      add(
        ctx,
        "relations",
        "FAIL",
        "relation-duplicate",
        sid,
        r.id,
        `relation "${r.id}" duplicates "${seen.get(key)}"`,
      );
      continue;
    }
    seen.set(key, r.id);
    if (!symmetric) {
      const rev = `${r.type}|${r.to}|${r.from}`;
      if (seen.has(rev)) {
        add(
          ctx,
          "relations",
          "FAIL",
          "relation-contradiction",
          sid,
          r.id,
          `relation "${r.id}" contradicts "${seen.get(rev)}" (opposite directions)`,
        );
        continue;
      }
      if (r.type === "sequence") directed.set(r.from, [...(directed.get(r.from) ?? []), r.to]);
    }

    let support: ResolvedSpan[] = [];
    if (r.support?.length) {
      support = r.support.map((s) => resolveSourceRef(ctx.script, s));
      resolved.relationSupport[r.id] = support;
      const badS = support.filter((s) => s.status !== "unique");
      if (badS.length) {
        for (const b of badS)
          add(
            ctx,
            "relations",
            "FAIL",
            `relation-support-${b.status}`,
            sid,
            r.id,
            `relation "${r.id}" support quote: ${b.diagnostic}`,
          );
        continue;
      }
    }
    const hasSupport = support.length > 0;
    const a = entry.get(r.from),
      b = entry.get(r.to);
    const content = `${from.text ?? ""} ${r.type === "sequence" ? "->" : r.type === "cause" ? "=>" : r.type === "contrast" ? "vs" : "|"} ${to.text ?? ""}`;
    const material = { type: r.type, from: r.from, to: r.to, fromText: from.text, toText: to.text };
    const common = {
      slideId: sid,
      category: "relation" as const,
      elementIds: [r.from, r.to],
      relationIds: [r.id],
      visibleContent: content,
      sourceQuotes: r.support ?? [],
      material,
    };

    if (r.type === "none" || r.type === "grouping") {
      add(
        ctx,
        "relations",
        "PASS",
        "relation",
        sid,
        r.id,
        `${r.type} relation makes no sequence/causal/contrast claim`,
      );
      continue;
    }
    if (r.type === "sequence") {
      if (a?.pos != null && b?.pos != null && a.pos > b.pos) {
        add(
          ctx,
          "relations",
          "FAIL",
          "sequence-order",
          sid,
          r.id,
          `sequence ${r.from} -> ${r.to} runs against the order of the script`,
        );
        continue;
      }
      review(ctx, "relations", "relation-sequence", r.id, {
        ...common,
        severity: hasSupport ? "low" : "medium",
        reason: `an arrow/sequence ${r.from} -> ${r.to} implies "then"; ${hasSupport ? "a supporting quote is cited" : "NO supporting quote is cited"}. Source order alone does not prove temporal order.`,
        suggestedAction: "Confirm the script describes these steps in this order.",
      });
    } else if (r.type === "juxtaposition") {
      review(ctx, "relations", "relation-juxtaposition", r.id, {
        ...common,
        severity: "low",
        reason: `placing ${r.from} and ${r.to} side by side may imply a comparison`,
        suggestedAction:
          "Confirm the placement does not imply a comparison the script does not make.",
      });
    } else {
      if (!hasSupport) {
        add(
          ctx,
          "relations",
          "FAIL",
          `relation-${r.type}`,
          sid,
          r.id,
          `${r.type} relation ${r.from} -> ${r.to} has no source basis (a ${r.type === "cause" ? "causal" : "contrast"} claim must cite the script)`,
        );
        continue;
      }
      review(ctx, "relations", `relation-${r.type}`, r.id, {
        ...common,
        severity: "high",
        reason: `a ${r.type} claim ${r.from} -> ${r.to}: a cited quote that mentions both ends does NOT prove the ${r.type}`,
        suggestedAction: `Confirm the cited text really states this ${r.type}; reject otherwise.`,
      });
    }
  }
  // sequence cycles longer than two (2-cycles are caught above)
  const state = new Map<string, 1 | 2>();
  const visit = (n: string): boolean => {
    if (state.get(n) === 2) return false;
    if (state.get(n) === 1) return true;
    state.set(n, 1);
    for (const m of directed.get(n) ?? []) if (visit(m)) return true;
    state.set(n, 2);
    return false;
  };
  for (const n of directed.keys())
    if (visit(n)) {
      add(
        ctx,
        "relations",
        "FAIL",
        "relation-cycle",
        sid,
        null,
        "sequence relationships form a cycle",
      );
      break;
    }
}

function checkNarration(ctx: Ctx, ranges: NarrationRange[], coverageKnowable: boolean): void {
  // duplicates / declared reuse (across slides and within a slide)
  const reuseUsed = new Set<string>();
  for (let i = 0; i < ranges.length; i++) {
    for (let j = i + 1; j < ranges.length; j++) {
      const a = ranges[i] as NarrationRange,
        b = ranges[j] as NarrationRange;
      if (a.sectionIndex !== b.sectionIndex || !(a.start < b.end && b.start < a.end)) continue;
      if (a.reuse || b.reuse) {
        reuseUsed.add(`${a.slideId}:${a.start}`);
        reuseUsed.add(`${b.slideId}:${b.start}`);
        review(ctx, "narration", "narration-reuse", null, {
          slideId: b.slideId,
          category: "narration-reuse",
          severity: "medium",
          elementIds: [],
          visibleContent: `narration shared by ${a.slideId} and ${b.slideId}`,
          sourceQuotes: [],
          reason: `the same narration is declared reused on ${a.slideId} and ${b.slideId}`,
          suggestedAction:
            "Confirm the repetition is intended (for example a recap) and audio should repeat.",
          material: {
            a: `${a.slideId}:${a.sectionIndex}:${a.start}-${a.end}`,
            b: `${b.slideId}:${b.sectionIndex}:${b.start}-${b.end}`,
          },
        });
      } else
        add(
          ctx,
          "narration",
          "FAIL",
          "narration-duplicate",
          b.slideId,
          null,
          `${a.slideId} and ${b.slideId} narrate the same script text without a declared reuse`,
        );
    }
  }
  for (const r of ranges) {
    if (r.reuse && !reuseUsed.has(`${r.slideId}:${r.start}`))
      ctx.warnings.push({
        slideId: r.slideId,
        check: "narration-reuse-unused",
        message: "narration is flagged as reused but overlaps no other slide's narration",
      });
  }

  // narration order versus slide order
  const bySlide = new Map<string, { order: number; pos: number }>();
  for (const r of ranges) {
    const pos = r.sectionIndex * POS_STRIDE + r.start;
    const cur = bySlide.get(r.slideId);
    if (!cur || pos < cur.pos) bySlide.set(r.slideId, { order: r.slideOrder, pos });
  }
  const seq = [...bySlide.entries()].sort((a, b) => a[1].order - b[1].order);
  for (let i = 1; i < seq.length; i++) {
    const prev = seq[i - 1] as [string, { order: number; pos: number }],
      cur = seq[i] as [string, { order: number; pos: number }];
    if (cur[1].pos < prev[1].pos)
      review(ctx, "narration", "narration-order", null, {
        slideId: cur[0],
        category: "narration-order",
        severity: "low",
        elementIds: [],
        visibleContent: `${prev[0]} then ${cur[0]}`,
        sourceQuotes: [],
        reason: `slide ${cur[0]} narrates script text that comes before the text narrated by ${prev[0]}`,
        suggestedAction: "Confirm the slide order intentionally differs from the script order.",
        material: { prev: prev[0], cur: cur[0] },
      });
  }

  // coverage: every non-whitespace character of every section body must be narrated by some slide
  if (!ctx.opts.requireCoverage) return;
  if (!coverageKnowable) return; // INCONCLUSIVE item already recorded where relevant
  ctx.script.sections.forEach((section, index) => {
    const body = contentRange(section);
    if (body.end <= body.start) return;
    const covered = ranges
      .filter((r) => r.sectionIndex === index)
      .sort((a, b) => a.start - b.start);
    const text = sectionText(section);
    let pos = body.start;
    const gaps: [number, number][] = [];
    for (const c of covered) {
      if (c.start > pos) gaps.push([pos, c.start]);
      pos = Math.max(pos, c.end);
    }
    if (pos < body.end) gaps.push([pos, body.end]);
    const real = gaps.filter(([s, e]) => text.slice(s, e).trim().length > 0);
    if (real.length)
      add(
        ctx,
        "coverage",
        "FAIL",
        "narration-gap",
        null,
        null,
        `section "${section.id ?? index}" has narration that no slide covers (offsets ${real.map(([s, e]) => `${s}-${e}`).join(", ")})`,
      );
  });
}

function finish(ctx: Ctx, stats: PlanValidationResult["stats"]): PlanValidationResult {
  const layers: PlanValidationResult["layers"] = {};
  const rank: Record<PlanValidationState, number> = {
    PASS: 0,
    NEEDS_HUMAN_REVIEW: 1,
    INCONCLUSIVE: 2,
    FAIL: 3,
  };
  let state: PlanValidationState = "PASS";
  for (const it of ctx.items) {
    const cur = layers[it.layer] ?? "PASS";
    if (rank[it.state] > rank[cur]) layers[it.layer] = it.state;
    else if (!layers[it.layer]) layers[it.layer] = cur;
    if (rank[it.state] > rank[state]) state = it.state;
  }
  return {
    state,
    layers,
    items: ctx.items,
    reviewItems: ctx.reviews,
    reviewGroups: groupLowRiskReviewItemsBySlide(ctx.reviews),
    warnings: ctx.warnings,
    resolved: ctx.resolved,
    stats,
  };
}
