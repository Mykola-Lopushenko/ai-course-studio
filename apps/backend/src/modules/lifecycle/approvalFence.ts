import type { Course, Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "../../middleware/errorHandler";
import { lockAndReadOwnedCourse, withIntakeTransaction, type IntakeTransactionRunner } from "../courses/courses.intakeLock";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.2-Fix1 (F11). The shared building blocks of the four downstream approval transactions (script, slide deck, audio, video).
 *
 * THE DEFECT THIS CLOSES: each approve function read the version's status BEFORE its transaction and then updated the row by id. A cascade (outline /
 * script / deck / audio staling) that committed STALE in between was silently overwritten with APPROVED, and the Lesson pointer was moved to a stale version.
 *
 * THE PROTOCOL (inside the approval transaction, in this order - which is also the lock order, see below):
 *   1. fencedApprove:   UPDATE ... WHERE id AND lessonId AND courseId AND status <> 'STALE'. The row lock is taken by the UPDATE itself; under READ COMMITTED a
 *                       concurrent cascade that commits first makes this UPDATE re-evaluate its WHERE and match 0 rows -> 409 (existing message), the transaction
 *                       rolls back, no pointer moves and no cascade runs. A cascade that arrives second waits for this transaction and then stales the approved row
 *                       (a correct "approval committed first, then invalidation").
 *   2. readLessonPointer: the PREVIOUS pointer is read INSIDE the transaction, not before it.
 *   3. (dependent invalidation of the previous pointer's dependents)
 *   4. moveLessonPointer: a compare-and-set (UPDATE Lesson SET ptr = new WHERE id AND ptr = previous). If a concurrent approval moved the pointer after step 2 the
 *                       CAS matches 0 rows, the WHOLE transaction rolls back (nothing was committed) and runApprovalTransaction retries it from step 1 with a fresh read.
 *
 * LOCK ORDER of every approval transaction: <own version row> -> dependent rows in the order Deck -> Audio -> Video (only those the function stales) -> Lesson.
 * Lesson is ALWAYS last. That matches slide_plan creation (ScriptVersion SHARE -> Lesson SHARE) and publication (ScriptVersion SHARE -> Lesson), the outline cascades
 * (which never lock Lesson) and the script-edit apply path. It removes the earlier Lesson -> Video edge of the deck and audio approvals against video approval's
 * Video -> Lesson. This is a STATIC argument for the listed paths only; it is NOT a claim of global deadlock freedom and needs the real-PostgreSQL suite.
 *
 * There are no waiver functions for these four stages (only approve), so nothing else needs fencing. No Course lock is taken, no GenerationJob / ledger / balance row
 * is touched, and no worker publication path calls any of this.
 */
export type ApprovalKind = "script" | "deck" | "audio" | "video";
export type LessonPointerField = "approvedScriptVersionId" | "approvedSlideDeckVersionId" | "approvedAudioVersionId" | "approvedVideoVersionId";

const NOT_FOUND: Record<ApprovalKind, string> = {
  script: "Script version not found",
  deck: "Slide deck version not found",
  audio: "Audio version not found",
  video: "Video version not found",
};
const STALE: Record<ApprovalKind, string> = {
  script: "This script version is stale and cannot be approved",
  deck: "This slide deck version is stale and cannot be approved",
  audio: "This audio version is stale and cannot be approved",
  video: "This video version is stale and cannot be approved",
};

export class ApprovalPointerConflict extends Error {
  constructor() {
    super("The lesson's approved pointer changed while this approval was in progress");
    this.name = "ApprovalPointerConflict";
  }
}

export interface ApprovalRef {
  id: string;
  lessonId: string;
  courseId: string;
}

/** Status-fenced approval of exactly one version. Throws 404 (missing / other lesson / other course) or 409 (STALE) and changes nothing in either case. */
export async function fencedApprove(tx: Tx, kind: ApprovalKind, ref: ApprovalRef): Promise<void> {
  const where = { id: ref.id, lessonId: ref.lessonId, courseId: ref.courseId, status: { not: "STALE" as const } };
  const data = { status: "APPROVED" as const, approvedAt: new Date() };
  let count: number;
  let row: { lessonId: string; courseId: string; status: string } | null;
  switch (kind) {
    case "script":
      count = (await tx.scriptVersion.updateMany({ where, data })).count;
      row = count === 1 ? null : await tx.scriptVersion.findUnique({ where: { id: ref.id } });
      break;
    case "deck":
      count = (await tx.slideDeckVersion.updateMany({ where, data })).count;
      row = count === 1 ? null : await tx.slideDeckVersion.findUnique({ where: { id: ref.id } });
      break;
    case "audio":
      count = (await tx.audioVersion.updateMany({ where, data })).count;
      row = count === 1 ? null : await tx.audioVersion.findUnique({ where: { id: ref.id } });
      break;
    case "video":
      count = (await tx.videoVersion.updateMany({ where, data })).count;
      row = count === 1 ? null : await tx.videoVersion.findUnique({ where: { id: ref.id } });
      break;
  }
  if (count === 1) return;
  if (!row || row.lessonId !== ref.lessonId || row.courseId !== ref.courseId) throw new HttpError(404, NOT_FOUND[kind]);
  throw new HttpError(409, row.status === "STALE" ? STALE[kind] : "This version changed while it was being approved. Reload and try again.");
}

/** The lesson's CURRENT pointer value, read inside the approval transaction. */
export async function readLessonPointer(tx: Tx, lessonId: string, field: LessonPointerField): Promise<string | null> {
  const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson) throw new HttpError(404, "Lesson not found");
  return (lesson as unknown as Record<LessonPointerField, string | null>)[field] ?? null;
}

/** Compare-and-set of the lesson pointer. Zero matched rows means a concurrent approval moved it: throw ApprovalPointerConflict (the caller retries the whole transaction). */
export async function moveLessonPointer(tx: Tx, lessonId: string, field: LessonPointerField, expected: string | null, next: string): Promise<void> {
  const result = await tx.lesson.updateMany({
    where: { id: lessonId, [field]: expected } as Prisma.LessonWhereInput,
    data: { [field]: next } as Prisma.LessonUncheckedUpdateManyInput,
  });
  if (result.count === 1) return;
  const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson) throw new HttpError(404, "Lesson not found");
  throw new ApprovalPointerConflict();
}

const MAX_APPROVAL_ATTEMPTS = 3;

/**
 * UX-3C.5A.4B.5.3 (F41, approval side; D13 Alternative A). The Course-first form of runApprovalTransaction, used by the four downstream approvals (script, slide deck, audio, video).
 *
 * Every attempt is ONE interactive transaction (READ COMMITTED, the shared intake options, a transaction-local 3 s lock_timeout) whose FIRST lock is the owned Course row (FOR NO KEY UPDATE, the
 * mode every Course-locked writer and job acceptance already use). The callback therefore runs AFTER the lock: the dependency validators it calls (dependencyValidators.ts), the existing status
 * fence, the pointer read, the dependent invalidation and the pointer compare-and-set all see state that no other Course-locked writer (job acceptance, outline / strategy / canonical writers,
 * script edit / restore, the other approvals) can change before this transaction commits. LOCK ORDER of the callback is unchanged and strictly after the Course lock:
 *   Course -> <own version row> -> dependent rows (Deck -> Audio -> Video) -> Lesson (always last).
 * The Course lock is never taken after any of those, no provider / storage / network call runs inside, and a lock timeout surfaces as the existing 503 INTAKE_BUSY (bounded contention, no retry
 * loop around the lock itself). The pointer compare-and-set retry of runApprovalTransaction is preserved (a conflict now needs a writer that bypasses the Course lock, e.g. a worker publication).
 * No archive check is added: approvals never refused archived courses and that business contract is unchanged. NOT a claim of global deadlock freedom (needs the real-PostgreSQL suite).
 */
export async function runCourseFirstApprovalTransaction<T>(
  db: IntakeTransactionRunner,
  ctx: { workspaceId: string; courseId: string },
  fn: (tx: Tx, course: Course) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= MAX_APPROVAL_ATTEMPTS; attempt += 1) {
    try {
      return await withIntakeTransaction(db, async (tx) => fn(tx, await lockAndReadOwnedCourse(tx, ctx.workspaceId, ctx.courseId)));
    } catch (err) {
      if (!(err instanceof ApprovalPointerConflict)) throw err;
    }
  }
  throw new HttpError(409, "Another approval for this lesson was in progress. Reload and try again.");
}

/** Runs the approval body in an interactive transaction and retries it (from scratch, after a full rollback) when the pointer compare-and-set loses a race. */
export async function runApprovalTransaction<T>(db: Pick<PrismaClient, "$transaction">, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= MAX_APPROVAL_ATTEMPTS; attempt += 1) {
    try {
      return await db.$transaction(fn);
    } catch (err) {
      if (!(err instanceof ApprovalPointerConflict)) throw err;
    }
  }
  throw new HttpError(409, "Another approval for this lesson was in progress. Reload and try again.");
}
