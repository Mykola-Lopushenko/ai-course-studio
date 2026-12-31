import type { Course, Prisma } from "@prisma/client";
import { CodedHttpError } from "../../middleware/errorHandler";
import { lockAndReadOwnedCourse, withIntakeTransaction, type IntakeTransactionRunner } from "./courses.intakeLock";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4A.2a. Course-first transaction boundary for every writer that creates or changes canonical-dependent state (Strategy / Outline approval and draft creation, and, in a
 * later packet, canonical confirmation and research adoption).
 *
 * It is the EXISTING A.3 protocol (courses.intakeLock.ts), reused unchanged: one interactive READ COMMITTED transaction (maxWait 5 s, timeout 10 s), a transaction-local 3 s lock_timeout,
 * then `SELECT ... FROM "Course" WHERE id AND workspaceId FOR NO KEY UPDATE`. The Course row is therefore the FIRST lock this transaction takes; everything the callback reads or writes
 * (versions, approval pointers, jobs) is read AFTER the lock, so authoritative state can no longer change between the read and the write by another Course-locked writer.
 *
 * LOCK ORDER (the approved target order): Course -> GenerationJob -> Checkpoint -> CanonicalBrief -> derived rows (research, strategy, outline, script, slide) -> Settlement.
 * A caller takes only the subset it needs and NEVER acquires an earlier lock after a later one. A callback must not open a nested transaction and must not make a provider or other
 * external call: the Course lock is held for its whole duration. A lock timeout surfaces as the existing 503 INTAKE_BUSY (mapIntakeDbError).
 *
 * Canonical confirmation / supersession (`confirmCanonicalBrief`), research claim adoption and the brief-analysis publication transaction already take this lock; so does removal of a version from the
 * visible history. NOT covered here: the worker success transaction that already holds the GenerationJob lock must not call this helper (Course would then be acquired after GenerationJob).
 */
export async function withCourseLockedTransaction<T>(
  db: IntakeTransactionRunner,
  workspaceId: string,
  courseId: string,
  fn: (tx: Tx, course: Course) => Promise<T>,
): Promise<T> {
  return withIntakeTransaction(db, async (tx) => fn(tx, await lockAndReadOwnedCourse(tx, workspaceId, courseId)));
}

/** Re-read archive state (taken from the locked row) rejects every canonical-dependent mutation of an archived course; archived history stays readable through the read paths. */
export function assertCourseWritable(course: Pick<Course, "archivedAt" | "status">): void {
  if (course.archivedAt !== null || course.status === "ARCHIVED") {
    throw new CodedHttpError(409, "COURSE_ARCHIVED", "This course is archived. Restore it before changing it.");
  }
}

/**
 * The course's CURRENT canonical brief: the highest-version APPROVED or WAIVED row (the exact definition buildResearchInputSnapshot / buildStrategyInputSnapshot /
 * buildOutlineInputSnapshot already use). Read it inside the locked transaction.
 */
export async function readCurrentCanonicalBrief(tx: Tx, courseId: string) {
  return tx.canonicalBriefVersion.findFirst({
    where: { courseId, status: { in: ["APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });
}
