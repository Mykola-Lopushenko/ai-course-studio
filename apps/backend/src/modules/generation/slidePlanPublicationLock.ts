import type { Prisma, PrismaClient } from "@prisma/client";
import { isLockTimeoutError } from "../courses/courses.intakeLock";

/**
 * UX-3C.5A.4B.5.5-Fix3 (F70 / D57-D59). THE Course-first locking contract of the specialized Slide Plan publication transaction.
 *
 * WHY. Outline / Strategy approval and waiver take Course FOR NO KEY UPDATE, then write a UNIQUE Course pointer (which upgrades the row lock to FOR UPDATE), then update
 * ScriptVersion / Lesson rows. Slide Plan publication used to take job -> ScriptVersion FOR SHARE -> Lesson FOR UPDATE and only then insert the SlidePlanVersion, whose foreign key
 * needs Course FOR KEY SHARE (conflicts with FOR UPDATE only). That is a lock cycle (confirmed on PostgreSQL: SQLSTATE 40P01).
 *
 * THE CONTRACT (D57). The FIRST statement of the publication transaction (before the job ownership fence) takes the Course row FOR KEY SHARE:
 *   Course FOR KEY SHARE -> GenerationJob ownership fence -> ScriptVersion FOR SHARE -> Lesson FOR UPDATE -> plan insert -> customer reconciliation -> provider spend settlement.
 * FOR KEY SHARE is deliberately the weakest Course lock that still protects the plan insert's foreign key: it conflicts only with FOR UPDATE (the unique-pointer writers), never with
 * the NO KEY UPDATE holders (archive, quote and job creation, canonical writers) and never with another publication. Nothing in the publication statement list upgrades it.
 * It is NOT an archive check: an accepted job still completes on an archived course.
 *
 * D59. The Course statement runs under the configured bounded lock timeout. The PREVIOUS transaction-local `lock_timeout` is read first and restored EXACTLY, immediately after a
 * successful acquisition, so the ownership fence, script / lesson validation, balance reconciliation and provider settlement keep the timeout they always had. When the acquisition
 * FAILS, the transaction is already aborted: NO further statement is issued (a restore query would mask the original error), and the original failure is classified.
 *
 * D58. Only a POSITIVELY IDENTIFIED lock timeout (SQLSTATE 55P03) raised by the Course statement itself, before the publication body began, is retried - at most once, in a NEW
 * transaction, inside one absolute deadline shared by both attempts. See `runSlidePlanPublicationTransaction`.
 *
 * ENFORCEMENT. `persistSlidePlanStageResultIn` (the transaction-joining publication function) refuses to run unless THIS module recorded the acquisition for that exact transaction
 * object, course and workspace (`assertPublicationCourseLockHeld`). A future caller cannot bypass the contract by forgetting it.
 *
 * No provider call, rendering, storage operation or other expensive work happens here; this module only issues the statements above.
 */

type Tx = Prisma.TransactionClient;

/** The Course row lock was positively identified as a PostgreSQL lock timeout (55P03) raised by the Course statement itself. Nothing was written. */
export class SlidePlanCourseLockTimeoutError extends Error {
  constructor() {
    super("The course lock could not be acquired in time");
    this.name = "SlidePlanCourseLockTimeoutError";
  }
}
/** The Course row does not exist for this workspace (missing, deleted or not owned). Nothing was written. */
export class SlidePlanCourseUnavailableError extends Error {
  constructor() {
    super("The course is not available");
    this.name = "SlidePlanCourseUnavailableError";
  }
}
/** A caller tried to publish without the Course lock (programming error). Fixed message, no data. */
export class SlidePlanPublicationLockContractError extends Error {
  constructor() {
    super("The slide plan publication requires the Course lock to be acquired first");
    this.name = "SlidePlanPublicationLockContractError";
  }
}

const held = new WeakMap<object, { courseId: string; workspaceId: string }>();

export interface AcquireOptions {
  courseId: string;
  workspaceId: string;
  /** Bounded lock timeout for the Course statement ONLY, in whole milliseconds (>= 1; 0 would DISABLE the timeout and is never used). */
  lockTimeoutMs: number;
}

/**
 * Takes Course FOR KEY SHARE as the first statement group of the publication transaction (see the file header). Returns normally only when the lock is held and `lock_timeout`
 * has been restored. Throws SlidePlanCourseLockTimeoutError (a positively identified 55P03 from the Course statement), SlidePlanCourseUnavailableError (no such course; the lock
 * timeout was restored first), or the ORIGINAL error of whichever statement failed (never a restore query).
 */
export async function acquirePublicationCourseLock(tx: Tx, opts: AcquireOptions): Promise<void> {
  if (!Number.isFinite(opts.lockTimeoutMs) || opts.lockTimeoutMs < 1) throw new SlidePlanPublicationLockContractError();
  const timeoutText = `${Math.floor(opts.lockTimeoutMs)}ms`;

  const current = await tx.$queryRaw<{ v: unknown }[]>`SELECT current_setting('lock_timeout') AS "v"`;
  const previous = Array.isArray(current) ? current[0]?.v : undefined;
  if (typeof previous !== "string" || previous.length === 0) throw new SlidePlanPublicationLockContractError(); // unreadable: fail closed, nothing was locked
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${timeoutText}, true)`;

  let rows: { id: string }[];
  try {
    rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Course" WHERE "id" = ${opts.courseId} AND "workspaceId" = ${opts.workspaceId} FOR KEY SHARE`;
  } catch (e) {
    // The transaction is aborted: issue NOTHING else. Only this statement can raise the timeout classified here.
    if (isLockTimeoutError(e)) throw new SlidePlanCourseLockTimeoutError();
    throw e;
  }
  // Acquired: restore the EXACT previous transaction-local value before any later statement.
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${previous}, true)`;
  if (!Array.isArray(rows) || rows.length !== 1) throw new SlidePlanCourseUnavailableError();
  held.set(tx, { courseId: opts.courseId, workspaceId: opts.workspaceId });
}

/** Throws unless `acquirePublicationCourseLock` succeeded for exactly this transaction, course and workspace. */
export function assertPublicationCourseLockHeld(tx: object, courseId: string, workspaceId: string): void {
  const h = held.get(tx);
  if (!h || h.courseId !== courseId || h.workspaceId !== workspaceId) throw new SlidePlanPublicationLockContractError();
}

/**
 * TEST SEAM ONLY (the repository's existing `...ForTests` convention): records the acquisition for a fake transaction whose unit test does not model SQL. Refuses outside
 * NODE_ENV=test, so production code cannot use it to bypass the contract.
 */
export function registerPublicationCourseLockForTests(tx: object, courseId: string, workspaceId: string): void {
  if (process.env.NODE_ENV !== "test") throw new SlidePlanPublicationLockContractError();
  held.set(tx, { courseId, workspaceId });
}

// -------------------------------------------------------------------------------------------------------------------------------------------------------
// D58: ONE bounded retry inside ONE absolute deadline
// -------------------------------------------------------------------------------------------------------------------------------------------------------

/** Used when no finalizer supplies bounds (offline / mock execution): Prisma's own interactive-transaction defaults (maxWait 2000 ms + timeout 5000 ms). */
/** Prisma's documented interactive-transaction defaults: the limits the offline / mock publication always ran under (no explicit options were passed before F70). */
export const PRISMA_DEFAULT_MAX_WAIT_MS = 2_000;
export const PRISMA_DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_PUBLICATION_TOTAL_MS = PRISMA_DEFAULT_MAX_WAIT_MS + PRISMA_DEFAULT_TIMEOUT_MS; // 7 000 ms: derived, not invented
/** Default Course-lock timeout when the caller supplies none (the approved slide-plan production value). */
export const DEFAULT_COURSE_LOCK_TIMEOUT_MS = 1_000;
/** Maximum number of Course-lock acquisition attempts: the first plus ONE retry. */
export const MAX_PUBLICATION_ATTEMPTS = 2;

export interface PublicationBounds {
  maxWaitMs: number;
  timeoutMs: number;
}

/**
 * Splits the time remaining before the shared absolute deadline into the bounds of ONE interactive transaction: maxWait + timeout <= floor(remaining) (Prisma's two intervals are
 * consecutive, so the SUM is what is bounded), maxWait capped by the standard publication maxWait. Returns null when fewer than 2 whole milliseconds remain. Pure.
 */
export function splitRetryBounds(remainingMs: number, maxWaitCapMs: number, timeoutCapMs: number = Number.POSITIVE_INFINITY): PublicationBounds | null {
  if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs)) return null;
  const whole = Math.floor(remainingMs);
  if (whole < 2) return null;
  const maxWaitMs = Math.max(1, Math.min(Math.floor(maxWaitCapMs), Math.floor(whole / 10)));
  // Fix4 (D67): the retry may never run longer than the ORIGINAL attempt was allowed to (no silent increase of a mock / offline or finalizer transaction limit).
  const timeoutMs = Math.min(whole - maxWaitMs, Math.floor(timeoutCapMs));
  if (!Number.isSafeInteger(maxWaitMs) || !Number.isSafeInteger(timeoutMs) || maxWaitMs < 1 || timeoutMs < 1) return null;
  return { maxWaitMs, timeoutMs };
}

export interface PublicationRunInput<T> {
  db: Pick<PrismaClient, "$transaction">;
  courseId: string;
  workspaceId: string;
  /** The publication body. It runs ONLY after the Course lock is held and `lock_timeout` is restored. It is never entered on a failed acquisition. */
  body: (tx: Tx) => Promise<T>;
  /** The finalizer's explicit bounds for the FIRST attempt (production), or undefined (offline / mock: Prisma's defaults are used, exactly as before). */
  bounds?: PublicationBounds;
  /** Bounded Course-lock timeout in ms (the configured slide-plan value in production). */
  lockTimeoutMs?: number;
  /** Monotonic clock (ms). Injectable for deterministic tests. */
  nowMs: () => number;
  /** The monotonic reading taken BEFORE the finalizer's `begin()`: the shared absolute deadline starts here, never later. */
  startedAtMs: number;
  /** Fixed-vocabulary observation hook (no data): "attempt-1", "retry", "retry-skipped-budget", "retry-exhausted". */
  onEvent?: (e: "attempt-1" | "retry" | "retry-skipped-budget" | "retry-exhausted") => void;
}

/**
 * Runs the publication transaction Course-first with at most ONE retry of a positively identified Course-lock timeout.
 *
 * ABSOLUTE DEADLINE. deadline = startedAtMs + (maxWait + timeout of the finalizer's bounds). That is exactly the publication half of the finalizer's persistence budget; the other
 * half stays reserved for verification and failure settlement and is never consumed here. The retry gets only what remains of THAT window, split by `splitRetryBounds`, and is
 * skipped when less than twice the lock timeout remains (there would be no room for the lock wait plus a body). The original budget is never restarted.
 *
 * RETRY CONDITIONS (all required). The error is SlidePlanCourseLockTimeoutError (the 55P03 of the Course statement, nothing else), the body was never entered, this was attempt 1,
 * and `$transaction` has already rejected (the failed transaction has terminated and rolled back before another starts). Nothing was written in the failed attempt: the Course
 * statement is the first lock statement, before the ownership fence, so no fence, domain write, credit write, settlement or evidence consumption can have happened. The retry
 * re-runs the whole body, so ownership and the snapshot are re-validated. Every other error - generic Prisma errors, transaction timeouts, connection failures, translated
 * errors, any failure after the body began, an ambiguous commit - is thrown to the caller unchanged and never retried here.
 */
export async function runSlidePlanPublicationTransaction<T>(i: PublicationRunInput<T>): Promise<T> {
  const lockTimeoutMs = Math.max(1, Math.floor(i.lockTimeoutMs ?? DEFAULT_COURSE_LOCK_TIMEOUT_MS));
  const totalMs = i.bounds ? i.bounds.maxWaitMs + i.bounds.timeoutMs : DEFAULT_PUBLICATION_TOTAL_MS;
  // The ORIGINAL per-transaction limits: the finalizer's bounds, or Prisma's interactive defaults (maxWait 2000 ms, timeout 5000 ms: exactly the 7 s total above) when no finalizer exists.
  const maxWaitCap = i.bounds ? i.bounds.maxWaitMs : PRISMA_DEFAULT_MAX_WAIT_MS;
  const timeoutCap = i.bounds ? i.bounds.timeoutMs : PRISMA_DEFAULT_TIMEOUT_MS;
  const deadline = i.startedAtMs + totalMs;

  let retryBounds: PublicationBounds | undefined;
  for (let attempt = 1; ; attempt += 1) {
    let bodyEntered = false;
    const options: PublicationBounds | undefined = attempt === 1 ? i.bounds : retryBounds;
    i.onEvent?.(attempt === 1 ? "attempt-1" : "retry");
    try {
      return await i.db.$transaction(
        async (tx) => {
          await acquirePublicationCourseLock(tx, { courseId: i.courseId, workspaceId: i.workspaceId, lockTimeoutMs: options ? Math.max(1, Math.min(lockTimeoutMs, options.timeoutMs)) : lockTimeoutMs });
          bodyEntered = true;
          return i.body(tx);
        },
        ...(options ? [{ maxWait: options.maxWaitMs, timeout: options.timeoutMs }] : []),
      );
    } catch (e) {
      const retryable = e instanceof SlidePlanCourseLockTimeoutError && !bodyEntered;
      if (!retryable) throw e;
      if (attempt >= MAX_PUBLICATION_ATTEMPTS) {
        i.onEvent?.("retry-exhausted");
        throw e;
      }
      const remaining = deadline - i.nowMs();
      const next = remaining >= lockTimeoutMs * 2 ? splitRetryBounds(remaining, maxWaitCap, timeoutCap) : null;
      if (!next) {
        i.onEvent?.("retry-skipped-budget");
        throw e;
      }
      retryBounds = next; // ALWAYS explicit for the retry: it never falls back to Prisma's defaults, which could exceed the shared deadline
      // continue: a NEW transaction (the failed one has terminated), same body, same in-memory provider result, same deadline
    }
  }
}
