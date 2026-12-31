import { Prisma, type Course, type CourseBriefVersion } from "@prisma/client";
import {
  buildPersistedIntakeDraft,
  collectPreservedSnapshotExtras,
  completedIntakeProjectionsEqual,
  parseCompletedIntakeRevision,
  projectLiveIntake,
  projectSnapshotData,
  serializeCompletedIntakeSnapshot,
  stableStringify,
  canonicalizeCompletedIntakeProjection,
  COURSE_LANGUAGE_IMMUTABLE_CODE,
  type CompletedIntakeOutcome,
  type CompletedIntakeProjection,
  type CompletedIntakeResponse,
  type CompletedIntakeRequest,
  type CompletedIntakeState,
  type CourseDetail,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { toCourseDetail } from "./courses.service";
import { computeCompletedIntakeRevision, observeIntake, toCourseIntakeMeta, type IntakeObservation } from "./courses.intakeProjection";
import {
  intakeRevisionConflictError,
  lockAndReadOwnedCourse,
  withIntakeTransaction,
  type IntakeTransactionRunner,
} from "./courses.intakeLock";

/**
 * UX-3C.5A.3. Completed-course intake persistence: PUT /api/courses/:id/intake/completed and the coherent GET metadata.
 *
 * TRANSACTION CONTRACT (see courses.intakeLock.ts for the lock protocol and its documented implicit locks)
 *   1. BEGIN  2. transaction-local lock_timeout  3. Course FOR NO KEY UPDATE (404 when not owned/missing)
 *   4. re-read Course AFTER the lock  5. lifecycle: archived -> 409, intake not completed -> 409
 *   6. read the latest snapshot  7. project LIVE data (unreadable -> 409 INTAKE_LIVE_DATA_MALFORMED, nothing repaired)
 *   8. classify synchronization  9. compute the current revision  10. revision precondition + reconciliation matrix (below)
 *   11. allocate the next snapshot version  12. serialize the structured snapshot (+ unknown fields carried from the READABLE previous snapshot only)
 *   13. persist changed Course columns / intakeDraft  14. create the immutable snapshot
 *   15. re-project the PERSISTED rows and verify they equal the intended state (a mismatch throws -> full rollback)
 *   16. build the response from those rows  17. COMMIT  18. return the captured response - there is NO post-commit re-read.
 * Any error rolls back everything. No provider, financial, job, credit or worker statement is issued here.
 *
 * MATRIX (after lifecycle and live-readability checks)
 *   unsupported (structurally valid, not v1) revision, either mode ........................ 409 INTAKE_REVISION_CONFLICT (never the stale-equal path)
 *   malformed revision that bypassed the request schema, either mode ....................... 409 INTAKE_REVISION_CONFLICT (never the stale-equal path)
 *   reconcile: stale ........................................................................ 409 INTAKE_REVISION_CONFLICT (equality never bypasses it)
 *   reconcile: current + in_sync ............................................................ 409 INTAKE_NOT_DIVERGED
 *   reconcile: current + diverged | no_snapshot | snapshot_unreadable ....................... "reconciled": NEW immutable snapshot (always)
 *   save: current + in_sync + candidate == live ............................................. "unchanged": nothing is written
 *   save: current + in_sync + candidate != live ............................................. "saved": columns/draft + NEW snapshot
 *   save: current + not in_sync ............................................................. 409 INTAKE_RECONCILIATION_REQUIRED
 *   save: stale v1 + in_sync + candidate == live ............................................ "unchanged" (the requested state is currently persisted;
 *                                                                                              it does NOT prove this request committed it)
 *   save: any other stale v1 ................................................................ 409 INTAKE_REVISION_CONFLICT
 */

/** TEST SEAMS. Absent in production (the controller never passes them). They only let a test pause a transaction at a deterministic point. */
export interface CompletedIntakeTestHooks {
  /** Inside the transaction, before the Course lock is requested. */
  beforeLock?: () => Promise<void>;
  /** Inside the transaction, immediately after the Course lock is granted. */
  afterLock?: () => Promise<void>;
  /** After the transaction has COMMITTED, before the captured result is returned. */
  afterCommit?: () => Promise<void>;
  /** GET only: inside the read-only transaction, after the Course row was read and before the snapshot is read. */
  afterCourseRead?: () => Promise<void>;
}

export interface SaveCompletedIntakeArgs {
  workspaceId: string;
  courseId: string;
  request: CompletedIntakeRequest;
  db?: IntakeTransactionRunner;
  hooks?: CompletedIntakeTestHooks;
}

const coded = (status: number, code: string, message: string) => new CodedHttpError(status, code, message);

type SaveInTx = { response: CompletedIntakeResponse };

export async function saveCompletedIntake(args: SaveCompletedIntakeArgs): Promise<CompletedIntakeResponse> {
  const { workspaceId, courseId, request } = args;
  const db = args.db ?? prisma;
  const hooks = args.hooks ?? {};
  const token = parseCompletedIntakeRevision(request.baseRevision);
  const candidate = request.state;

  const captured: SaveInTx = await withIntakeTransaction(db, async (tx) => {
    await hooks.beforeLock?.();
    const course = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    await hooks.afterLock?.();

    if (course.archivedAt !== null || course.status === "ARCHIVED") {
      throw coded(409, "COURSE_ARCHIVED", "This course is archived. Restore it before editing its intake.");
    }
    if (course.intakeCompletedAt === null) {
      throw coded(409, "INTAKE_NOT_COMPLETED", "This course has not completed its intake yet. Use the creation wizard.");
    }

    // R5.FIX (approved English-only decision): the course language of a completed Setup is immutable. Evaluated under the Course lock, before any
    // revision or snapshot logic, so nothing is written. A legacy value stored in another language stays exactly as stored (an UNCHANGED echo passes).
    if (candidate.basics.language !== course.language) {
      throw coded(400, COURSE_LANGUAGE_IMMUTABLE_CODE, "The course language cannot be changed. English is the only supported course language right now.");
    }

    const latest = await tx.courseBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
    const observed = observeIntake(course, latest);
    if (!observed.live.ok || observed.revision === null) {
      throw coded(409, "INTAKE_LIVE_DATA_MALFORMED", "The stored intake data for this course cannot be read. It was not changed.");
    }
    const live = observed.live.value;

    // Only a recognized v1 token may proceed. "unsupported" is a structurally valid token of another version; "malformed" is normally rejected (400)
    // by the request schema, but the service must not depend on that: neither can ever reach the stale-equal path below, in either mode.
    if (token.kind !== "v1") throw intakeRevisionConflictError();
    const revisionIsCurrent = request.baseRevision === observed.revision; // token.kind is "v1" here
    const candidateEqualsLive = completedIntakeProjectionsEqual(candidate, live);

    if (request.mode === "reconcile") {
      if (!revisionIsCurrent) throw intakeRevisionConflictError();
      if (observed.sync === "in_sync") {
        throw coded(409, "INTAKE_NOT_DIVERGED", "The intake already matches its latest snapshot. There is nothing to reconcile.");
      }
      return { response: await persist(tx, course, latest, observed, candidate, "reconciled") };
    }

    if (revisionIsCurrent) {
      if (observed.sync !== "in_sync") {
        throw coded(409, "INTAKE_RECONCILIATION_REQUIRED", "The intake differs from its latest snapshot. Reconcile it explicitly before saving.");
      }
      if (candidateEqualsLive) return { response: unchanged(course, observed) };
      return { response: await persist(tx, course, latest, observed, candidate, "saved") };
    }

    // Stale, recognized v1 token (mode is "save": reconcile returned above). Equality-based recovery exception, taken ONLY when ALL hold:
    // live data readable (checked above), latest snapshot readable and sync === "in_sync", and the normalized candidate equals the current live state.
    // "unchanged" establishes that the requested state is CURRENTLY persisted. It does NOT establish that an earlier request produced it.
    if (observed.sync === "in_sync" && candidateEqualsLive) return { response: unchanged(course, observed) };
    throw intakeRevisionConflictError();
  });

  await hooks.afterCommit?.();
  return captured.response;
}

function unchanged(course: Course, observed: IntakeObservation): CompletedIntakeResponse {
  const meta = toCourseIntakeMeta(observed);
  if (meta.syncState !== "in_sync") throw new Error("unchanged outcome requires an in_sync observation");
  return { outcome: "unchanged", course: toCourseDetail(course), intake: meta };
}

type TxClient = Prisma.TransactionClient;
type LatestSnapshot = CourseBriefVersion | null;

async function persist(
  tx: TxClient,
  course: Course,
  latest: LatestSnapshot,
  observed: IntakeObservation,
  state: CompletedIntakeState,
  outcome: Exclude<CompletedIntakeOutcome, "unchanged">,
): Promise<CompletedIntakeResponse> {
  const nextVersion = (latest?.version ?? 0) + 1;

  const draft = buildPersistedIntakeDraft(course.intakeDraft, state);
  const draftChanged = stableStringify(draft) !== stableStringify(course.intakeDraft ?? {});
  const columns = changedColumns(course, state);
  // D2 provenance: unknown fields come ONLY from a READABLE previous structured snapshot. Draft-only unknown keys stay in the draft and are never
  // promoted; a missing or unreadable previous snapshot contributes nothing.
  const previousSnapshotData = latest !== null && observed.snapshot !== null && observed.snapshot.ok ? latest.dataJson : null;
  const snapshotData = serializeCompletedIntakeSnapshot(state, collectPreservedSnapshotExtras(previousSnapshotData));

  // Version allocation is inside the lock. The snapshot never touches Course.intakeCompletedAt / status / approved pointers.
  const snapshot = await tx.courseBriefVersion.create({
    data: { courseId: course.id, version: nextVersion, dataJson: snapshotData as Prisma.InputJsonValue },
  });

  let persistedCourse: Course = course;
  if (draftChanged || Object.keys(columns).length > 0) {
    persistedCourse = await tx.course.update({
      where: { id: course.id },
      data: { ...columns, ...(draftChanged ? { intakeDraft: draft as Prisma.InputJsonValue } : {}) },
    });
  }

  // Verify from the PERSISTED rows: the live data and the new snapshot must both project back to the intended state.
  const intended = canonicalizeCompletedIntakeProjection(state);
  const persistedLive = projectLiveIntake(persistedCourse);
  const persistedSnapshot = projectSnapshotData(snapshot.dataJson);
  if (!persistedLive.ok || canonicalizeCompletedIntakeProjection(persistedLive.value) !== intended) {
    throw new Error("completed intake verification failed: persisted course data does not match the intended state");
  }
  if (!persistedSnapshot.ok || canonicalizeCompletedIntakeProjection(persistedSnapshot.value) !== intended) {
    throw new Error("completed intake verification failed: the new snapshot does not project back to the intended state");
  }

  const revision = computeCompletedIntakeRevision(snapshot.id, persistedLive.value as CompletedIntakeProjection);
  return {
    outcome,
    course: toCourseDetail(persistedCourse),
    intake: {
      syncState: "in_sync",
      revision,
      snapshot: { version: snapshot.version, createdAt: snapshot.submittedAt.toISOString() },
    },
  };
}

/** Only the Course columns whose stored value differs from the state. Never touches intakeCompletedAt, status, archivedAt or any approved pointer. */
function changedColumns(course: Course, s: CompletedIntakeState): Prisma.CourseUncheckedUpdateInput {
  const data: Prisma.CourseUncheckedUpdateInput = {};
  if (course.title !== s.basics.title) data.title = s.basics.title;
  // R5.FIX: language is deliberately never written here; saveCompletedIntake refuses any change before reaching this point.
  if (course.estimatedLengthHours !== s.basics.estimatedLengthHours) data.estimatedLengthHours = s.basics.estimatedLengthHours;
  if (course.destinationPlatform !== s.basics.destinationPlatform) data.destinationPlatform = s.basics.destinationPlatform;
  if ((course.format ?? null) !== s.basics.format) data.format = s.basics.format;
  if ((course.description ?? null) !== s.basics.description) data.description = s.basics.description;
  if ((course.targetAudience ?? null) !== s.audienceAndGoals.targetAudience) data.targetAudience = s.audienceAndGoals.targetAudience;
  return data;
}

// ---------------------------------------------------------------------------------------------------------------------
// Coherent GET: the CourseDetail and its intake metadata describe the SAME observed state
// ---------------------------------------------------------------------------------------------------------------------

/**
 * One read-only REPEATABLE READ transaction: the Course row and the latest snapshot are read from a single PostgreSQL snapshot, so a save that
 * commits between the two reads can never produce a Course from one committed state with snapshot metadata from another. No row lock is taken.
 * Incomplete courses carry `intake: null`.
 */
export async function getCourseDetailWithIntake(
  workspaceId: string,
  courseId: string,
  opts: { db?: IntakeTransactionRunner; hooks?: CompletedIntakeTestHooks } = {},
): Promise<CourseDetail> {
  const db = opts.db ?? prisma;
  const hooks = opts.hooks ?? {};
  const { course, intake } = await db.$transaction(
    async (tx) => {
      const row = await tx.course.findFirst({ where: { id: courseId, workspaceId } });
      if (!row) throw new HttpError(404, "Course not found");
      await hooks.afterCourseRead?.();
      if (row.intakeCompletedAt === null) return { course: row, intake: null };
      const latest = await tx.courseBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
      return { course: row, intake: toCourseIntakeMeta(observeIntake(row, latest)) };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 10000 },
  );
  return { ...toCourseDetail(course), intake };
}
