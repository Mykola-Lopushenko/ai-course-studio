import { z } from "zod";
import { SLIDE_PLAN_VERSION, planReviewItemSchema, planValidationStateSchema } from "./slidePlan";

/**
 * Pre-15C Milestone P3B-2B.10A. Shared CONTRACTS for future Slide Plan v2 persistence and website integration.
 *
 * Contracts only: nothing here is persisted, routed or rendered yet, and none of it touches the v1 wire schema
 * (`slideCoreSchema` is unchanged and carries no `plan`). Canonical v2 shapes (`planReviewItemSchema`,
 * `planValidationStateSchema`, the plan version constant) are reused, not redefined.
 *
 * Two families, deliberately distinct:
 *  - CLIENT REQUEST models (`*Submission*` / `*Request*`): strict, and they carry no authority. A client may never
 *    send approval status, `humanApprovalEstablished`, `strictRenderAllowed`, reviewer identity, timestamps or a script
 *    version. The server derives the reviewer from the session, `decidedAt` from its own clock and the script version
 *    from the stored plan version. A client fingerprint is only a concurrency token: it is compared with the current
 *    server-computed fingerprint and a mismatch is a conflict, never a trusted value.
 *  - SERVER READ models (`*Meta*` / `*ReadModel*`): what the server reports back. Clients never send these.
 *
 * Persistence requirement (documented, not implemented): `evaluatePlanApproval` picks the latest decision per item by
 * `decidedAt`. The persistence layer must therefore assign `decidedAt` on the server (never from a client) and keep a
 * deterministic, monotonically increasing per-item `revision` so ties and clock skew cannot reorder decisions.
 */

const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Evaluation renders never establish approval. Strict renders require valid trusted approval. */
export const slidePlanRenderModeSchema = z.enum(["evaluation", "strict"]);
export type SlidePlanRenderMode = z.infer<typeof slidePlanRenderModeSchema>;

/** Mirrors the backend evaluator's `PlanApprovalStatus` exactly. */
export const slidePlanReviewStatusSchema = z.enum([
  "BLOCKED_FAIL",
  "BLOCKED_INCONCLUSIVE",
  "BLOCKED_INCONSISTENT",
  "PENDING_REVIEW",
  "APPROVED",
]);
export type SlidePlanReviewStatus = z.infer<typeof slidePlanReviewStatusSchema>;

/** Per-item resolution as computed by the server from trusted decisions. */
export const slidePlanReviewResolutionSchema = z.enum(["open", "approved", "rejected", "stale"]);
export type SlidePlanReviewResolution = z.infer<typeof slidePlanReviewResolutionSchema>;

/** SERVER READ MODEL. Identity and metadata of one immutable plan version, bound to one script version. */
export const slidePlanVersionMetaSchema = z
  .object({
    id: z.string().min(1),
    scriptVersionId: z.string().min(1),
    planVersion: z.literal(SLIDE_PLAN_VERSION),
    /** sha-256 of the canonical plan JSON; lets a client detect that the plan changed under it. */
    planFingerprint: fingerprintSchema,
    validationState: planValidationStateSchema,
    reviewStatus: slidePlanReviewStatusSchema,
    createdAt: z.string().datetime(),
    /**
     * A4-M1-D1. The id of the generation job that produced this plan (the persisted `SlidePlanVersion.generationJobId`), or
     * `null` for a plan with no job association (dev fixture, offline import). It is the ONLY reliable way for a client to
     * bind a succeeded `slide_plan` job to the plan it created; a client must never infer the result from timestamps, version
     * numbers or the script version.
     */
    generationJobId: z.string().min(1).nullable(),
  })
  .strict();
export type SlidePlanVersionMeta = z.infer<typeof slidePlanVersionMetaSchema>;

/** SERVER READ MODEL. The canonical review item plus its current server-computed resolution. */
export const slidePlanReviewItemReadModelSchema = planReviewItemSchema
  .extend({ resolution: slidePlanReviewResolutionSchema })
  .strict();
export type SlidePlanReviewItemReadModel = z.infer<typeof slidePlanReviewItemReadModelSchema>;

/**
 * CLIENT REQUEST. One reviewer verdict. `.strict()` rejects reviewerId, decidedAt, revision, scriptVersionId, status and
 * any approval flag. `fingerprint` is a concurrency token only. `clientRequestId` is the idempotency key: the server
 * scopes it to (plan, authenticated reviewer), so a retry with the same id replays the stored decision and the same id
 * with a different payload is a conflict.
 */
export const slidePlanReviewDecisionSubmissionSchema = z
  .object({
    reviewItemId: z.string().min(1),
    fingerprint: fingerprintSchema,
    decision: z.enum(["approved", "rejected"]),
    clientRequestId: z.string().trim().min(1).max(128),
  })
  .strict();
export type SlidePlanReviewDecisionSubmission = z.infer<
  typeof slidePlanReviewDecisionSubmissionSchema
>;

/**
 * CLIENT REQUEST. Ask the server to render. Only the mode is client-chosen; whether strict is allowed is decided by
 * the server from trusted decisions. `.strict()` rejects `humanApprovalEstablished`, `strictRenderAllowed` and friends.
 */
export const slidePlanRenderRequestSchema = z
  .object({
    mode: slidePlanRenderModeSchema,
  })
  .strict();
export type SlidePlanRenderRequest = z.infer<typeof slidePlanRenderRequestSchema>;

/** SERVER READ MODEL. Metadata of one rendered PPTX artifact. `approvalEstablished` is server-computed. */
export const slidePlanArtifactMetaSchema = z
  .object({
    planVersionId: z.string().min(1),
    artifactId: z.string().min(1),
    mode: slidePlanRenderModeSchema,
    rendererVersion: z.string().min(1),
    approvalEstablished: z.boolean(),
    createdAt: z.string().datetime(),
  })
  .strict()
  .refine((a) => a.mode === "strict" || a.approvalEstablished === false, {
    message: "an evaluation render can never establish approval",
    path: ["approvalEstablished"],
  });
export type SlidePlanArtifactMeta = z.infer<typeof slidePlanArtifactMetaSchema>;
