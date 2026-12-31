import { z } from "zod";
import { scriptEditProposalSchema } from "./scriptEdit";
import { learningOutcomesProposalSchema } from "./canonicalBriefDraft";

/**
 * Task 3A. Execution-only status for a GenerationJob. Wire format is
 * lowercase snake_case, same convention as courseStatusSchema - the backend
 * maps to/from Prisma's SCREAMING_CASE GenerationJobStatus enum at the API
 * boundary.
 *
 * Deliberately does NOT include approval/staleness/content-review concepts
 * (e.g. "in_review", "approved", "stale") - those belong to a future
 * artifact/version's own approval field once real production artifacts
 * exist (Task 3B+), not to this job-execution status. See schema.prisma's
 * GenerationJobStatus enum for the full rationale.
 *
 * "paused_for_credits" and "cancel_requested" are included for forward
 * compatibility only - Task 3A's single-reservation job flow and mock
 * provider never produce them. See generation.service.ts.
 */
export const generationJobStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "failed_validation",
  "paused_for_credits",
  "cancel_requested",
  "cancelled",
  // UX-3C.5A.4B.5.4-Fix2B (D46): a protective hold. NOT settled (the reservation is still held), NOT a failure and NOT a success: the generation could not be safely finalized and is
  // awaiting a controlled operator resolution. Never polled at the active-job cadence.
  "operator_hold",
]);
export type GenerationJobStatus = z.infer<typeof generationJobStatusSchema>;

/**
 * Which pipeline stage a quote/job is for. Kept as an open, non-empty
 * string rather than a closed enum in Task 3A: no real generation stage
 * (research/strategy/outline/...) is implemented yet, and inventing a
 * closed list now would be exactly the kind of speculative field the Task
 * 3A plan says to avoid. Task 3B+ can tighten this to a closed enum once
 * real stages exist, without changing the job/quote/ledger machinery.
 */
export const generationStageSchema = z.string().min(1).max(64);

/**
 * Task 3B addition: `stageInput` is an opaque, per-stage payload the client
 * supplies when requesting a quote for a stage that needs user-supplied
 * scoping beyond "which course, which stage" - e.g. research's optional
 * scopeNote, strategy's optional researchRunId. Left untyped here (Json) for
 * the same reason `costDriversJson` is untyped below: each stage's own Zod
 * schema (see sources.ts/canonicalBrief.ts/research.ts/strategy.ts) is what
 * actually validates its shape, server-side, before it is used - this field
 * only has to get it from the client to the right stage's resolver
 * unmodified. Stages that need no client-supplied input (e.g. brief_analysis,
 * which derives everything from already-persisted course state) simply
 * ignore it. This is what lets Task 3B's stage-specific job input reach
 * estimateCreditsForStage without changing createGenerationJob's signature
 * or its reservation transaction at all - see generation.service.ts.
 */
/**
 * A4-R3-4A. The one stage whose quote input is a STRICT, closed contract: `stageInput` must be exactly
 * `{ lessonId }`. Everything else a slide plan needs (the approved script, its fingerprint, the model, prices, the spend
 * ceiling, provider mode) is resolved on the server and can never be supplied, overridden or influenced by the client.
 * Unknown keys (provider mode, model, credentials, spend authorization, script text, pricing overrides, ...) are
 * rejected rather than ignored. Validated again server-side in the quote service; this schema is the shared source.
 */
export const SLIDE_PLAN_GENERATION_STAGE = "slide_plan" as const;
export const slidePlanStageInputSchema = z
  .object({
    lessonId: z.string().min(1).max(200),
  })
  .strict();
export type SlidePlanStageInput = z.infer<typeof slidePlanStageInputSchema>;

/** Stable machine code returned with HTTP 409 when the lesson already has an active slide-plan job (D6). */
export const SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE = "ACTIVE_JOB_EXISTS" as const;

export const createGenerationQuoteInputSchema = z.object({
  stage: generationStageSchema,
  stageInput: z.record(z.unknown()).optional(),
});
export type CreateGenerationQuoteInput = z.infer<typeof createGenerationQuoteInputSchema>;

export const generationQuoteSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  courseId: z.string(),
  stage: generationStageSchema,
  estimatedCredits: z.number().int().nonnegative(),
  // Auditable record of what the estimate was based on. Shape intentionally
  // untyped (Json) - Task 3A's mock cost model and a future real cost model
  // will have different cost drivers, and the quote's job is to record
  // whatever those were, not to define them.
  costDriversJson: z.record(z.unknown()),
  expiresAt: z.string().datetime(),
  createdAt: z.string().datetime(),
});
export type GenerationQuote = z.infer<typeof generationQuoteSchema>;

/**
 * idempotencyKey is required (not generated server-side) so a genuine
 * client retry of the exact same logical request - double-click, network
 * timeout then resend, browser refresh replaying a queued action - can be
 * recognized as the same request rather than a new one. The client
 * generates one key per user-initiated attempt and resends it verbatim on
 * any retry of that same attempt.
 */
export const createGenerationJobInputSchema = z.object({
  quoteId: z.string().min(1),
  idempotencyKey: z.string().min(1).max(128),
});
export type CreateGenerationJobInput = z.infer<typeof createGenerationJobInputSchema>;

export const generationJobSchema = z.object({
  id: z.string(),
  courseId: z.string(),
  userId: z.string(),
  stage: generationStageSchema,
  status: generationJobStatusSchema,
  quoteId: z.string(),
  idempotencyKey: z.string(),
  attempt: z.number().int().positive(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  // Design decision 8: denormalized snapshot of the actual whole-credit
  // charge for this job (the immutable billing ledger's CHARGE entry
  // remains the source of truth - this is an audit/UI convenience mirror
  // of it). Null until the job succeeds and reconciliation has run.
  actualCreditsUsed: z.number().int().nonnegative().nullable(),
  // TASK "AI-ASSISTED SCRIPT EDITING": a narrow, already-validated proposal,
  // populated only for a succeeded `stage: "script_edit"` job (every other
  // stage always has this `null`) - see scriptEdit.ts's
  // `scriptEditProposalSchema` and generation.service.ts's `toWireJob`.
  // This is deliberately the ONLY thing exposed from the job's raw,
  // internal `resultPayloadJson` column - never that column itself.
  // `.nullable().optional()` (rather than a bare `.nullable()`) so the
  // field is OPTIONAL in both the parse input AND the inferred `GenerationJob`
  // TS type - every pre-existing caller/fixture across the whole frontend
  // and packages/shared/tests/schemas.test.ts that builds a wire job object
  // literal without this brand-new field keeps parsing AND typechecking
  // successfully, with no fixture updates required anywhere outside this
  // feature's own new tests. A real `toWireJob` response always supplies it
  // explicitly (null or a real proposal) regardless of this leniency.
  scriptEditProposal: scriptEditProposalSchema.nullable().optional(),
  // UX-3C.5C/5D: the validated AI Learning Outcomes proposal of a succeeded `learning_outcomes_edit` job; null/absent for every other stage.
  learningOutcomesProposal: learningOutcomesProposalSchema.nullable().optional(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});
export type GenerationJob = z.infer<typeof generationJobSchema>;
