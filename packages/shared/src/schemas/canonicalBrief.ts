import { z } from "zod";
import { canonicalSeedProvenanceSchema } from "./canonicalBriefDraft";

/**
 * Task 3B. Reuses the same StageStatus vocabulary already used for
 * ResearchRun/StrategyVersion, extended with WAIVED - see schema.prisma's
 * StageStatus enum doc comment. Wire format: lowercase snake_case.
 */
export const canonicalBriefStatusSchema = z.enum([
  "not_started",
  "ready",
  "queued",
  "running",
  "succeeded",
  "in_review",
  "changes_requested",
  "approved",
  "stale",
  "waived",
  "failed",
  "failed_qa",
  "skipped",
  "cancel_requested",
  "cancelled",
]);
export type CanonicalBriefStatus = z.infer<typeof canonicalBriefStatusSchema>;

export const recommendationActionSchema = z.enum(["pending", "accepted", "edited", "ignored"]);
export type RecommendationAction = z.infer<typeof recommendationActionSchema>;

export const clarificationAnswerStatusSchema = z.enum(["pending", "answered", "skipped"]);
export type ClarificationAnswerStatus = z.infer<typeof clarificationAnswerStatusSchema>;

/**
 * One AI-surfaced finding inside CanonicalBriefVersion.aiAnalysisJson. Kept
 * as a documented shape (not a Zod-validated DB column - aiAnalysisJson is
 * stored as Json) so the mock provider, the confirm() fold logic, and the
 * frontend all agree on the same fields without over-constraining what a
 * future real provider can return.
 */
export const aiRecommendationSchema = z.object({
  key: z.string().min(1),
  kind: z.enum(["missing_information", "inconsistency", "recommendation"]),
  summary: z.string().min(1),
  suggestedValueJson: z.record(z.unknown()).optional(),
});
export type AiRecommendation = z.infer<typeof aiRecommendationSchema>;

/**
 * Phase 2 structured-output shape an AI provider (mock or a real adapter -
 * see providers/ai/openaiProvider.ts) must return for the "brief_analysis"
 * stage, following the same "validate AI output before saving, never
 * accept arbitrary free-form provider output directly" convention as
 * script.ts's scriptAiOutputSchema / slide.ts's slideDeckAiOutputSchema.
 * Reuses aiRecommendationSchema above (the already-existing documented
 * shape for CanonicalBriefVersion.aiAnalysisJson entries) rather than
 * duplicating it - `recommendations` here IS that same array. Derived from
 * mockProvider.ts's buildBriefAnalysisOutput(): a clarification question
 * always carries a `question` and an optional `reasonContext` (the mock
 * always supplies one, but nothing downstream requires it).
 *
 * This schema is additive for Phase 2 - the existing brief_analysis stage
 * handler keeps its own hand-rolled validation untouched; this schema
 * exists so a real provider can validate/constrain its own output (and so
 * a later integration step can decide whether to also run it in the
 * handler, which is deliberately deferred, not decided here).
 */
export const clarificationQuestionAiOutputSchema = z.object({
  question: z.string().min(1),
  reasonContext: z.string().optional(),
});
export type ClarificationQuestionAiOutput = z.infer<typeof clarificationQuestionAiOutputSchema>;

export const briefAnalysisAiOutputSchema = z.object({
  recommendations: z.array(aiRecommendationSchema),
  clarificationQuestions: z.array(clarificationQuestionAiOutputSchema),
});
export type BriefAnalysisAiOutput = z.infer<typeof briefAnalysisAiOutputSchema>;

export const recommendationDecisionSchema = z.object({
  id: z.string(),
  canonicalBriefVersionId: z.string(),
  recommendationKey: z.string(),
  action: recommendationActionSchema,
  editedValueJson: z.record(z.unknown()).nullable(),
  decidedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});
export type RecommendationDecision = z.infer<typeof recommendationDecisionSchema>;

export const clarificationQuestionSchema = z.object({
  id: z.string(),
  canonicalBriefVersionId: z.string(),
  question: z.string(),
  reasonContext: z.string().nullable(),
  answerText: z.string().nullable(),
  status: clarificationAnswerStatusSchema,
  answeredAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});
export type ClarificationQuestion = z.infer<typeof clarificationQuestionSchema>;

export const canonicalBriefVersionSchema = z.object({
  id: z.string(),
  courseId: z.string(),
  version: z.number().int().positive(),
  basisBriefVersionId: z.string(),
  contentJson: z.record(z.unknown()),
  aiAnalysisJson: z.array(aiRecommendationSchema).nullable(),
  status: canonicalBriefStatusSchema,
  confirmedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  /** UX-3C.5C/5D: monotonic draft revision (ABA-safe concurrency token). */
  revision: z.number().int().positive(),
  /** UX-3C.5C/5D: validated seed provenance; null for legacy versions (never inferred). */
  seedProvenance: canonicalSeedProvenanceSchema.nullable(),
  /** UX-3C.5C/5D: set only for an explicitly discarded draft. */
  discardedAt: z.string().datetime().nullable(),
  recommendationDecisions: z.array(recommendationDecisionSchema),
  clarificationQuestions: z.array(clarificationQuestionSchema),
});
export type CanonicalBriefVersion = z.infer<typeof canonicalBriefVersionSchema>;

export const decideRecommendationSchema = z
  .object({
    action: z.enum(["accepted", "edited", "ignored"]),
    editedValueJson: z.record(z.unknown()).optional(),
    /** UX-3C.5CD.FIX1 (F1): the draft revision the reviewer saw. REQUIRED: a decision against missing or stale revision evidence is refused by the server. */
    expectedRevision: z.number().int().positive(),
  })
  .superRefine((data, ctx) => {
    if (data.action === "edited" && data.editedValueJson === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["editedValueJson"],
        message: "editedValueJson is required when action is 'edited'",
      });
    }
  });
export type DecideRecommendationInput = z.infer<typeof decideRecommendationSchema>;

export const answerClarificationQuestionSchema = z.union([
  z.object({ status: z.literal("answered"), answerText: z.string().min(1).max(5000), expectedRevision: z.number().int().positive() }),
  z.object({ status: z.literal("skipped"), expectedRevision: z.number().int().positive() }),
]);
export type AnswerClarificationQuestionInput = z.infer<typeof answerClarificationQuestionSchema>;

// ---------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.4A.2b-Fix1: GET /api/courses/:courseId/canonical-brief/freshness (schemaVersion 1). ADVISORY ONLY: nothing gates on it.
// ---------------------------------------------------------------------------------------------------------------------

/** Public reason codes in their one canonical output order (this array IS the precedence and the ordering). */
export const CANONICAL_BRIEF_FRESHNESS_REASON_ORDER = [
  "INTAKE_UNREADABLE",
  "NO_CANONICAL",
  "INTAKE_DIVERGED",
  "INTAKE_OUTDATED",
  "ANALYSIS_ACTIVE",
  "PUBLICATION_PENDING",
  "DRAFT_PENDING",
  "PROVENANCE_UNKNOWN",
] as const;
export const canonicalBriefFreshnessReasonSchema = z.enum(CANONICAL_BRIEF_FRESHNESS_REASON_ORDER);
export type CanonicalBriefFreshnessReason = z.infer<typeof canonicalBriefFreshnessReasonSchema>;

export const canonicalBriefFreshnessStatusSchema = z.enum(["FRESH", "STALE", "UPDATING", "UNKNOWN", "NOT_AVAILABLE"]);
export type CanonicalBriefFreshnessStatus = z.infer<typeof canonicalBriefFreshnessStatusSchema>;

export const canonicalBriefProvenanceUnknownReasonSchema = z.enum(["NOT_RECORDED", "AMBIGUOUS", "INCONSISTENT"]);
export type CanonicalBriefProvenanceUnknownReason = z.infer<typeof canonicalBriefProvenanceUnknownReasonSchema>;

export const canonicalBriefFreshnessAnomalySchema = z.enum(["MULTIPLE_ACTIVE_ANALYSIS_JOBS"]);
export type CanonicalBriefFreshnessAnomaly = z.infer<typeof canonicalBriefFreshnessAnomalySchema>;

/**
 * Status precedence - the FIRST matching condition wins: UNKNOWN (intake unreadable) > NOT_AVAILABLE (no confirmed canonical) > STALE (diverged / outdated / newer draft pending) >
 * UPDATING (analysis active / publication pending) > FRESH. PROVENANCE_UNKNOWN is advisory and never changes the status.
 */
export function deriveCanonicalBriefFreshnessStatus(reasons: readonly CanonicalBriefFreshnessReason[]): CanonicalBriefFreshnessStatus {
  const has = (r: CanonicalBriefFreshnessReason) => reasons.includes(r);
  if (has("INTAKE_UNREADABLE")) return "UNKNOWN";
  if (has("NO_CANONICAL")) return "NOT_AVAILABLE";
  if (has("INTAKE_DIVERGED") || has("INTAKE_OUTDATED") || has("DRAFT_PENDING")) return "STALE";
  if (has("ANALYSIS_ACTIVE") || has("PUBLICATION_PENDING")) return "UPDATING";
  return "FRESH";
}

const freshnessCanonicalSchema = z
  .object({
    id: z.string().min(1),
    version: z.number().int().min(1),
    /** ISO timestamp; null only when the stored row has no confirmation time (never fabricated). */
    confirmedAt: z.string().datetime().nullable(),
  })
  .strict();

const freshnessProvenanceSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("VERIFIED"), unknownReason: z.null() }).strict(),
  z.object({ status: z.literal("UNKNOWN"), unknownReason: canonicalBriefProvenanceUnknownReasonSchema }).strict(),
]);

const freshnessAnalysisSchema = z
  .object({
    activeJobCount: z.number().int().min(0),
    publicationPending: z.boolean(),
  })
  .strict();

export const canonicalBriefFreshnessSchema = z
  .object({
    schemaVersion: z.literal(1),
    status: canonicalBriefFreshnessStatusSchema,
    checkedAt: z.string().datetime(),
    currentCanonical: freshnessCanonicalSchema.nullable(),
    reasons: z.array(canonicalBriefFreshnessReasonSchema),
    provenance: freshnessProvenanceSchema,
    analysis: freshnessAnalysisSchema,
    anomalies: z.array(canonicalBriefFreshnessAnomalySchema),
  })
  .strict()
  .superRefine((f, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    const positions = f.reasons.map((r) => CANONICAL_BRIEF_FRESHNESS_REASON_ORDER.indexOf(r));
    if (positions.some((p, i) => i > 0 && p <= positions[i - 1]!)) fail("reasons must be unique and in the canonical order");
    const has = (r: CanonicalBriefFreshnessReason) => f.reasons.includes(r);
    if (f.status !== deriveCanonicalBriefFreshnessStatus(f.reasons)) fail("status does not match the reasons under the status precedence");
    if (has("INTAKE_UNREADABLE") && (has("INTAKE_DIVERGED") || has("INTAKE_OUTDATED"))) fail("INTAKE_UNREADABLE suppresses INTAKE_DIVERGED and INTAKE_OUTDATED");
    if (has("NO_CANONICAL") !== (f.currentCanonical === null)) fail("NO_CANONICAL must be present exactly when currentCanonical is null");
    if (has("ANALYSIS_ACTIVE") !== f.analysis.activeJobCount > 0) fail("ANALYSIS_ACTIVE must be present exactly when activeJobCount > 0");
    if (has("PUBLICATION_PENDING") !== f.analysis.publicationPending) fail("PUBLICATION_PENDING must match analysis.publicationPending");
    if (f.anomalies.includes("MULTIPLE_ACTIVE_ANALYSIS_JOBS") !== f.analysis.activeJobCount > 1) fail("MULTIPLE_ACTIVE_ANALYSIS_JOBS must be present exactly when activeJobCount > 1");
    if (new Set(f.anomalies).size !== f.anomalies.length) fail("anomalies must not repeat");
    if (has("PROVENANCE_UNKNOWN") !== (f.currentCanonical !== null && f.provenance.status === "UNKNOWN")) fail("PROVENANCE_UNKNOWN must be present exactly when a canonical exists with unknown provenance");
    if (f.currentCanonical === null && (f.provenance.status !== "UNKNOWN" || f.provenance.unknownReason !== "NOT_RECORDED")) fail("without a canonical, provenance is UNKNOWN / NOT_RECORDED");
    if (has("DRAFT_PENDING") && f.currentCanonical === null) fail("DRAFT_PENDING requires a current canonical");
  });
export type CanonicalBriefFreshness = z.infer<typeof canonicalBriefFreshnessSchema>;

export const canonicalBriefFreshnessResponseSchema = z.object({ freshness: canonicalBriefFreshnessSchema }).strict();
export type CanonicalBriefFreshnessResponse = z.infer<typeof canonicalBriefFreshnessResponseSchema>;
