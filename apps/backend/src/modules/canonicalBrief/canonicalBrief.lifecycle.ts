import type { Prisma } from "@prisma/client";
import { projectSnapshotData } from "@ai-course-builder/shared";
import { CodedHttpError } from "../../middleware/errorHandler";
import { observeIntake, type IntakeCourseColumns } from "../courses/courses.intakeProjection";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4A.2b - shared canonical-brief lifecycle logic. EVERY function here must be called from inside a transaction that already holds the Course row lock
 * (courses.canonicalLock.ts: Course -> ...). None of them opens a transaction, takes a lock, calls a provider or touches billing.
 *
 * Reused today by confirmCanonicalBrief and adoptClaims (the adoption-side of strict N1). Prepared - NOT yet wired - for the P2.2 durable publication path
 * (handleBriefAnalysisSuccess / checkpoint publication), which must call staleSupersededCanonicalDrafts under the Course lock once B2 makes that safe.
 */

/** Strict N1: publishing/confirming canonical brief version `newVersion` makes every OTHER canonical version of the course that is still IN_REVIEW and older than it STALE. Historical rows stay readable and are never deleted. */
export async function staleSupersededCanonicalDrafts(
  tx: Tx,
  courseId: string,
  newVersion: { id: string; version: number },
): Promise<number> {
  const stale = await tx.canonicalBriefVersion.updateMany({
    where: { courseId, id: { not: newVersion.id }, version: { lt: newVersion.version }, status: "IN_REVIEW" },
    data: { status: "STALE" },
  });
  return stale.count;
}

/** The next canonical version number: max(version) across ALL statuses (STALE and IN_REVIEW included) + 1. Must be called under the Course lock so two allocations cannot read the same maximum. */
export async function allocateNextCanonicalVersionNumber(tx: Tx, courseId: string): Promise<number> {
  const latest = await tx.canonicalBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
  return (latest?.version ?? 0) + 1;
}

/** Active brief_analysis work: a QUEUED/RUNNING brief_analysis GenerationJob, or a PENDING_PUBLICATION result checkpoint of a brief_analysis job of this course. */
export async function readBriefAnalysisActivity(
  tx: Tx,
  courseId: string,
): Promise<{ activeJobs: number; pendingCheckpoints: number }> {
  const jobs = await tx.generationJob.findMany({
    where: { courseId, stage: "brief_analysis", status: { in: ["QUEUED", "RUNNING"] } },
  });
  const pendingCheckpoints = await tx.briefAnalysisResultCheckpoint.count({
    where: { state: "PENDING_PUBLICATION", job: { courseId } },
  });
  return { activeJobs: jobs.length, pendingCheckpoints };
}

/** Rejects (409) while a brief_analysis job is queued/running or a result checkpoint is awaiting publication: a new canonical version created now would race that publication. */
export async function assertNoActiveBriefAnalysis(tx: Tx, courseId: string): Promise<void> {
  const { activeJobs, pendingCheckpoints } = await readBriefAnalysisActivity(tx, courseId);
  if (activeJobs > 0) {
    throw new CodedHttpError(409, "BRIEF_ANALYSIS_ACTIVE", "A brief analysis is still running for this course. Wait for it to finish before changing the canonical brief.");
  }
  if (pendingCheckpoints > 0) {
    throw new CodedHttpError(409, "BRIEF_ANALYSIS_PUBLICATION_PENDING", "A brief analysis result is waiting to be published for this course. Try again once it has been published.");
  }
}

/**
 * Intake currency (F30 + Fix2/F35), fail closed. Required by every mutation that needs VERIFIED current intake (confirm, research adoption, recommendation and clarification mutations).
 * It runs inside the Course-locked transaction and receives the LOCKED course row, so live intake and the snapshot are read after the lock (observeIntake, the A.3 infrastructure).
 * Order and codes (existing codes reused where the meaning is the same; nothing is repaired, backfilled or inferred):
 *   live intake unreadable                           -> 409 INTAKE_LIVE_DATA_MALFORMED   (the A.3 code)
 *   null recorded canonical basis                    -> 409 CANONICAL_BASIS_MISSING
 *   basis row absent / belonging to another course   -> 409 CANONICAL_BASIS_INCOMPATIBLE
 *   basis snapshot unreadable                        -> 409 CANONICAL_BASIS_UNREADABLE
 *   a newer snapshot than the basis exists           -> 409 CANONICAL_BASIS_OUTDATED
 *   latest snapshot unreadable                       -> 409 CANONICAL_BASIS_UNREADABLE
 *   live intake differs from the latest snapshot     -> 409 INTAKE_RECONCILIATION_REQUIRED (the A.3 code: reconcile explicitly)
 * Historical READS and the advisory Freshness endpoint never call this function.
 */
export async function assertCanonicalIntakeBasisCurrent(
  tx: Tx,
  course: IntakeCourseColumns & { id: string },
  canonical: { basisBriefVersionId: string | null },
): Promise<void> {
  const courseId = course.id;
  const latest = await tx.courseBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
  const observed = observeIntake(course, latest);
  if (observed.sync === "live_unreadable") {
    throw new CodedHttpError(409, "INTAKE_LIVE_DATA_MALFORMED", "The stored intake data for this course cannot be read. It was not changed.");
  }
  if (!canonical.basisBriefVersionId) {
    throw new CodedHttpError(409, "CANONICAL_BASIS_MISSING", "This canonical brief does not record which course intake it was analyzed from. Re-run the brief analysis before continuing.");
  }
  const basis = await tx.courseBriefVersion.findUnique({ where: { id: canonical.basisBriefVersionId } });
  if (!basis || basis.courseId !== courseId) {
    throw new CodedHttpError(409, "CANONICAL_BASIS_INCOMPATIBLE", "The course intake this canonical brief was analyzed from cannot be verified. Re-run the brief analysis before continuing.");
  }
  if (!projectSnapshotData(basis.dataJson).ok) {
    throw new CodedHttpError(409, "CANONICAL_BASIS_UNREADABLE", "The course intake this canonical brief was analyzed from cannot be read. Re-run the brief analysis before continuing.");
  }
  if (!latest || latest.id !== basis.id) {
    throw new CodedHttpError(
      409,
      "CANONICAL_BASIS_OUTDATED",
      "The course intake changed after this canonical brief was analyzed. Re-run the brief analysis before continuing.",
    );
  }
  if (observed.sync === "snapshot_unreadable") {
    throw new CodedHttpError(409, "CANONICAL_BASIS_UNREADABLE", "The latest saved course intake cannot be read. Re-run the brief analysis before continuing.");
  }
  if (observed.sync !== "in_sync") {
    // "diverged" (live intake edited after the snapshot) - "no_snapshot" cannot reach here because a basis snapshot exists.
    throw new CodedHttpError(409, "INTAKE_RECONCILIATION_REQUIRED", "The course intake differs from its latest saved snapshot. Reconcile the intake before continuing.");
  }
}
