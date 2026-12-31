import { z } from "zod";

/**
 * Pre-15C Milestone P1. "Slide Plan v2": an OPTIONAL, structured, source-grounded
 * description of one slide, stored as the single optional `plan` property inside
 * the existing slide JSON (see slide.ts). No database change: `slideJson` is
 * already a `Json` column.
 *
 * TRUST MODEL (important)
 *  - A `plan` is UNTRUSTED planner output (today: only a mock planner produces
 *    one). Every object in it is `.strict()`, so a planner cannot smuggle in
 *    resolved character offsets, validation results, review decisions or
 *    approval records - those keys are rejected, not ignored.
 *  - Resolved source spans, validation states and review items are produced by
 *    the application (apps/backend/src/lib/slides) and are NEVER read back from
 *    the plan. Review decisions and user-addition approvals are separate,
 *    application-controlled records (see reviewDecisionSchema below).
 *  - Semantic correctness (faithful summaries, meaningful relations) is never
 *    proven by this schema or by the validator; it needs a human review.
 *
 * Nothing here changes how existing slides are generated, rendered or approved.
 */

export const SLIDE_PLAN_VERSION = "2.0" as const;

/** The five approved provenance categories (Decision A). */
export const planProvenanceSchema = z.enum([
  "exact-quote",
  "faithful-summary",
  "user-approved-addition",
  "decorative-non-text",
  "provider-generated-addition",
]);
export type PlanProvenance = z.infer<typeof planProvenanceSchema>;

const idSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "ids may contain letters, digits, '.', '_' and '-'");

/**
 * What the planner supplies to point at approved script text: a section id and an
 * exact quote. NEVER offsets - the application resolves those (see the span
 * resolver). `.strict()` rejects planner-supplied offsets.
 */
export const planSourceRefSchema = z
  .object({
    sectionId: z.string().min(1),
    quote: z.string().min(1),
  })
  .strict();
export type PlanSourceRef = z.infer<typeof planSourceRefSchema>;

export const planElementTypeSchema = z.enum([
  "agenda-chip",
  "process-step",
  "card",
  "callout",
  "key-phrase",
  "paragraph",
  "decorative-shape",
]);
export type PlanElementType = z.infer<typeof planElementTypeSchema>;

function issue(
  ctx: z.RefinementCtx,
  code: string,
  message: string,
  path: (string | number)[] = [],
) {
  // `params.code` is a stable machine-readable code the backend validator maps to its check names.
  ctx.addIssue({ code: z.ZodIssueCode.custom, message, path, params: { code } });
}

export const planTitleSchema = z
  .object({
    text: z.string().min(1),
    provenance: planProvenanceSchema,
    sources: z.array(planSourceRefSchema).max(10).optional(),
    allowRepeat: z.boolean().optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    if (t.provenance === "decorative-non-text")
      issue(ctx, "title-decorative", "a title cannot be decorative-non-text", ["provenance"]);
  });

export const planVisualElementSchema = z
  .object({
    id: idSchema,
    type: planElementTypeSchema,
    text: z.string().nullable().optional(),
    provenance: planProvenanceSchema,
    sources: z.array(planSourceRefSchema).max(10).optional(),
    readingOrder: z.number().int().min(0).optional(),
    shape: z.string().min(1).max(40).optional(),
    allowRepeat: z.boolean().optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    const decorative = e.provenance === "decorative-non-text" || e.type === "decorative-shape";
    if (decorative) {
      if (e.provenance !== "decorative-non-text")
        issue(
          ctx,
          "decorative-provenance-mismatch",
          "a decorative-shape must have provenance decorative-non-text",
          ["provenance"],
        );
      if (e.type !== "decorative-shape")
        issue(
          ctx,
          "decorative-type-mismatch",
          "decorative-non-text provenance requires type decorative-shape",
          ["type"],
        );
      if (e.text !== null && e.text !== undefined)
        issue(ctx, "decorative-has-text", "a decorative element must not carry text", ["text"]);
      if (e.sources && e.sources.length > 0)
        issue(ctx, "decorative-has-sources", "a decorative element must not cite sources", [
          "sources",
        ]);
    } else {
      if (typeof e.text !== "string" || e.text.trim().length === 0)
        issue(ctx, "visible-text-missing", "a visible element needs non-empty text", ["text"]);
      if (e.shape !== undefined)
        issue(ctx, "shape-on-visible", "`shape` is only valid on decorative elements", ["shape"]);
    }
  });
export type PlanVisualElement = z.infer<typeof planVisualElementSchema>;

/** Relationships are CONTENT (Decision B): they are declared, not implied by layout. */
export const planRelationTypeSchema = z.enum([
  "sequence",
  "cause",
  "contrast",
  "juxtaposition",
  "grouping",
  "none",
]);
export type PlanRelationType = z.infer<typeof planRelationTypeSchema>;

export const planRelationSchema = z
  .object({
    id: idSchema,
    type: planRelationTypeSchema,
    from: idSchema,
    to: idSchema,
    /** Where the script states or implies the relation. Required for cause/contrast (checked by the validator). */
    support: z.array(planSourceRefSchema).max(10).optional(),
  })
  .strict();
export type PlanRelation = z.infer<typeof planRelationSchema>;

/**
 * What is SPOKEN while the slide is shown. May cover several sections (many-to-one) or a quote-range of
 * one section (one-to-many). Reuse of narration already assigned to another slide must be declared.
 */
export const planNarrationRefSchema = z
  .object({
    sectionId: z.string().min(1),
    mode: z.enum(["section-body", "quote"]),
    quote: z.string().min(1).optional(),
    reuse: z.boolean().optional(),
  })
  .strict()
  .superRefine((n, ctx) => {
    if (n.mode === "quote" && !n.quote)
      issue(ctx, "narration-quote-missing", "mode 'quote' requires a quote", ["quote"]);
    if (n.mode === "section-body" && n.quote !== undefined)
      issue(ctx, "narration-quote-unexpected", "mode 'section-body' must not carry a quote", [
        "quote",
      ]);
  });
export type PlanNarrationRef = z.infer<typeof planNarrationRefSchema>;

/** Rendering preferences are METADATA ONLY in P1: nothing reads them to choose a provider. */
export const planRenderingSchema = z
  .object({
    renderer: z.enum(["pptxgenjs", "gamma", "gamma-template"]),
    themeId: z.string().min(1).max(64).optional(),
  })
  .strict();

export const slidePlanSchema = z
  .object({
    planVersion: z.literal(SLIDE_PLAN_VERSION),
    /** Must equal the approved script version supplied by the application; checked by the validator, never trusted. */
    scriptVersionId: z.string().min(1),
    layoutIntent: z
      .string()
      .min(1)
      .max(64)
      .regex(
        /^[a-z0-9][a-z0-9+-]*$/,
        "layoutIntent is a lowercase kebab-case token (renderer-independent)",
      ),
    title: planTitleSchema,
    elements: z.array(planVisualElementSchema).max(24),
    relations: z.array(planRelationSchema).max(24).optional(),
    narration: z.array(planNarrationRefSchema).max(24).optional(),
    /** Notes policy only: notes are assembled from the approved narration, never authored. */
    speakerNotes: z.object({ mode: z.literal("approved-script-excerpt") }).strict(),
    rendering: planRenderingSchema.optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    const ids = new Set<string>();
    p.elements.forEach((e, i) => {
      if (ids.has(e.id))
        issue(ctx, "duplicate-element-id", `duplicate element id "${e.id}"`, ["elements", i, "id"]);
      ids.add(e.id);
    });
    const relIds = new Set<string>();
    (p.relations ?? []).forEach((r, i) => {
      if (relIds.has(r.id))
        issue(ctx, "duplicate-relation-id", `duplicate relation id "${r.id}"`, [
          "relations",
          i,
          "id",
        ]);
      relIds.add(r.id);
      if (!ids.has(r.from))
        issue(
          ctx,
          "relation-endpoint-missing",
          `relation "${r.id}" starts at unknown element "${r.from}"`,
          ["relations", i, "from"],
        );
      if (!ids.has(r.to))
        issue(
          ctx,
          "relation-endpoint-missing",
          `relation "${r.id}" ends at unknown element "${r.to}"`,
          ["relations", i, "to"],
        );
      if (r.from === r.to)
        issue(ctx, "relation-self", `relation "${r.id}" connects an element to itself`, [
          "relations",
          i,
        ]);
    });
  });
export type SlidePlan = z.infer<typeof slidePlanSchema>;

// ---------------------------------------------------------------------------------------------
// Validation / review contracts. These are PRODUCED BY THE APPLICATION (apps/backend/src/lib/slides)
// and are never read from a plan. Approval persistence and routes are NOT part of P1.
// ---------------------------------------------------------------------------------------------

/**
 * Machine validation state. Precedence: FAIL > INCONCLUSIVE > NEEDS_HUMAN_REVIEW > PASS.
 * NEEDS_HUMAN_REVIEW and INCONCLUSIVE are never approval.
 */
export const planValidationStateSchema = z.enum([
  "PASS",
  "NEEDS_HUMAN_REVIEW",
  "FAIL",
  "INCONCLUSIVE",
]);
export type PlanValidationState = z.infer<typeof planValidationStateSchema>;

export const planReviewRiskSchema = z.enum(["low", "medium", "high"]);
export type PlanReviewRisk = z.infer<typeof planReviewRiskSchema>;

export const planReviewCategorySchema = z.enum([
  "faithful-summary",
  "relation",
  "reading-order",
  "narration-order",
  "narration-reuse",
  "repetition",
]);
export type PlanReviewCategory = z.infer<typeof planReviewCategorySchema>;

export const planReviewItemSchema = z
  .object({
    id: z.string().min(1),
    slideId: z.string().min(1),
    elementIds: z.array(z.string()),
    relationIds: z.array(z.string()),
    category: planReviewCategorySchema,
    severity: planReviewRiskSchema,
    visibleContent: z.string(),
    sourceQuotes: z.array(planSourceRefSchema),
    reason: z.string().min(1),
    suggestedAction: z.string().min(1),
    /** sha-256 over the reviewed content, its source references/text, relation endpoints and script version. No timestamps. */
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    /** Deterministic risk indicators. They are hints for the reviewer, never proof of fidelity. */
    signals: z.array(z.string()),
  })
  .strict();
export type PlanReviewItem = z.infer<typeof planReviewItemSchema>;

/**
 * FUTURE approval model (contract only - not persisted or exposed in P1). A decision is valid only if it is
 * attributable to a reviewer, names the item fingerprint it was made against, and the script version. A changed
 * fingerprint or script version invalidates it. Decisions come from trusted application storage, never from a plan.
 */
export const planReviewDecisionSchema = z
  .object({
    reviewItemId: z.string().min(1),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    decision: z.enum(["approved", "rejected"]),
    // Trimmed so whitespace-only ids are rejected; the parsed value is the trimmed id.
    reviewerId: z.string().trim().min(1).max(128),
    decidedAt: z.string().datetime(),
    scriptVersionId: z.string().min(1),
  })
  .strict();
export type PlanReviewDecision = z.infer<typeof planReviewDecisionSchema>;
