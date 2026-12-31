import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { storageAdapter, type StorageAdapter } from "../../lib/storage";
import { HttpError } from "../../middleware/errorHandler";
import { cleanUpAfterUnfencedPublicationError, cleanUpUnreferencedAfterCommit, type PublicationPhase } from "../generation/storageCleanup";
import {
  evaluateAssembledPlanApproval,
  fingerprintDecisionSet,
  fingerprintPlan,
  fingerprintScript,
  renderEditablePptx,
  SLIDE_PLAN_RENDERER_VERSION,
} from "../../lib/slides/slidePlanFacade";
import { loadDecisionsForEvaluator } from "./slidePlanPersistence";
import { isSourceApprovable, MOCK_PLAN_PRODUCTION_MESSAGE } from "./slidePlanSourcePolicy";
import { computeSlidePlanStaleness } from "./slidePlanStalePolicy";
import type { SlidePlanLessonContext } from "./slidePlans.service";
import { buildApprovedScriptInput, SlidePlanCreationError } from "./slidePlans.write.service";

/**
 * Task A4-R1. Production PPTX rendering for ONE approved, current Slide Plan v2. Backend only: no download, no preview,
 * no video, no billing, no provider call (rendering is a deterministic local transformation, like v1 PPTX rendering).
 *
 * This is the ONLY production code that renders a plan. It reaches the renderer solely through the facade's
 * `renderEditablePptx` in STRICT mode (the isolation guard names this file explicitly).
 *
 * AUTHORITY. Nothing client-supplied is trusted: the request body is `.strict()` and empty, so a client cannot supply
 * plan JSON, a status, a fingerprint, a path or an identity. The plan, its script and its review decisions are loaded
 * from the database; the user and workspace come from the authenticated session.
 *
 * A plan is rendered only when ALL of these hold (each is re-checked inside the commit transaction, under locks):
 *   - the plan belongs to the lesson/course/workspace of the caller (missing and foreign ids give identical 404s);
 *   - its source is allowed in this environment (a MOCK development fixture is never rendered in production);
 *   - its status is APPROVED, it is not stale (any reason, including a superseded or not-approved script), and it is the
 *     lesson's CURRENTLY approved plan (the pointer), i.e. not superseded by a later approval;
 *   - the stored plan and the stored script still match the fingerprints persisted at creation;
 *   - the production evaluator, re-validating the stored plan against the stored script, finds it APPROVABLE from the
 *     stored review decisions (so FAIL, INCONCLUSIVE, open, rejected, stale and invalid decisions all block);
 *   - the renderer, recomputing validation itself in STRICT mode, produces a file with no blocking diagnostic.
 * A plan that cannot be rendered faithfully yields a structured failure (RENDER_BLOCKED) listing the blocking
 * diagnostics; content is never silently truncated or dropped.
 *
 * IDEMPOTENCY. A render is identified by (plan, STRICT, plan fingerprint, approving-decision-set fingerprint, renderer
 * version). A repeat request reuses the newest such render whose stored file still exists and still matches the
 * Artifact's recorded size and sha-256 (`reused: true`, nothing written). A missing or corrupt file is NOT reused: a
 * fresh render is appended (SlidePlanRender is append-only, so the old row stays as history) and the response says so.
 *
 * CONCURRENCY. No in-memory lock. The PPTX is rendered and stored WITHOUT holding a database transaction. A short
 * transaction then takes the same locks, in the same order, as plan approval: SHARE on the lesson's approved script,
 * SHARE on the lesson (blocks a concurrent script approval), UPDATE on the plan row (serialises concurrent renders,
 * decisions and approvals). Under those locks it re-reads and re-verifies everything above, looks for an equivalent
 * render committed by a concurrent request (and returns that one, discarding its own file), and only then inserts the
 * Artifact and the SlidePlanRender row. The database triggers on SlidePlanRender (plan fingerprint, approved and
 * non-stale for STRICT, workspace ownership) are the final backstop. A script approved while rendering was in progress
 * is therefore seen under the lock and the render is refused: it never becomes a current render.
 *
 * FILES. The PPTX goes through the StorageAdapter under an opaque random key (keys never carry user content; workspace
 * isolation is enforced by the Artifact row's workspaceId, which the trigger checks). If the commit fails, loses a race
 * or finds the plan stale, the just-written file is deleted (best effort, logged on failure). A file that is
 * referenced by a committed Artifact is never deleted or overwritten here.
 */

export type SlidePlanRenderErrorCode =
  | "INVALID_INPUT"
  | "NOT_APPROVED"
  | "NOT_CURRENT"
  | "STALE_PLAN"
  | "NOT_APPROVABLE"
  | "PLAN_INTEGRITY"
  | "SCRIPT_INVALID"
  | "PLAN_CHANGED"
  | "RENDER_BLOCKED"
  | "RENDER_FAILED"
  | "STORAGE_FAILED";

const STATUS: Record<SlidePlanRenderErrorCode, number> = {
  INVALID_INPUT: 400,
  NOT_APPROVED: 409,
  NOT_CURRENT: 409,
  STALE_PLAN: 409,
  NOT_APPROVABLE: 409,
  PLAN_INTEGRITY: 409,
  SCRIPT_INVALID: 409,
  PLAN_CHANGED: 409,
  RENDER_BLOCKED: 422,
  RENDER_FAILED: 500,
  STORAGE_FAILED: 500,
};

export interface RenderBlockingDiagnostic {
  code: string;
  slideId: string | null;
  elementId: string | null;
  message: string;
}

export class SlidePlanRenderError extends HttpError {
  constructor(
    public code: SlidePlanRenderErrorCode,
    message: string,
    /** For RENDER_BLOCKED: the renderer's blocking diagnostics (bounded), for the caller to show. */
    public diagnostics?: RenderBlockingDiagnostic[],
  ) {
    super(STATUS[code], message);
    this.name = "SlidePlanRenderError";
  }
}

/** The whole client-controlled part of a render request: nothing. */
export const slidePlanRenderRequestSchema = z.object({}).strict();

export interface SlidePlanRenderContext extends SlidePlanLessonContext {
  /** The authenticated session user. Never taken from a request body. */
  userId: string;
}

export interface SlidePlanRenderDeps {
  db?: PrismaClient;
  storage?: StorageAdapter;
}

export interface RenderedSlidePlanView {
  id: string;
  planId: string;
  mode: "STRICT";
  rendererVersion: string;
  planFingerprint: string;
  decisionSetFingerprint: string;
  slideCount: number;
  createdAt: string;
  artifact: {
    id: string;
    type: string;
    mimeType: string;
    size: number;
    checksum: string;
  };
}

/**
 * A4-R2. How a stored render relates to the plan's CURRENT state. Only CURRENT is ever presented as the current render.
 *  - CURRENT: evidence matches the current plan and the stored file verifies (size and sha-256);
 *  - UNAVAILABLE: evidence matches but the stored file is missing or fails verification (render again);
 *  - SUPERSEDED: an older render (different evidence or renderer), or the plan is no longer the lesson's approved plan;
 *  - STALE: the plan can no longer be rendered because it is stale (flagged, or its script changed).
 */
export type SlidePlanRenderCurrency = "CURRENT" | "UNAVAILABLE" | "SUPERSEDED" | "STALE";

export type SlidePlanRenderState = "CURRENT" | "UNAVAILABLE" | "READY_TO_RENDER" | "NOT_RENDERABLE";

export interface SlidePlanRenderListItem extends RenderedSlidePlanView {
  currency: SlidePlanRenderCurrency;
}

export interface SlidePlanRenderStatus {
  planId: string;
  state: SlidePlanRenderState;
  /** Set only when state is NOT_RENDERABLE: the first precondition that fails (same wording as a render attempt). */
  blocked: { code: SlidePlanRenderErrorCode; message: string } | null;
  current: RenderedSlidePlanView | null;
  /** STRICT renders of this plan, newest first (bounded). Metadata only: no storage keys. */
  renders: SlidePlanRenderListItem[];
}

export interface RenderedSlidePlan {
  render: RenderedSlidePlanView;
  /** True when an existing, verified render was returned and nothing was rendered or written. */
  reused: boolean;
}

export const SLIDE_PLAN_PPTX_ARTIFACT_TYPE = "slide_plan_pptx";
export const PPTX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const MAX_ATTEMPTS = 3;
const MAX_DIAGNOSTICS = 10;
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

type Db = PrismaClient | Prisma.TransactionClient;
type ArtifactRow = NonNullable<Awaited<ReturnType<Db["artifact"]["findUnique"]>>>;

/** Internal: the approved script moved while this attempt waited for its locks; re-resolve in a new transaction. */
class ScriptMovedError extends Error {}

// ---- ownership and verification --------------------------------------------------------------------------------

/** Identical 404s for missing and foreign courses, lessons and plans. Locks nothing. */
export async function assertOwned(db: Db, ctx: SlidePlanRenderContext, planId: string) {
  if (typeof ctx.userId !== "string" || ctx.userId.length === 0)
    throw new HttpError(401, "Authentication required");
  const workspace = await db.workspace.findFirst({
    where: { id: ctx.workspaceId, ownerId: ctx.userId },
    select: { id: true },
  });
  const course = workspace
    ? await db.course.findFirst({ where: { id: ctx.courseId, workspaceId: ctx.workspaceId } })
    : null;
  if (!course) throw new HttpError(404, "Course not found");
  const lesson = await db.lesson.findUnique({ where: { id: ctx.lessonId } });
  if (!lesson || lesson.courseId !== ctx.courseId) throw new HttpError(404, "Lesson not found");
  const owned = await db.slidePlanVersion.findUnique({
    where: { id: planId },
    select: { id: true, lessonId: true, courseId: true },
  });
  if (!owned || owned.lessonId !== ctx.lessonId || owned.courseId !== ctx.courseId)
    throw new HttpError(404, "Slide plan version not found");
  return lesson;
}

/**
 * Reads the plan, its script and its decisions and applies every rendering precondition. Pure reads: the caller decides
 * whether locks are held. Throws a SlidePlanRenderError naming the first precondition that fails.
 */
async function verifyRenderable(db: Db, ctx: SlidePlanRenderContext, planId: string) {
  const lesson = await db.lesson.findUnique({ where: { id: ctx.lessonId } });
  const plan = await db.slidePlanVersion.findUnique({ where: { id: planId } });
  if (!lesson || !plan || plan.lessonId !== ctx.lessonId || plan.courseId !== ctx.courseId)
    throw new HttpError(404, "Slide plan version not found");

  // A MOCK development fixture never becomes a production render (same rule as approval).
  if (!isSourceApprovable(plan.sourceType))
    throw new SlidePlanRenderError("NOT_APPROVABLE", MOCK_PLAN_PRODUCTION_MESSAGE);
  if (plan.approvalStatus !== "APPROVED")
    throw new SlidePlanRenderError(
      "NOT_APPROVED",
      "only an approved slide plan can be rendered; approve this plan first",
    );

  const script = await db.scriptVersion.findUnique({
    where: { id: plan.scriptVersionId },
    select: { id: true, lessonId: true, courseId: true, status: true, contentJson: true },
  });
  const staleness = computeSlidePlanStaleness(plan, {
    approvedScriptVersionId: lesson.approvedScriptVersionId,
    scriptStatusById: new Map(script ? [[script.id, script.status as string]] : []),
  });
  if (staleness.isStale)
    throw new SlidePlanRenderError(
      "STALE_PLAN",
      `the plan is not current and cannot be rendered (${staleness.reasons.join(", ")})`,
    );
  if (lesson.approvedSlidePlanVersionId !== plan.id)
    throw new SlidePlanRenderError(
      "NOT_CURRENT",
      "this plan is not the lesson's currently approved slide plan",
    );
  if (!script || script.lessonId !== ctx.lessonId || script.courseId !== ctx.courseId)
    throw new SlidePlanRenderError(
      "SCRIPT_INVALID",
      "the plan's script is not part of this lesson",
    );

  let scriptInput;
  try {
    scriptInput = buildApprovedScriptInput(script.id, script.contentJson);
  } catch (e) {
    if (e instanceof SlidePlanCreationError)
      throw new SlidePlanRenderError("SCRIPT_INVALID", e.message);
    throw e;
  }
  if (fingerprintPlan(plan.planJson) !== plan.planFingerprint)
    throw new SlidePlanRenderError(
      "PLAN_INTEGRITY",
      "the stored plan no longer matches its fingerprint",
    );
  if (fingerprintScript(scriptInput) !== plan.scriptFingerprint)
    throw new SlidePlanRenderError(
      "PLAN_INTEGRITY",
      "the script content no longer matches the version this plan was built from",
    );
  if (!Array.isArray(plan.planJson) || plan.planJson.length === 0)
    throw new SlidePlanRenderError("PLAN_INTEGRITY", "the stored plan has no slides");

  const decisions = await loadDecisionsForEvaluator(db, plan.id);
  const evaluation = evaluateAssembledPlanApproval({
    slides: plan.planJson,
    script: scriptInput,
    decisions,
  });
  if (!evaluation.approvable)
    throw new SlidePlanRenderError("NOT_APPROVABLE", `${evaluation.status}: ${evaluation.reason}`);

  return {
    lesson,
    plan,
    scriptInput,
    decisions,
    decisionSetFingerprint: fingerprintDecisionSet(decisions),
  };
}

// ---- existing renders and stored files -------------------------------------------------------------------------

function toView(
  row: {
    id: string;
    slidePlanVersionId: string;
    rendererVersion: string;
    planFingerprint: string;
    decisionSetFingerprint: string | null;
    createdAt: Date;
  },
  artifact: ArtifactRow,
  slideCount: number,
): RenderedSlidePlanView {
  return {
    id: row.id,
    planId: row.slidePlanVersionId,
    mode: "STRICT",
    rendererVersion: row.rendererVersion,
    planFingerprint: row.planFingerprint,
    decisionSetFingerprint: row.decisionSetFingerprint as string,
    slideCount,
    createdAt: row.createdAt.toISOString(),
    artifact: {
      id: artifact.id,
      type: artifact.type,
      mimeType: artifact.mimeType as string,
      size: artifact.size as number,
      checksum: artifact.checksum as string,
    },
  };
}

/** True only if the stored file can be read and matches the Artifact's recorded size and sha-256. */
async function storedFileMatches(storage: StorageAdapter, artifact: ArtifactRow): Promise<boolean> {
  if (!artifact.checksum || artifact.size == null) return false;
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of await storage.get(artifact.storageKey)) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      hash.update(buf);
      size += buf.length;
    }
    return size === artifact.size && hash.digest("hex") === artifact.checksum;
  } catch {
    return false;
  }
}

/** Candidate renders for exactly this evidence, newest first. */
function findEquivalentRenders(
  db: Db,
  planId: string,
  planFingerprint: string,
  decisionSetFingerprint: string,
) {
  return db.slidePlanRender.findMany({
    where: {
      slidePlanVersionId: planId,
      mode: "STRICT",
      planFingerprint,
      decisionSetFingerprint,
      rendererVersion: SLIDE_PLAN_RENDERER_VERSION,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: { artifact: true },
    take: 10,
  });
}

export function artifactUsable(a: ArtifactRow | null, workspaceId: string): a is ArtifactRow {
  return (
    !!a &&
    a.workspaceId === workspaceId &&
    a.type === SLIDE_PLAN_PPTX_ARTIFACT_TYPE &&
    a.status === "active" &&
    !!a.checksum &&
    a.size != null &&
    !!a.mimeType
  );
}

// F50. `discard` used to delete the just-written file after ANY error from the commit transaction and after a "reused" result, without checking that nothing references it. A thrown
// transaction error is not proof of rollback (the COMMIT may have succeeded with its acknowledgement lost), so the file is now removed only when (a) the transaction body never
// ran or threw (rolled back) and (b) a verification read finds no Artifact referencing the key. A body that completed and then errored is PRESERVED. Never throws, never logs the key.
const cleanupDeps = (db: Db, storage: StorageAdapter) => ({ db: db as unknown as PrismaClient, storage });

async function discardAfterError(db: Db, storage: StorageAdapter, storageKey: string, phase: PublicationPhase) {
  await cleanUpAfterUnfencedPublicationError(cleanupDeps(db, storage), { context: "slide_plan_render", storageKey }, phase);
}

/** The transaction RETURNED (committed) an equivalent concurrent render, so this request's own file was never referenced: remove it only if a verification read agrees. */
async function discardAfterCommittedReuse(db: Db, storage: StorageAdapter, storageKey: string) {
  await cleanUpUnreferencedAfterCommit(cleanupDeps(db, storage), { context: "slide_plan_render", storageKey });
}

// ---- the service -----------------------------------------------------------------------------------------------

/** Renders one approved, current plan to a persisted PPTX, or returns the verified render it already has. */
export async function renderApprovedSlidePlan(
  ctx: SlidePlanRenderContext,
  slidePlanVersionId: string,
  rawRequest: unknown = {},
  deps: SlidePlanRenderDeps = {},
): Promise<RenderedSlidePlan> {
  const db = deps.db ?? prisma;
  const storage = deps.storage ?? storageAdapter;
  if (typeof ctx.userId !== "string" || ctx.userId.length === 0)
    throw new HttpError(401, "Authentication required");
  const parsed = slidePlanRenderRequestSchema.safeParse(rawRequest ?? {});
  if (!parsed.success)
    throw new SlidePlanRenderError(
      "INVALID_INPUT",
      parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "),
    );

  // 1. Unlocked pre-flight: ownership and every precondition, against the database as it is now.
  await assertOwned(db, ctx, slidePlanVersionId);
  const pre = await verifyRenderable(db, ctx, slidePlanVersionId);
  const slideCount = (pre.plan.planJson as unknown[]).length;

  // 2. Idempotency: reuse a render whose file still verifies; remember the ones that do not.
  const unusable = new Set<string>();
  for (const row of await findEquivalentRenders(
    db,
    pre.plan.id,
    pre.plan.planFingerprint,
    pre.decisionSetFingerprint,
  )) {
    if (
      artifactUsable(row.artifact, ctx.workspaceId) &&
      (await storedFileMatches(storage, row.artifact))
    )
      return { render: toView(row, row.artifact, slideCount), reused: true };
    unusable.add(row.id);
  }

  // 3. Render in memory with NO transaction open. STRICT, trusted decisions, exact stored plan and script.
  let result: Awaited<ReturnType<typeof renderEditablePptx>>;
  try {
    result = await renderEditablePptx({
      slides: pre.plan.planJson,
      script: pre.scriptInput,
      mode: "strict",
      decisions: pre.decisions,
      deckTitle: pre.lesson.title,
    });
  } catch {
    throw new SlidePlanRenderError("RENDER_FAILED", "the presentation could not be rendered");
  }
  if (
    !result.success ||
    !result.buffer ||
    result.status !== "rendered" ||
    !result.approvalEstablished
  ) {
    const blocking = result.diagnostics
      .filter((d) => d.severity === "blocking")
      .slice(0, MAX_DIAGNOSTICS)
      .map((d) => ({
        code: d.code,
        slideId: d.slideId,
        elementId: d.elementId,
        message: d.message,
      }));
    throw new SlidePlanRenderError(
      "RENDER_BLOCKED",
      "the slide plan cannot be rendered faithfully; nothing was saved",
      blocking,
    );
  }
  const planSlideIds = (pre.plan.planJson as { id?: unknown }[]).map((s) => s.id);
  const renderedIds = result.manifest?.slides.map((s) => s.slideId) ?? [];
  if (
    result.slideCount !== slideCount ||
    renderedIds.length !== slideCount ||
    renderedIds.some((id, i) => id !== planSlideIds[i]) ||
    result.buffer.length < 4 ||
    result.buffer.subarray(0, 2).toString("latin1") !== "PK"
  )
    throw new SlidePlanRenderError(
      "RENDER_FAILED",
      "the rendered presentation failed its integrity check",
    );
  const buffer = result.buffer;
  const checksum = createHash("sha256").update(buffer).digest("hex");

  // 4. Store the file (not yet referenced by anything).
  let storageKey: string;
  try {
    storageKey = await storage.put(buffer, "slide-plan.pptx");
  } catch {
    throw new SlidePlanRenderError("STORAGE_FAILED", "the presentation could not be saved");
  }

  // 5. Commit under locks. Anything that goes wrong from here on removes the unreferenced file.
  let committed: Awaited<ReturnType<typeof commitInTransaction>> | undefined;
  // Where the commit transaction stood when it errored (reset on every attempt). The body either never ran, threw (rolled back) or completed (outcome of the COMMIT unknown on error).
  let phase: PublicationPhase = "NOT_ENTERED";
  try {
    for (let attempt = 1; !committed; attempt++) {
      phase = "NOT_ENTERED";
      try {
        committed = await db.$transaction(async (tx) => {
          phase = "IN_BODY";
          try {
            const result = await commitInTransaction(tx, ctx, slidePlanVersionId, {
              expectedPlanFingerprint: pre.plan.planFingerprint,
              expectedDecisionSetFingerprint: pre.decisionSetFingerprint,
              unusable,
              storageKey,
              size: buffer.length,
              checksum,
            });
            phase = "BODY_COMPLETED";
            return result;
          } catch (bodyError) {
            phase = "BODY_THREW";
            throw bodyError;
          }
        }, TX_OPTIONS);
      } catch (e) {
        if (e instanceof ScriptMovedError && attempt < MAX_ATTEMPTS) continue;
        throw e;
      }
    }
  } catch (e) {
    await discardAfterError(db, storage, storageKey, phase);
    if (e instanceof ScriptMovedError)
      throw new SlidePlanRenderError("STALE_PLAN", "the approved script kept changing; retry");
    if (e instanceof Error && /SlidePlanRender:/.test(e.message))
      throw new SlidePlanRenderError(
        "STALE_PLAN",
        "the database refused to record the render: the plan can no longer be rendered",
      );
    throw e;
  }

  if (committed.reused) await discardAfterCommittedReuse(db, storage, storageKey); // a concurrent request committed an equivalent render
  return {
    render: toView(committed.row, committed.artifact, slideCount),
    reused: committed.reused,
  };
}

async function commitInTransaction(
  tx: Prisma.TransactionClient,
  ctx: SlidePlanRenderContext,
  planId: string,
  file: {
    expectedPlanFingerprint: string;
    expectedDecisionSetFingerprint: string;
    unusable: ReadonlySet<string>;
    storageKey: string;
    size: number;
    checksum: string;
  },
) {
  // Ownership first (nothing foreign is ever locked), then locks in approval's order: script, lesson, plan.
  const lessonRow = await assertOwned(tx, ctx, planId);
  const pointerId = lessonRow.approvedScriptVersionId;
  if (pointerId)
    await tx.$queryRaw`SELECT "id" FROM "ScriptVersion" WHERE "id" = ${pointerId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${ctx.lessonId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "SlidePlanVersion" WHERE "id" = ${planId} FOR UPDATE`;

  const lockedLesson = await tx.lesson.findUnique({
    where: { id: ctx.lessonId },
    select: { approvedScriptVersionId: true },
  });
  if (!lockedLesson || lockedLesson.approvedScriptVersionId !== pointerId)
    throw new ScriptMovedError();

  // Everything is re-verified under the locks: this is what refuses a script approved (or a decision recorded, or a plan
  // superseded) while the file was being rendered.
  const now = await verifyRenderable(tx, ctx, planId);
  if (
    now.plan.planFingerprint !== file.expectedPlanFingerprint ||
    now.decisionSetFingerprint !== file.expectedDecisionSetFingerprint
  )
    throw new SlidePlanRenderError(
      "PLAN_CHANGED",
      "the plan or its review decisions changed while rendering; nothing was saved",
    );

  // A concurrent request may already have committed an equivalent, usable render: return it, append nothing.
  for (const row of await findEquivalentRenders(
    tx,
    planId,
    file.expectedPlanFingerprint,
    file.expectedDecisionSetFingerprint,
  )) {
    if (!file.unusable.has(row.id) && artifactUsable(row.artifact, ctx.workspaceId))
      return { reused: true as const, row, artifact: row.artifact };
  }

  const artifact = await tx.artifact.create({
    data: {
      workspaceId: ctx.workspaceId,
      type: SLIDE_PLAN_PPTX_ARTIFACT_TYPE,
      storageKey: file.storageKey,
      size: file.size,
      mimeType: PPTX_MIME_TYPE,
      checksum: file.checksum,
      status: "active",
    },
  });
  const row = await tx.slidePlanRender.create({
    data: {
      slidePlanVersionId: planId,
      mode: "STRICT",
      artifactId: artifact.id,
      planFingerprint: file.expectedPlanFingerprint,
      decisionSetFingerprint: file.expectedDecisionSetFingerprint,
      rendererVersion: SLIDE_PLAN_RENDERER_VERSION,
      userId: ctx.userId,
    },
  });
  return { reused: false as const, row, artifact };
}

// ---- A4-R2: discovery ------------------------------------------------------------------------------------------

const MAX_LISTED_RENDERS = 20;
const MAX_VERIFIED_CANDIDATES = 3;

/**
 * A4-R2. Read-only: reports whether the plan can be rendered, which stored render (if any) is the CURRENT one, and the
 * history. Pure reads and file verification, no locks, no writes. "Current" is decided exactly like render idempotency
 * (plan, STRICT, plan fingerprint, approving-decision-set fingerprint, renderer version) AND requires the plan itself to
 * pass every rendering precondition now, so a render of a stale or superseded plan is never reported as current.
 * Missing and foreign courses, lessons and plans give the same 404s as every other Slide Plan route.
 */
export async function getSlidePlanRenderStatus(
  ctx: SlidePlanRenderContext,
  planId: string,
  deps: SlidePlanRenderDeps = {},
): Promise<SlidePlanRenderStatus> {
  const db = deps.db ?? prisma;
  const storage = deps.storage ?? storageAdapter;
  await assertOwned(db, ctx, planId);

  let blocked: SlidePlanRenderStatus["blocked"] = null;
  let decisionSetFingerprint: string | null = null;
  let planFingerprint: string | null = null;
  try {
    const pre = await verifyRenderable(db, ctx, planId);
    decisionSetFingerprint = pre.decisionSetFingerprint;
    planFingerprint = pre.plan.planFingerprint;
  } catch (e) {
    if (!(e instanceof SlidePlanRenderError)) throw e;
    blocked = { code: e.code, message: e.message };
  }

  const plan = await db.slidePlanVersion.findUnique({
    where: { id: planId },
    select: { planJson: true },
  });
  const slideCount = Array.isArray(plan?.planJson) ? plan.planJson.length : 0;

  const rows = await db.slidePlanRender.findMany({
    where: { slidePlanVersionId: planId, mode: "STRICT" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: { artifact: true },
    take: MAX_LISTED_RENDERS,
  });
  const listed = rows.filter(
    (r) => r.decisionSetFingerprint !== null && artifactUsable(r.artifact, ctx.workspaceId),
  );

  const matchesEvidence = (r: (typeof listed)[number]) =>
    !blocked &&
    r.rendererVersion === SLIDE_PLAN_RENDERER_VERSION &&
    r.planFingerprint === planFingerprint &&
    r.decisionSetFingerprint === decisionSetFingerprint;
  const candidates = listed.filter(matchesEvidence);
  // Rows whose Artifact is unusable (wrong type/status/workspace, no checksum) still count as evidence-matching renders
  // that are unavailable, so the user is told to render again instead of seeing "not rendered".
  const unusableMatching = rows.filter(
    (r) =>
      r.decisionSetFingerprint !== null &&
      !artifactUsable(r.artifact, ctx.workspaceId) &&
      !blocked &&
      r.rendererVersion === SLIDE_PLAN_RENDERER_VERSION &&
      r.planFingerprint === planFingerprint &&
      r.decisionSetFingerprint === decisionSetFingerprint,
  );

  let currentId: string | null = null;
  for (const c of candidates.slice(0, MAX_VERIFIED_CANDIDATES)) {
    if (await storedFileMatches(storage, c.artifact as ArtifactRow)) {
      currentId = c.id;
      break;
    }
  }

  const currencyOf = (r: (typeof listed)[number]): SlidePlanRenderCurrency => {
    if (r.id === currentId) return "CURRENT";
    if (blocked) return blocked.code === "STALE_PLAN" ? "STALE" : "SUPERSEDED";
    if (matchesEvidence(r) && currentId === null) return "UNAVAILABLE";
    return "SUPERSEDED";
  };
  const items: SlidePlanRenderListItem[] = listed.map((r) => ({
    ...toView(r, r.artifact as ArtifactRow, slideCount),
    currency: currencyOf(r),
  }));
  const current = items.find((i) => i.id === currentId) ?? null;

  const state: SlidePlanRenderState = blocked
    ? "NOT_RENDERABLE"
    : current
      ? "CURRENT"
      : candidates.length + unusableMatching.length > 0
        ? "UNAVAILABLE"
        : "READY_TO_RENDER";
  return {
    planId,
    state,
    blocked,
    current: current ? stripCurrency(current) : null,
    renders: items,
  };
}

function stripCurrency(item: SlidePlanRenderListItem): RenderedSlidePlanView {
  const { currency: _currency, ...view } = item;
  void _currency;
  return view;
}
