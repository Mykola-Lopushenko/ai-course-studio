import { z } from "zod";

/**
 * UX-3C.5C/5D. Shared contracts for the canonical Brief DRAFT lifecycle: Learning Outcomes editing, seed provenance, version history and the
 * AI Learning Outcomes proposal. PURE (no I/O, no Node APIs): the backend (authoritative) and the frontend share every rule here.
 *
 * Ownership. Learning Outcomes are not an entity: they are the string list at `contentJson.audienceAndGoals.learningOutcomes` of a canonical Brief
 * version. A confirmed (APPROVED / WAIVED) version is immutable; every edit happens on an unconfirmed IN_REVIEW draft.
 */

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Outcomes value rules
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Limits. The Intake schemas (course.ts / completedIntake.ts) require every outcome to be a non-empty trimmed string and at least one outcome, but define NO maximum length
 * and NO maximum count. These bounds are therefore NEW and deliberately generous: they exist so an edit request, an AI proposal and a stored value are all bounded.
 */
export const LEARNING_OUTCOME_MAX_LENGTH = 2000;
export const LEARNING_OUTCOMES_MAX_COUNT = 50;

export const learningOutcomeSchema = z
  .string({ required_error: "Learning outcomes cannot be empty", invalid_type_error: "Learning outcomes must be text" })
  .trim()
  .min(1, "Learning outcomes cannot be empty")
  .max(LEARNING_OUTCOME_MAX_LENGTH, `Each learning outcome must be at most ${LEARNING_OUTCOME_MAX_LENGTH} characters`);

export const learningOutcomesSchema = z
  .array(learningOutcomeSchema)
  .min(1, "Add at least one learning outcome")
  .max(LEARNING_OUTCOMES_MAX_COUNT, `Use at most ${LEARNING_OUTCOMES_MAX_COUNT} learning outcomes`);
export type LearningOutcomes = z.infer<typeof learningOutcomesSchema>;

/** Reads the outcomes of a canonical content object. null when the path is absent or is not a list of non-empty strings (never repaired or coerced). */
export function readCanonicalOutcomes(content: unknown): string[] | null {
  if (typeof content !== "object" || content === null || Array.isArray(content)) return null;
  const audience = (content as Record<string, unknown>).audienceAndGoals;
  if (typeof audience !== "object" || audience === null || Array.isArray(audience)) return null;
  const list = (audience as Record<string, unknown>).learningOutcomes;
  if (!Array.isArray(list)) return null;
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string" || item.trim().length === 0) return null;
    out.push(item);
  }
  return out;
}

/**
 * Path-targeted write: returns a COPY of `content` whose `audienceAndGoals.learningOutcomes` is `outcomes`. Everything else is carried over untouched
 * (including unknown keys). This is deliberately not a deep merge.
 */
export function withCanonicalOutcomes(content: unknown, outcomes: readonly string[]): Record<string, unknown> {
  const base = typeof content === "object" && content !== null && !Array.isArray(content) ? (content as Record<string, unknown>) : {};
  const audienceRaw = base.audienceAndGoals;
  const audience = typeof audienceRaw === "object" && audienceRaw !== null && !Array.isArray(audienceRaw) ? (audienceRaw as Record<string, unknown>) : {};
  return { ...base, audienceAndGoals: { ...audience, learningOutcomes: [...outcomes] } };
}

/** Exact (ordered, case- and whitespace-sensitive) list equality. Order is meaningful: a reorder is a change. */
export function outcomesEqual(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Seed provenance (persisted on CanonicalBriefVersion.seedProvenanceJson)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, "Expected a 64-character lowercase hex digest");

export const CANONICAL_SEED_ALGORITHM = "canonical-seed-v1" as const;

export const canonicalSeedPredecessorSchema = z
  .object({
    id: z.string().min(1),
    version: z.number().int().positive(),
    status: z.enum(["in_review", "approved", "waived"]),
    revision: z.number().int().positive(),
    /** SHA-256 of the predecessor's canonicalized content at the moment it was frozen / read. A fingerprint, never a substitute for identity + revision. */
    contentSha256: sha256HexSchema,
    basisBriefVersionId: z.string().min(1),
  })
  .strict();
export type CanonicalSeedPredecessor = z.infer<typeof canonicalSeedPredecessorSchema>;

export const canonicalSeedOutcomesDecisionSchema = z.enum([
  "no_predecessor", // nothing to reconcile: the analysed Setup value was used
  "adopt_setup", // the predecessor's outcomes were never authored in the Brief: the updated Setup value was used
  "preserve_brief", // Setup did not change since the predecessor's basis: the Brief-authored value was preserved
  "same_value", // both sides ended up identical
  "canonical_unreadable", // the predecessor's outcomes could not be read: nothing to preserve, the Setup value was used
  "conflict", // both sides changed differently (or ownership is uncertain): the user must choose
  "predecessor_changed", // the frozen predecessor no longer matches: Setup value used, draft born stale
  "manual_fork", // a draft forked from a confirmed version by a manual edit: content is the confirmed content with the user's edit
]);
export type CanonicalSeedOutcomesDecision = z.infer<typeof canonicalSeedOutcomesDecisionSchema>;

export const canonicalSeedConflictSchema = z
  .object({
    reason: z.enum(["BOTH_CHANGED", "BASIS_UNREADABLE", "BASIS_MISSING"]),
    /** What the analysed Setup (Intake) snapshot says. */
    setupOutcomes: z.array(z.string()).max(LEARNING_OUTCOMES_MAX_COUNT * 2),
    /** What the predecessor Brief said. */
    briefOutcomes: z.array(z.string()).max(LEARNING_OUTCOMES_MAX_COUNT * 2),
  })
  .strict();
export type CanonicalSeedConflict = z.infer<typeof canonicalSeedConflictSchema>;

export const canonicalSeedResolutionSchema = z
  .object({
    choice: z.enum(["use_setup", "preserve_brief", "manual"]),
    resolvedAt: z.string().datetime(),
    /** SHA-256 of the canonicalized outcomes list the resolution produced. */
    resultSha256: sha256HexSchema,
  })
  .strict();
export type CanonicalSeedResolution = z.infer<typeof canonicalSeedResolutionSchema>;

export const canonicalSeedProvenanceSchema = z
  .object({
    v: z.literal(1),
    algorithm: z.literal(CANONICAL_SEED_ALGORITHM),
    source: z.enum(["analysis", "manual_fork"]),
    /** The immutable Intake snapshot (CourseBriefVersion) the content was seeded from. */
    analysedBasisId: z.string().min(1),
    predecessor: canonicalSeedPredecessorSchema.nullable(),
    predecessorCheck: z.enum(["not_applicable", "verified", "mismatch", "unverified_legacy_job"]),
    outcomes: z
      .object({
        decision: canonicalSeedOutcomesDecisionSchema,
        conflict: canonicalSeedConflictSchema.nullable(),
        resolution: canonicalSeedResolutionSchema.nullable(),
      })
      .strict(),
  })
  .strict();
export type CanonicalSeedProvenance = z.infer<typeof canonicalSeedProvenanceSchema>;

/** True when the provenance records a conflict the user has not explicitly resolved. */
export function hasUnresolvedOutcomesConflict(provenance: CanonicalSeedProvenance | null | undefined): boolean {
  return !!provenance && provenance.outcomes.conflict !== null && provenance.outcomes.resolution === null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Version history (D2)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** How a version relates to the course right now. Computed by the server from authoritative rows; never inferred by the client. */
export const canonicalBriefVersionRoleSchema = z.enum([
  "current_confirmed", // the APPROVED / WAIVED version downstream work uses
  "active_draft", // the one IN_REVIEW draft that can still be edited or confirmed
  "discarded_draft", // an explicitly discarded draft (history)
  "superseded", // a version replaced by a newer one (history)
  "other",
]);
export type CanonicalBriefVersionRole = z.infer<typeof canonicalBriefVersionRoleSchema>;

export const canonicalBriefVersionSummarySchema = z
  .object({
    id: z.string(),
    /** IMMUTABLE internal version number (allocation, cursors, provenance). NEVER show it to a user: use `displayNumber`. */
    version: z.number().int().positive(),
    /** R5.FIX5.B. The user-facing sequential number: this row's 1-based rank among the course's VISIBLE (not removed-from-history) versions, ordered by `version`. Computed by the server over the complete visible history, so it never depends on the loaded page. Derived on every read and never persisted. */
    displayNumber: z.number().int().positive(),
    /** R5.FIX5.D. Server-computed, from the SAME snapshot and the SAME rule the removal mutation applies: whether "Remove from history" may be offered. false for the confirmed version, the active draft, non-historical states, versions at or above the confirmed boundary and archived courses. A hint only: the mutation re-validates under the Course lock. */
    canRemoveFromHistory: z.boolean(),
    status: z.string(),
    role: canonicalBriefVersionRoleSchema,
    revision: z.number().int().positive(),
    basisBriefVersionId: z.string(),
    createdAt: z.string().datetime(),
    confirmedAt: z.string().datetime().nullable(),
    discardedAt: z.string().datetime().nullable(),
    /** null = no provenance was ever recorded (legacy). Never inferred. */
    seedSource: z.enum(["analysis", "manual_fork"]).nullable(),
    hasUnresolvedConflict: z.boolean(),
  })
  .strict();
export type CanonicalBriefVersionSummary = z.infer<typeof canonicalBriefVersionSummarySchema>;

export const canonicalBriefVersionsResponseSchema = z
  .object({
    currentConfirmedId: z.string().nullable(),
    activeDraftId: z.string().nullable(),
    latestId: z.string().nullable(),
    versions: z.array(canonicalBriefVersionSummarySchema),
    /** true when older versions were omitted from `versions` (bounded list). */
    truncated: z.boolean(),
    /** Pagination cursor: pass as `?before=` to load the next older page (versions strictly below it). null = nothing older. The confirmed version and the active draft are ALWAYS on the first page. */
    nextBefore: z.number().int().positive().nullable(),
    /** R5.FIX5.B. The user-facing number the NEXT draft will show (visible versions + 1). The persisted number is allocated separately (max + 1 over ALL rows) and is never reused. */
    nextDraftDisplayNumber: z.number().int().positive(),
    /** R5.FIX5.D. Non-persisted fingerprint of the complete VISIBLE history (membership, order, status, discard state, confirmed and draft ids), computed inside the same snapshot and independent of paging. Pages loaded by different requests are merged only when their tokens are equal. */
    historyToken: z.string().min(1),
    /** R5.FIX5.F. Ids of rows delivered ONLY because they are pinned (confirmed version, active draft, latest visible) although older than the first page's natural window. Empty on every later page. Such a row legitimately appears again, with identical metadata, at its natural position on a later page. */
    supplementalVersionIds: z.array(z.string()),
    capabilities: z
      .object({
        /** Whether a NEW AI Learning Outcomes proposal can be requested at all. false = real execution is gated; no quote can be created. */
        aiOutcomes: z.object({ available: z.boolean(), reason: z.enum(["GATED"]).nullable() }).strict(),
      })
      .strict(),
  })
  .strict();
export type CanonicalBriefVersionsResponse = z.infer<typeof canonicalBriefVersionsResponseSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Draft mutations
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * PUT /api/courses/:courseId/canonical-brief/outcomes
 *
 * `baseVersionId` + `expectedRevision` identify the exact version state the editor loaded. A change is applied only when both still match; equality of content alone is never
 * trusted (ABA). Replay: a duplicate of an already applied request (the draft is now at expectedRevision + 1 and its outcomes equal `outcomes`) returns the draft unchanged.
 */
export const saveLearningOutcomesRequestSchema = z
  .object({
    baseVersionId: z.string().min(1),
    expectedRevision: z.number().int().positive(),
    outcomes: learningOutcomesSchema,
  })
  .strict();
export type SaveLearningOutcomesRequest = z.infer<typeof saveLearningOutcomesRequestSchema>;

export const saveLearningOutcomesOutcomeSchema = z.enum(["created_draft", "updated_draft", "unchanged"]);
export type SaveLearningOutcomesOutcome = z.infer<typeof saveLearningOutcomesOutcomeSchema>;

export const discardCanonicalDraftRequestSchema = z.object({ expectedRevision: z.number().int().positive() }).strict();
export type DiscardCanonicalDraftRequest = z.infer<typeof discardCanonicalDraftRequestSchema>;

/**
 * R5.FIX5.B. POST /api/courses/:courseId/canonical-brief/:versionId/hide-from-history. The target is the immutable version id. No body is needed: removal from history changes no
 * content, so it carries no content revision. `hidden` = this call removed it; `already_hidden` = an earlier call did (the original timestamp is returned unchanged).
 */
/**
 * R5.FIX5.D. The CLOSED set of application error codes a "remove from history" request is definitively REFUSED with (the server decided, under the Course lock, and wrote nothing). A client may
 * treat a failed request as a definite refusal ONLY when the response carries one of these codes; any other failure (network error, timeout, 408, 429, 5xx, an uncoded 4xx from a proxy) is
 * UNRESOLVED, because the original request may still commit. `CANONICAL_VERSION_REMOVED_FROM_HISTORY` (the detail read) confirms the removal instead.
 */
export const CANONICAL_HIDE_REFUSAL_CODES = ["CANONICAL_HIDE_CURRENT_CONFIRMED", "CANONICAL_HIDE_ACTIVE_DRAFT", "CANONICAL_HIDE_NOT_HISTORICAL", "COURSE_ARCHIVED"] as const;

export const hideCanonicalBriefFromHistoryRequestSchema = z.object({}).strict();
export type HideCanonicalBriefFromHistoryRequest = z.infer<typeof hideCanonicalBriefFromHistoryRequestSchema>;
export const hideCanonicalBriefFromHistoryResponseSchema = z
  .object({ outcome: z.enum(["hidden", "already_hidden"]), versionId: z.string(), historyHiddenAt: z.string().datetime() })
  .strict();
export type HideCanonicalBriefFromHistoryResponse = z.infer<typeof hideCanonicalBriefFromHistoryResponseSchema>;

/** F1: REQUIRED. There is no unconditional confirmation: the revision the reviewer saw must still be current, checked server-side under the Course lock. */
export const confirmCanonicalBriefRequestSchema = z.object({ expectedRevision: z.number().int().positive() }).strict();
export type ConfirmCanonicalBriefRequest = z.infer<typeof confirmCanonicalBriefRequestSchema>;

export const resolveOutcomesConflictRequestSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    choice: z.enum(["use_setup", "preserve_brief", "manual"]),
    outcomes: learningOutcomesSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.choice === "manual" && value.outcomes === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outcomes"], message: "Replacement outcomes are required for a manual resolution" });
    }
    if (value.choice !== "manual" && value.outcomes !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outcomes"], message: "Outcomes are only accepted for a manual resolution" });
    }
  });
export type ResolveOutcomesConflictRequest = z.infer<typeof resolveOutcomesConflictRequestSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// AI Learning Outcomes proposal (stage `learning_outcomes_edit`)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export const LEARNING_OUTCOMES_EDIT_STAGE = "learning_outcomes_edit" as const;

export const learningOutcomesOperationSchema = z.enum([
  "improve_clarity",
  "make_specific",
  "make_measurable",
  "suggest_additional",
  "remove_overlap",
  "custom",
]);
export type LearningOutcomesOperation = z.infer<typeof learningOutcomesOperationSchema>;

export const learningOutcomesScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }).strict(),
  z.object({ kind: z.literal("one"), index: z.number().int().nonnegative() }).strict(),
]);
export type LearningOutcomesScope = z.infer<typeof learningOutcomesScopeSchema>;

export const LEARNING_OUTCOMES_INSTRUCTIONS_MAX_LENGTH = 1000;

/**
 * The complete client-supplied input of a quote/job. The server resolves the outcomes themselves from the SAVED draft (or confirmed version) named by
 * `baseVersionId`; the client never supplies the text being edited. Unsaved local edits must be saved first.
 */
export const learningOutcomesEditRequestInputSchema = z
  .object({
    baseVersionId: z.string().min(1),
    baseRevision: z.number().int().positive(),
    operation: learningOutcomesOperationSchema,
    scope: learningOutcomesScopeSchema,
    instructions: z.string().trim().max(LEARNING_OUTCOMES_INSTRUCTIONS_MAX_LENGTH).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.operation === "custom" && !(value.instructions && value.instructions.length > 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["instructions"], message: 'A custom instruction is required when the operation is "custom"' });
    }
    if ((value.operation === "suggest_additional" || value.operation === "remove_overlap") && value.scope.kind !== "all") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["scope"], message: "This operation applies to the whole list" });
    }
  });
export type LearningOutcomesEditRequestInput = z.infer<typeof learningOutcomesEditRequestInputSchema>;

/** What the provider must return, and ONLY this. `.strict()` so extra keys fail validation instead of being accepted. */
export const learningOutcomesAiOutputSchema = z
  .object({
    outcomes: learningOutcomesSchema,
    rationale: z.string().trim().max(600).optional(),
  })
  .strict();
export type LearningOutcomesAiOutput = z.infer<typeof learningOutcomesAiOutputSchema>;

/** The validated proposal exposed on the job's wire representation. Everything the UI needs to compare and later apply it; nothing else from the raw result. */
export const learningOutcomesProposalSchema = z
  .object({
    v: z.literal(1),
    baseVersionId: z.string().min(1),
    baseRevision: z.number().int().positive(),
    analysedBasisId: z.string().min(1),
    /** SHA-256 of the canonicalized original outcomes the provider was shown. */
    inputSha256: sha256HexSchema,
    operation: learningOutcomesOperationSchema,
    scope: learningOutcomesScopeSchema,
    originalOutcomes: learningOutcomesSchema,
    /** The COMPLETE resulting list (for a single-outcome scope: the original list with that one item replaced). */
    proposedOutcomes: learningOutcomesSchema,
    rationale: z.string().nullable(),
  })
  .strict();
export type LearningOutcomesProposal = z.infer<typeof learningOutcomesProposalSchema>;

export const generationJobListResponseSchema = z.object({ jobs: z.array(z.unknown()) }).strict();
