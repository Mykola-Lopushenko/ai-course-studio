import type { Prisma, PrismaClient } from "@prisma/client";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";

/**
 * UX-3C.5A.3. The ONE Course-row locking protocol shared by every writer that persists intake data
 * (completed-course save/reconcile, legacy PATCH /intake, legacy POST /intake/complete, restore).
 *
 * PROTOCOL
 *   BEGIN (interactive Prisma transaction, READ COMMITTED, maxWait 5 s, timeout 10 s)
 *   SELECT set_config('lock_timeout', '3000ms', true)   -- transaction-local; reverts at COMMIT/ROLLBACK, never leaks to the pooled connection
 *   SELECT id FROM "Course" WHERE id = $1 AND "workspaceId" = $2 FOR NO KEY UPDATE
 *   ... every authoritative read and every write that depends on it happens AFTER the lock ...
 *
 * WHY FOR NO KEY UPDATE (not FOR UPDATE): foreign-key INSERTs that reference Course (GenerationJob, CanonicalBriefVersion, SourceMaterial, ...) take
 * `FOR KEY SHARE` on the Course row; FOR NO KEY UPDATE does not conflict with it, so job creation / worker publication are never blocked by an intake
 * save. It DOES conflict with: another NO KEY UPDATE (Prisma `course.update` that changes no unique-indexed column - archive, restore, every A.3
 * writer), FOR SHARE, and FOR UPDATE. NOTE (static; confirm at runtime): an UPDATE of a UNIQUE column takes the stronger FOR UPDATE row lock - that is what
 * the strategy/outline approval pointer writes (approvedStrategyVersionId / approvedOutlineVersionId are @unique) and `course.delete` do. Those writers
 * therefore also serialize with this protocol (and, being FOR UPDATE, they themselves do block FK inserts; that is existing behavior, unchanged).
 *
 * IMPLICIT LOCKS TAKEN BY THE A.3 WRITERS (documented, not hidden):
 *   - `tx.courseBriefVersion.create` takes FOR KEY SHARE on the parent Course row (foreign key) - compatible with the NO KEY UPDATE this transaction
 *     already holds; it also takes the unique-index entry for (courseId, version), which only A.3-locked writers can contend for (every
 *     CourseBriefVersion creator is one of them).
 *   - `tx.course.update` re-takes NO KEY UPDATE on the same row (already held).
 *   - `tx.course.update` writes `Course.updatedAt` and, when the intake columns change, index entries only for non-key columns.
 *   No other explicit lock is taken: no job, credit, ledger, provider-spend, stage or lesson row is read FOR UPDATE here.
 *
 * Runtime verification requirement: none of the deadlock-freedom / lock-compatibility statements above is proven by static review; the real-PostgreSQL
 * suite (courses.completedIntake.postgres.integration.test.ts) is the evidence once it is run.
 */
export const INTAKE_LOCK_TIMEOUT = "3000ms";
export const INTAKE_TRANSACTION_OPTIONS = { maxWait: 5000, timeout: 10000 } as const;

type Tx = Prisma.TransactionClient;
export type IntakeTransactionRunner = Pick<PrismaClient, "$transaction">;

/** Sets the transaction-local lock timeout and locks the owned Course row. Returns false when no such row exists for this workspace. */
export async function lockCourseForWrite(tx: Tx, courseId: string, workspaceId: string): Promise<boolean> {
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${INTAKE_LOCK_TIMEOUT}, true)`;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Course" WHERE id = ${courseId} AND "workspaceId" = ${workspaceId} FOR NO KEY UPDATE`;
  return rows.length === 1;
}

interface PrismaLikeError {
  name?: unknown;
  code?: unknown;
  message?: unknown;
  meta?: { code?: unknown; target?: unknown } | undefined;
}
const asPrismaLike = (err: unknown): PrismaLikeError | null =>
  typeof err === "object" && err !== null && typeof (err as PrismaLikeError).name === "string" && String((err as PrismaLikeError).name).startsWith("PrismaClient")
    ? (err as PrismaLikeError)
    : null;

/**
 * Only the SPECIFICALLY identified PostgreSQL lock_not_available condition (SQLSTATE 55P03). Prisma surfaces a failed raw statement as P2010 with
 * `meta.code` = the SQLSTATE; the message text is a fallback for statements that are not raw. A transaction timeout (P2028), a deadlock/serialization
 * failure (P2034) or any other error is NOT a lock timeout and is never mapped to INTAKE_BUSY.
 */
export function isLockTimeoutError(err: unknown): boolean {
  const e = asPrismaLike(err);
  if (!e) return false;
  if (e.meta?.code === "55P03") return true;
  const message = typeof e.message === "string" ? e.message : "";
  return /Code: `55P03`/.test(message) || /canceling statement due to lock timeout/i.test(message);
}

/** Only the expected CourseBriefVersion (courseId, version) uniqueness conflict; every other P2002 is left alone. */
export function isCourseBriefVersionUniqueError(err: unknown): boolean {
  const e = asPrismaLike(err);
  if (!e || e.code !== "P2002") return false;
  const target = e.meta?.target;
  if (Array.isArray(target)) return target.includes("courseId") && target.includes("version");
  return typeof target === "string" && /CourseBriefVersion_courseId_version/.test(target);
}

export function intakeBusyError(): CodedHttpError {
  return new CodedHttpError(503, "INTAKE_BUSY", "This course is being updated by another request. Try again in a moment.");
}
export function intakeRevisionConflictError(message = "The course intake changed since it was loaded. Reload the course and try again."): CodedHttpError {
  return new CodedHttpError(409, "INTAKE_REVISION_CONFLICT", message);
}

/** Maps a database error to a coded client error, or returns the original error untouched. Never exposes SQL or driver text. */
export function mapIntakeDbError(err: unknown): unknown {
  if (err instanceof HttpError) return err;
  if (isLockTimeoutError(err)) return intakeBusyError();
  if (isCourseBriefVersionUniqueError(err)) return intakeRevisionConflictError();
  return err;
}

/**
 * Runs `fn` in an interactive transaction with the shared options. There is NO automatic retry: a retried write could duplicate a reconciliation.
 * Error taxonomy (documented, not unified):
 *   lock timeout     -> 503 INTAKE_BUSY (nothing was written; the client may retry the same request)
 *   deadlock (40P01) -> not mapped (unexpected under this protocol) -> generic 500; nothing was written
 *   tx timeout (P2028)-> not mapped -> generic 500; the outcome of the work INSIDE the transaction is rolled back
 *   ambiguous commit  -> the connection dropped around COMMIT: surfaces as a generic 500/timeout; the client may retry an ordinary save: if the
 *                        requested state is already persisted and in sync the answer is "unchanged" (which proves only that the state is persisted,
 *                        not who wrote it); otherwise it conflicts. It can also refetch and inspect the state. Nothing is replayed automatically.
 */
export async function withIntakeTransaction<T>(db: IntakeTransactionRunner, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await db.$transaction(fn, { ...INTAKE_TRANSACTION_OPTIONS });
  } catch (err) {
    throw mapIntakeDbError(err);
  }
}

/** Locks the owned Course and re-reads it AFTER the lock. 404 when the course does not exist or is not in this workspace. */
export async function lockAndReadOwnedCourse(tx: Tx, workspaceId: string, courseId: string) {
  if (!(await lockCourseForWrite(tx, courseId, workspaceId))) throw new HttpError(404, "Course not found");
  const course = await tx.course.findFirst({ where: { id: courseId, workspaceId } });
  if (!course) throw new HttpError(404, "Course not found");
  return course;
}
