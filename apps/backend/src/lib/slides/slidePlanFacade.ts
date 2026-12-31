import {
  type PlanReviewDecision,
  type PlanReviewItem,
  type SlidePlanRenderMode,
} from "@ai-course-builder/shared";
import {
  canonicalJson,
  evaluatePlanApproval,
  sha256Hex,
  type PlanApprovalEvaluation,
} from "./reviewItems";
import { renderSlidePlanV2, RENDERER_VERSION } from "./render/renderSlidePlanV2";
import type { RenderResult } from "./render/renderTypes";
import type { ApprovedScriptInput } from "./sourceSpanResolver";
import { validateSlidePlans, type PlanValidationResult } from "./slidePlanValidator";

/** The authoritative per-deck slide ceiling (D4), re-exported so the persistence boundary reads the same number. */
export { MAX_SLIDE_PLAN_SLIDES } from "./slidePlanLimits";

/**
 * Pre-15C Milestone P3B-2B.10A. The ONLY production-facing entry point to Slide Plan v2 (the single file the renderer
 * isolation guard names). It composes existing implementations and adds no logic of its own.
 *
 * Boundary (enforced by tests/slidePlanFacade.test.ts):
 *  - No provider clients, env, network, Prisma, storage, billing or jobs. No planner / experiments / liveExperiment.
 *  - No filesystem access from this file. Rendering NEVER passes `outputPath`, so the renderer returns an in-memory
 *    `buffer` + `manifest`; persisting the bytes is the future service's job (upload via the artifact store).
 *  - Deliberately narrow inputs: no `validatorOptions` (so density/coverage/user-addition settings cannot be weakened
 *    by a caller), no caller-supplied validation result, and no approval flags. Approval exists only as the output of
 *    `evaluatePlanApproval` over TRUSTED, server-loaded decisions, recomputed against a freshly validated plan.
 *
 * Future service contract: decisions must come from storage with server-assigned `decidedAt` and a deterministic
 * per-item revision order (the evaluator keeps the latest decision per item by `decidedAt`).
 */

/** Result of validating one assembled plan against the approved source script it is bound to. */
export type SlidePlanValidation = PlanValidationResult;

/** 1. Validate an assembled Slide Plan v2 deck (untrusted) against the approved script. */
export function validateAssembledPlan(
  slides: unknown,
  script: ApprovedScriptInput,
): SlidePlanValidation {
  return validateSlidePlans(slides, script);
}

/** 2. Semantic review items for a validated plan (deterministic, fingerprinted, no timestamps). */
export function buildPlanReviewItems(
  slides: unknown,
  script: ApprovedScriptInput,
): readonly PlanReviewItem[] {
  return validateSlidePlans(slides, script).reviewItems;
}

/**
 * 5. Fingerprint an assembled plan (the `slides` array exactly as stored). sha-256 hex of `canonicalJson(slides)`:
 * object keys are sorted recursively and `undefined` properties are dropped, so key order never changes the result;
 * array order is preserved and is meaningful. Pure and deterministic; it validates nothing and trusts nothing.
 */
export function fingerprintPlan(slides: unknown): string {
  return sha256Hex(canonicalJson(slides));
}

/**
 * 6. Fingerprint the approved script a plan is bound to. Byte-for-byte the same algorithm as the planner's sentence
 * index fingerprint (pinned by a golden-vector test): it binds the script version id and, per section in order,
 * `id` (null when absent), `heading` and `content`. Legacy sections without an id must be given their `section-<n>`
 * fallback id by the caller BEFORE calling this, exactly as the script and slide services do.
 */
export function fingerprintScript(script: ApprovedScriptInput): string {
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

/**
 * 7. Fingerprint the APPROVING decision set of a plan: for every review item the latest decision (greatest `decidedAt`,
 * the evaluator's own rule), kept only when it approves, reduced to its identifying fields and sorted by review-item id.
 * sha-256 hex of `canonicalJson` of that list, so the order the rows were loaded in never matters. A plan with no review
 * items has the (valid, constant) fingerprint of the empty list. Pure; it decides nothing about whether the plan is
 * approvable - that is `evaluateAssembledPlanApproval`'s job - it only names the evidence a strict render relied on.
 */
export function fingerprintDecisionSet(decisions: readonly PlanReviewDecision[]): string {
  const latest = new Map<string, PlanReviewDecision>();
  for (const d of decisions) {
    const prev = latest.get(d.reviewItemId);
    if (!prev || Date.parse(d.decidedAt) >= Date.parse(prev.decidedAt))
      latest.set(d.reviewItemId, d);
  }
  const approving = [...latest.values()]
    .filter((d) => d.decision === "approved")
    .sort((a, b) =>
      a.reviewItemId < b.reviewItemId ? -1 : a.reviewItemId > b.reviewItemId ? 1 : 0,
    )
    .map((d) => ({
      reviewItemId: d.reviewItemId,
      fingerprint: d.fingerprint,
      decision: d.decision,
      reviewerId: d.reviewerId,
      decidedAt: d.decidedAt,
      scriptVersionId: d.scriptVersionId,
    }));
  return sha256Hex(canonicalJson(approving));
}

/** Version string of the renderer behind `renderEditablePptx`; recorded on every persisted render. */
export const SLIDE_PLAN_RENDERER_VERSION: string = RENDERER_VERSION;

export interface EvaluateApprovalInput {
  slides: unknown;
  script: ApprovedScriptInput;
  /** TRUSTED decisions loaded by the server. Never client-supplied approval flags; invalid entries are ignored and counted. */
  decisions: readonly PlanReviewDecision[];
}

/** 3. Evaluate approval. Re-validates the plan itself; the script version binds decisions to this plan. */
export function evaluateAssembledPlanApproval(
  input: EvaluateApprovalInput,
): PlanApprovalEvaluation {
  const validation = validateSlidePlans(input.slides, input.script);
  return evaluatePlanApproval(validation, input.decisions, {
    scriptVersionId: input.script.scriptVersionId,
  });
}

export interface RenderEditablePptxInput {
  slides: unknown;
  script: ApprovedScriptInput;
  mode: SlidePlanRenderMode;
  /** TRUSTED decisions, consulted only in strict mode. */
  decisions?: readonly PlanReviewDecision[];
  deckTitle?: string;
}

export type RenderEditablePptxResult = Omit<RenderResult, "outputPath">;

/**
 * 4. Render an editable PPTX in memory. `evaluation` never establishes approval; `strict` is blocked unless the renderer's
 * own recomputation says the trusted decisions approve every current review item. Unknown modes fail closed (strict).
 */
export async function renderEditablePptx(
  input: RenderEditablePptxInput,
): Promise<RenderEditablePptxResult> {
  const result = await renderSlidePlanV2({
    slides: input.slides,
    approvedScript: input.script,
    mode: input.mode === "evaluation" ? "evaluation" : "strict",
    reviewDecisions: input.mode === "evaluation" ? undefined : (input.decisions ?? []),
    deckTitle: input.deckTitle,
  });
  const { outputPath: _unused, ...rest } = result;
  void _unused;
  return rest;
}
