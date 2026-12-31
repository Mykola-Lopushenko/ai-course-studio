import { createHash } from "node:crypto";
import {
  planReviewDecisionSchema,
  planReviewItemSchema,
  type PlanReviewCategory,
  type PlanReviewDecision,
  type PlanReviewItem,
  type PlanReviewRisk,
  type PlanSourceRef,
  type PlanValidationState,
} from "@ai-course-builder/shared";

/**
 * Pre-15C Milestone P1. Review-item construction, deterministic fingerprints, presentation grouping, and a PURE
 * approval-readiness evaluator.
 *
 * NOT IN P1: persistence of decisions, an approval endpoint, or any change to the existing deck approval
 * (`approveSlideDeckVersion`). `evaluatePlanApproval` is a reference contract that nothing in the application calls yet.
 * Decisions must come from trusted application storage, never from the plan JSON.
 */

/** Stable JSON: object keys sorted recursively, so equal content always hashes equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export const sha256Hex = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex");

export interface ReviewItemInput {
  scriptVersionId: string;
  slideId: string;
  category: PlanReviewCategory;
  severity: PlanReviewRisk;
  elementIds: string[];
  relationIds?: string[];
  visibleContent: string;
  sourceQuotes: PlanSourceRef[];
  /** sha-256 of the full text of every cited section, so a changed source invalidates the fingerprint. */
  sourceTextHashes: Record<string, string>;
  /** Extra identity material (e.g. relation type and endpoints). Must be deterministic and timestamp-free. */
  material?: Record<string, unknown>;
  reason: string;
  suggestedAction: string;
  signals?: string[];
}

/**
 * The fingerprint covers: reviewed content, its source references AND source text, relation endpoints/type, and the
 * script version. It deliberately excludes timestamps, reviewer identity and the human-readable reason/signals, so an
 * unchanged item keeps the same fingerprint across validation runs.
 */
export function reviewFingerprint(i: ReviewItemInput): string {
  return sha256Hex(
    canonicalJson({
      v: 1,
      category: i.category,
      scriptVersionId: i.scriptVersionId,
      slideId: i.slideId,
      elementIds: [...i.elementIds],
      relationIds: [...(i.relationIds ?? [])],
      visibleContent: i.visibleContent,
      sourceQuotes: i.sourceQuotes.map((q) => ({ sectionId: q.sectionId, quote: q.quote })),
      sourceTextHashes: i.sourceTextHashes,
      material: i.material ?? {},
    }),
  );
}

/** Stable id from what the item is about (not from a counter), so it survives unrelated plan edits. */
export function reviewItemId(
  i: Pick<ReviewItemInput, "slideId" | "category" | "elementIds" | "relationIds">,
): string {
  return `rv:${i.slideId}:${i.category}:${[...i.elementIds, ...(i.relationIds ?? [])].join("+") || "slide"}`;
}

export function buildReviewItem(i: ReviewItemInput): PlanReviewItem {
  return {
    id: reviewItemId(i),
    slideId: i.slideId,
    elementIds: [...i.elementIds],
    relationIds: [...(i.relationIds ?? [])],
    category: i.category,
    severity: i.severity,
    visibleContent: i.visibleContent,
    sourceQuotes: i.sourceQuotes.map((q) => ({ sectionId: q.sectionId, quote: q.quote })),
    reason: i.reason,
    suggestedAction: i.suggestedAction,
    fingerprint: reviewFingerprint(i),
    signals: [...(i.signals ?? [])],
  };
}

/**
 * Presentation-layer grouping of LOW-risk review items by slide. It only lists ids: the underlying items are untouched
 * and each one still needs its own decision. Medium/high items are never grouped.
 */
export interface ReviewGroup {
  slideId: string;
  severity: "low";
  itemIds: string[];
}

export function groupLowRiskReviewItemsBySlide(items: readonly PlanReviewItem[]): ReviewGroup[] {
  const bySlide = new Map<string, string[]>();
  for (const it of items) {
    if (it.severity !== "low") continue;
    const list = bySlide.get(it.slideId) ?? [];
    list.push(it.id);
    bySlide.set(it.slideId, list);
  }
  return [...bySlide.entries()].map(([slideId, itemIds]) => ({
    slideId,
    severity: "low" as const,
    itemIds,
  }));
}

// ---------------------------------------------------------------------------------------------------------------
// Approval-readiness (pure, not wired in).
// ---------------------------------------------------------------------------------------------------------------

export type PlanApprovalStatus =
  "BLOCKED_FAIL" | "BLOCKED_INCONCLUSIVE" | "BLOCKED_INCONSISTENT" | "PENDING_REVIEW" | "APPROVED";

export interface PlanApprovalEvaluation {
  status: PlanApprovalStatus;
  /** True only when `status === "APPROVED"`. */
  approvable: boolean;
  openReviewItemIds: string[];
  rejectedReviewItemIds: string[];
  /** Decisions made against an older fingerprint or another script version: they no longer count. */
  staleDecisionItemIds: string[];
  /** Decisions that failed the strict decision schema (e.g. no reviewer, forged extra keys). They never count. */
  invalidDecisionCount: number;
  reason: string;
}

export interface ApprovalContext {
  /** The approved script version the plan is being approved against. */
  scriptVersionId: string;
}

/**
 * Rules:
 *  - A deterministic FAIL blocks approval and cannot be overridden by any decision.
 *  - INCONCLUSIVE blocks approval; it is not approval.
 *  - Every review item needs its own valid decision: attributable reviewer, the CURRENT fingerprint, the CURRENT script
 *    version, decision "approved". If several decisions exist for an item the latest `decidedAt` wins.
 *  - A rejected item keeps the plan from being approvable.
 *  - Changing an item's content/source/endpoints changes its fingerprint, so earlier approvals become stale.
 *  - An internally inconsistent `result` (unknown state, malformed or duplicate review items, NEEDS_HUMAN_REVIEW with
 *    no items, PASS with items, empty script version) is BLOCKED_INCONSISTENT, never APPROVED.
 *
 * LIMITATION (by design in P1): this function cannot tell a genuine validator result from a forged one that is
 * internally consistent. Callers (P2) must pass a result freshly computed by `validateSlidePlans` from the stored
 * plan and the approved script, never a stored/client-supplied result, and must load decisions from trusted storage.
 */
export function evaluatePlanApproval(
  result: { state: PlanValidationState; reviewItems: readonly PlanReviewItem[] },
  decisions: readonly unknown[],
  ctx: ApprovalContext,
): PlanApprovalEvaluation {
  const empty = {
    openReviewItemIds: [] as string[],
    rejectedReviewItemIds: [] as string[],
    staleDecisionItemIds: [] as string[],
    invalidDecisionCount: 0,
  };
  if (result.state === "FAIL")
    return {
      ...empty,
      status: "BLOCKED_FAIL",
      approvable: false,
      reason: "a deterministic validation failure blocks approval and cannot be overridden",
    };
  if (result.state === "INCONCLUSIVE")
    return {
      ...empty,
      status: "BLOCKED_INCONCLUSIVE",
      approvable: false,
      reason: "validation was inconclusive; resolve it before approval",
    };

  const inconsistent = (reason: string): PlanApprovalEvaluation => ({
    ...empty,
    status: "BLOCKED_INCONSISTENT",
    approvable: false,
    reason,
  });
  const items: unknown = (result as { reviewItems?: unknown }).reviewItems;
  if (result.state !== "PASS" && result.state !== "NEEDS_HUMAN_REVIEW")
    return inconsistent("the validation result has an unknown state");
  if (!Array.isArray(items)) return inconsistent("the validation result has no review-item list");
  if (typeof ctx?.scriptVersionId !== "string" || ctx.scriptVersionId.trim().length === 0)
    return inconsistent("no script version to approve against");
  const seenIds = new Set<string>();
  for (const it of items) {
    if (!planReviewItemSchema.safeParse(it).success)
      return inconsistent("the validation result contains a malformed review item");
    const id = (it as PlanReviewItem).id;
    if (seenIds.has(id))
      return inconsistent("the validation result contains duplicate review-item ids");
    seenIds.add(id);
  }
  if (result.state === "NEEDS_HUMAN_REVIEW" && items.length === 0)
    return inconsistent("state is NEEDS_HUMAN_REVIEW but there are no review items");
  if (result.state === "PASS" && items.length > 0)
    return inconsistent("state is PASS but review items exist");

  const valid: PlanReviewDecision[] = [];
  let invalid = 0;
  for (const d of decisions) {
    const p = planReviewDecisionSchema.safeParse(d);
    if (p.success) valid.push(p.data);
    else invalid++;
  }
  const open: string[] = [];
  const rejected: string[] = [];
  const stale: string[] = [];
  for (const item of result.reviewItems) {
    const mine = valid
      .filter((d) => d.reviewItemId === item.id)
      .sort((a, b) => (a.decidedAt < b.decidedAt ? 1 : a.decidedAt > b.decidedAt ? -1 : 0));
    const latest = mine[0];
    if (!latest) {
      open.push(item.id);
    } else if (
      latest.fingerprint !== item.fingerprint ||
      latest.scriptVersionId !== ctx.scriptVersionId
    ) {
      stale.push(item.id);
      open.push(item.id);
    } else if (latest.decision === "rejected") {
      rejected.push(item.id);
    }
  }
  const base = {
    openReviewItemIds: open,
    rejectedReviewItemIds: rejected,
    staleDecisionItemIds: stale,
    invalidDecisionCount: invalid,
  };
  if (open.length || rejected.length) {
    return {
      ...base,
      status: "PENDING_REVIEW",
      approvable: false,
      reason: `${open.length} item(s) without a valid current decision, ${rejected.length} rejected`,
    };
  }
  return {
    ...base,
    status: "APPROVED",
    approvable: true,
    reason: result.reviewItems.length
      ? "every review item has a valid, current, attributable approval"
      : "no review items and no failures",
  };
}
