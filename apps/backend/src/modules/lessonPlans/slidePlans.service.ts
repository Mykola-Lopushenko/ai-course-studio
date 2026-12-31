import type { PrismaClient, SlidePlanReviewDecision, SlidePlanVersion } from "@prisma/client";
import { z } from "zod";
import {
  planReviewItemSchema,
  planValidationStateSchema,
  slideSchema,
  type Slide,
  type PlanValidationState,
  type SlidePlanArtifactMeta,
  type SlidePlanReviewItemReadModel,
  type SlidePlanReviewResolution,
  type SlidePlanReviewStatus,
  type SlidePlanVersionMeta,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import {
  getApprovedSlidePlanPointer,
  getSlidePlanVersionWithHistory,
} from "./slidePlanPersistence";
import {
  computeSlidePlanStaleness,
  shouldPersistStale,
  type ApprovedScriptState,
  type SlidePlanStaleReason,
  type SlidePlanStaleness,
} from "./slidePlanStalePolicy";

// The policy lives in one module; re-exported here so the A1 public surface is unchanged.
export { computeSlidePlanStaleness };
export type { SlidePlanStaleReason, SlidePlanStaleness };

/**
 * P3B-2B.10C-A1. READ-ONLY Slide Plan v2 service: list versions, read one version with its review/decision history,
 * and detect stale plans. Every method writes nothing (no create/update/delete/transaction), is not wired to any route,
 * and does not import the slide-plan facade (nothing here needs validation or rendering).
 *
 * Ownership follows the existing stage-module pattern (slides.service.ts getOwnedLesson): the caller passes the
 * `workspaceId` it resolved from the authenticated session; the course must belong to that workspace, the lesson to
 * that course, and a plan to that lesson. Every miss is the same 404 for "does not exist" and "belongs to someone
 * else", so no id's existence is confirmed to a non-owner.
 *
 * STALENESS is COMPUTED from persisted provenance (the plan's scriptVersionId against the lesson's CURRENTLY approved
 * script and that script's status) and merely reported. The persisted `isStale` flag is one input, never the only one,
 * so a plan is reported stale even if nothing has flagged it yet. Flagging it is a write and belongs to a later task.
 * Approval itself is NOT computed here: `reviewStatus` is the stored cache of the server's evaluator, and per-item
 * `resolution` is a display aid derived from the stored decisions (latest revision wins, a fingerprint or script
 * mismatch is "stale"); neither grants anything.
 */

export interface SlidePlanLessonContext {
  workspaceId: string;
  courseId: string;
  lessonId: string;
}

/** Shared read model plus the few listing fields it does not carry. */
export type SlidePlanVersionSummary = SlidePlanVersionMeta & {
  version: number;
  sourceType: "AI_GENERATED" | "OFFLINE_IMPORT" | "MOCK";
  approvedAt: string | null;
  staleness: SlidePlanStaleness;
};

export type ApprovedSlidePlanPointerView =
  | { state: "NONE"; planId: null }
  | { state: "CURRENT"; planId: string }
  | { state: "INVALID"; planId: string | null; reason: string };

export interface SlidePlanVersionList {
  versions: SlidePlanVersionSummary[];
  approvedPointer: ApprovedSlidePlanPointerView;
}

export interface SlidePlanDecisionReadModel {
  id: string;
  reviewItemId: string;
  itemFingerprint: string;
  revision: number;
  decision: "approved" | "rejected";
  reviewerId: string;
  scriptVersionId: string;
  decidedAt: string;
}

/** One machine-validation finding as stored at creation (mirrors the validator's ValidationItem). */
const diagnosticItemSchema = z.object({
  layer: z.string().min(1),
  state: planValidationStateSchema,
  check: z.string().min(1),
  slideId: z.string().nullable(),
  elementId: z.string().nullable(),
  message: z.string(),
});
const diagnosticWarningSchema = z.object({
  slideId: z.string().nullable(),
  check: z.string().min(1),
  message: z.string(),
});
const diagnosticsSchema = z.object({
  items: z.array(diagnosticItemSchema),
  warnings: z.array(diagnosticWarningSchema),
});
export type SlidePlanDiagnosticItem = z.infer<typeof diagnosticItemSchema> & {
  state: PlanValidationState;
};
export type SlidePlanDiagnosticWarning = z.infer<typeof diagnosticWarningSchema>;
export interface SlidePlanDiagnostics {
  items: SlidePlanDiagnosticItem[];
  warnings: SlidePlanDiagnosticWarning[];
}

export interface SlidePlanVersionDetail {
  plan: SlidePlanVersionSummary;
  /**
   * The stored, immutable slides exactly as persisted (returned verbatim, never normalised). Detail only: the list
   * endpoint never carries them. Empty when the stored content no longer parses - see `contentIssues`.
   */
  slides: Slide[];
  /** The machine-validation findings stored at creation, in a frontend-safe shape. Empty when unreadable. */
  diagnostics: SlidePlanDiagnostics;
  /** Which stored parts could not be read as their contract (corruption guard). Normally empty; never an error. */
  contentIssues: ("slides" | "diagnostics")[];
  reviewItems: SlidePlanReviewItemReadModel[];
  /** Full append-only history ordered by (review item, revision). Empty when nobody has reviewed yet. */
  decisions: SlidePlanDecisionReadModel[];
  renders: SlidePlanArtifactMeta[];
  approvedPointer: ApprovedSlidePlanPointerView;
}

export interface StaleSlidePlanEntry {
  planId: string;
  version: number;
  scriptVersionId: string;
  persistedStale: boolean;
  /** True only for an unflagged plan with an irreversible reason (superseded or STALE script); transient reasons never flag. */
  needsFlagging: boolean;
  reasons: SlidePlanStaleReason[];
}

export interface StaleSlidePlanReport {
  approvedScriptVersionId: string | null;
  plans: StaleSlidePlanEntry[];
}

// ---- ownership ---------------------------------------------------------------------------------------------

export async function getOwnedLesson(db: PrismaClient, ctx: SlidePlanLessonContext) {
  const course = await db.course.findFirst({
    where: { id: ctx.courseId, workspaceId: ctx.workspaceId },
  });
  if (!course) throw new HttpError(404, "Course not found");
  const lesson = await db.lesson.findUnique({ where: { id: ctx.lessonId } });
  if (!lesson || lesson.courseId !== ctx.courseId) throw new HttpError(404, "Lesson not found");
  return lesson;
}

const planNotFound = () => new HttpError(404, "Slide plan version not found");

async function loadScriptState(
  db: PrismaClient,
  approvedScriptVersionId: string | null,
  plans: readonly Pick<SlidePlanVersion, "scriptVersionId">[],
): Promise<ApprovedScriptState> {
  const ids = [
    ...new Set([
      ...plans.map((p) => p.scriptVersionId),
      ...(approvedScriptVersionId ? [approvedScriptVersionId] : []),
    ]),
  ];
  const rows = ids.length
    ? await db.scriptVersion.findMany({
        where: { id: { in: ids } },
        select: { id: true, status: true },
      })
    : [];
  return {
    approvedScriptVersionId,
    scriptStatusById: new Map(rows.map((r) => [r.id, r.status as string])),
  };
}

/** Every scalar column except the large JSON bodies (plan, diagnostics, review-item snapshot). */
const LIST_SELECT = {
  id: true,
  lessonId: true,
  courseId: true,
  scriptVersionId: true,
  version: true,
  generationJobId: true,
  sourceType: true,
  planFingerprint: true,
  scriptFingerprint: true,
  planSchemaVersion: true,
  promptVersion: true,
  validationState: true,
  approvalStatus: true,
  approvedAt: true,
  isStale: true,
  staleAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

// ---- mapping -----------------------------------------------------------------------------------------------

type PlanRow = Omit<
  SlidePlanVersion,
  "planJson" | "validationDiagnosticsJson" | "reviewItemsJson"
> &
  Partial<Pick<SlidePlanVersion, "reviewItemsJson">>;

function toSummary(row: PlanRow, script: ApprovedScriptState): SlidePlanVersionSummary {
  return {
    id: row.id,
    scriptVersionId: row.scriptVersionId,
    planVersion: row.planSchemaVersion as SlidePlanVersionMeta["planVersion"],
    planFingerprint: row.planFingerprint,
    validationState: row.validationState,
    reviewStatus: row.approvalStatus as SlidePlanReviewStatus,
    createdAt: row.createdAt.toISOString(),
    generationJobId: row.generationJobId ?? null,
    version: row.version,
    sourceType: row.sourceType,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    staleness: computeSlidePlanStaleness(row, script),
  };
}

const toDecision = (d: SlidePlanReviewDecision): SlidePlanDecisionReadModel => ({
  id: d.id,
  reviewItemId: d.reviewItemId,
  itemFingerprint: d.itemFingerprint,
  revision: d.revision,
  decision: d.decision === "APPROVED" ? "approved" : "rejected",
  reviewerId: d.reviewerId,
  scriptVersionId: d.scriptVersionId,
  decidedAt: d.decidedAt.toISOString(),
});

async function toPointerView(
  db: PrismaClient,
  lessonId: string,
): Promise<ApprovedSlidePlanPointerView> {
  const p = await getApprovedSlidePlanPointer(db, lessonId);
  if (p.state === "NONE") return { state: "NONE", planId: null };
  if (p.state === "CURRENT") return { state: "CURRENT", planId: p.plan.id };
  return { state: "INVALID", planId: p.plan?.id ?? null, reason: p.reason };
}

/** Display resolution of one item from the stored history (latest revision wins). Not an approval decision. */
function resolveItem(
  itemId: string,
  fingerprint: string,
  planScriptVersionId: string,
  decisions: readonly SlidePlanReviewDecision[],
): SlidePlanReviewResolution {
  let latest: SlidePlanReviewDecision | undefined;
  for (const d of decisions)
    if (d.reviewItemId === itemId && (!latest || d.revision > latest.revision)) latest = d;
  if (!latest) return "open";
  if (latest.itemFingerprint !== fingerprint || latest.scriptVersionId !== planScriptVersionId)
    return "stale";
  return latest.decision === "APPROVED" ? "approved" : "rejected";
}

// ---- public read API ---------------------------------------------------------------------------------------

/** All plan versions of one owned lesson, newest first, without plan bodies. Never includes another lesson's plans. */
export async function listSlidePlanVersions(
  ctx: SlidePlanLessonContext,
  db: PrismaClient = prisma,
): Promise<SlidePlanVersionList> {
  const lesson = await getOwnedLesson(db, ctx);
  const rows = await db.slidePlanVersion.findMany({
    where: { lessonId: ctx.lessonId, courseId: ctx.courseId },
    orderBy: { version: "desc" },
    select: LIST_SELECT,
  });
  const script = await loadScriptState(db, lesson.approvedScriptVersionId, rows);
  return {
    versions: rows.map((r) => toSummary(r, script)),
    approvedPointer: await toPointerView(db, ctx.lessonId),
  };
}

/** One plan with its review items (and their resolution), full decision history and render records. */
export async function getSlidePlanVersion(
  ctx: SlidePlanLessonContext,
  slidePlanVersionId: string,
  db: PrismaClient = prisma,
): Promise<SlidePlanVersionDetail> {
  const lesson = await getOwnedLesson(db, ctx);
  const full = await getSlidePlanVersionWithHistory(db, slidePlanVersionId);
  // Same 404 whether the id does not exist or belongs to another lesson/course.
  if (!full || full.lessonId !== ctx.lessonId || full.courseId !== ctx.courseId)
    throw planNotFound();

  const parsed = planReviewItemSchema.array().safeParse(full.reviewItemsJson);
  if (!parsed.success) throw new HttpError(500, "Stored review items are invalid");

  // Stored plan content is returned VERBATIM when it satisfies its contract. A parse is only a check: nothing is
  // normalised, stripped or re-ordered, so what the reviewer sees is exactly what was fingerprinted and validated.
  const contentIssues: ("slides" | "diagnostics")[] = [];
  const slidesCheck = z.array(slideSchema).safeParse(full.planJson);
  if (!slidesCheck.success) contentIssues.push("slides");
  const diagnosticsCheck = diagnosticsSchema.safeParse(full.validationDiagnosticsJson);
  if (!diagnosticsCheck.success) contentIssues.push("diagnostics");

  const script = await loadScriptState(db, lesson.approvedScriptVersionId, [full]);
  return {
    plan: toSummary(full, script),
    slides: slidesCheck.success ? (full.planJson as unknown as Slide[]) : [],
    diagnostics: diagnosticsCheck.success
      ? (full.validationDiagnosticsJson as unknown as SlidePlanDiagnostics)
      : { items: [], warnings: [] },
    contentIssues,
    reviewItems: parsed.data.map((item) => ({
      ...item,
      resolution: resolveItem(item.id, item.fingerprint, full.scriptVersionId, full.decisions),
    })),
    decisions: full.decisions.map(toDecision),
    renders: full.renders.map((r) => ({
      planVersionId: r.slidePlanVersionId,
      artifactId: r.artifactId,
      mode: r.mode === "STRICT" ? "strict" : "evaluation",
      rendererVersion: r.rendererVersion,
      // STRICT rows exist only for an approved plan (database trigger); EVALUATION never establishes approval.
      approvalEstablished: r.mode === "STRICT",
      createdAt: r.createdAt.toISOString(),
    })),
    approvedPointer: await toPointerView(db, ctx.lessonId),
  };
}

/** Plans of the lesson that are stale relative to its CURRENTLY approved script. Reports only; flags nothing. */
export async function detectStaleSlidePlans(
  ctx: SlidePlanLessonContext,
  db: PrismaClient = prisma,
): Promise<StaleSlidePlanReport> {
  const lesson = await getOwnedLesson(db, ctx);
  const rows = await db.slidePlanVersion.findMany({
    where: { lessonId: ctx.lessonId, courseId: ctx.courseId },
    orderBy: { version: "asc" },
    select: LIST_SELECT,
  });
  const script = await loadScriptState(db, lesson.approvedScriptVersionId, rows);
  const plans: StaleSlidePlanEntry[] = [];
  for (const r of rows) {
    const s = computeSlidePlanStaleness(r, script);
    if (s.isStale)
      plans.push({
        planId: r.id,
        version: r.version,
        scriptVersionId: r.scriptVersionId,
        persistedStale: s.persistedStale,
        needsFlagging: shouldPersistStale(s),
        reasons: s.reasons,
      });
  }
  return { approvedScriptVersionId: lesson.approvedScriptVersionId, plans };
}
