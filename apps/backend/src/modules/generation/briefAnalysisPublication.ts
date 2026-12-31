import { Prisma } from "@prisma/client";
import type { BriefAnalysisResultCheckpoint as CheckpointRow } from "@prisma/client";
import { projectSnapshotData, type AiRecommendation } from "@ai-course-builder/shared";
import {
  APPLICATION_MAX_PUBLISH_ATTEMPTS_PER_EPISODE,
  APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS,
  CHECKPOINT_TRANSACTION_OPTIONS,
  MAX_RESOLUTION_ATTEMPTS,
  RECOVERY_DEADLINE_HOURS,
  RECOVERY_LEASE_SECONDS,
  RECOVERY_MAX_BACKOFF_MINUTES,
  computeInputSnapshotSha256,
  requirePublicationEligibility,
  validateCheckpointRow,
  type BriefAnalysisOwnershipToken,
  type UsageEvidenceStatus,
  type ValidatedPendingCheckpoint,
} from "./briefAnalysisCheckpoint";
import {
  ManagedRefusal,
  PERSISTENCE_RETRY_DELAYS_MS,
  lockCheckpointForUpdate,
  lockJobForUpdate,
  lockJobRowOnly,
  ownershipLostReason,
  terminalFailManagedJob,
  type ManagedRunOutcome,
  type Tx,
} from "./briefAnalysisDurable";
import type { ManagedRunDeps } from "./briefAnalysisExecution";
import { withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import { allocateNextCanonicalVersionNumber, staleSupersededCanonicalDrafts } from "../canonicalBrief/canonicalBrief.lifecycle";
import { readFrozenSeedPredecessor, seedCanonicalDraft } from "../canonicalBrief/canonicalBrief.seed";
import { selectSeedPredecessor } from "../canonicalBrief/canonicalBrief.predecessor";
import { reconcileJobSuccess } from "../billing/billing.service";
import { observeIntake, type IntakeCourseColumns } from "../courses/courses.intakeProjection";

/**
 * UX-3C.5A.4A.P2.2 - DURABLE PUBLICATION of a checkpointed brief_analysis result. Never calls a provider.
 *
 * PUBLICATION ATTEMPT PROTOCOL
 *   Limits (constants of briefAnalysisCheckpoint.ts): 3 attempts per ownership episode (durable publishAttempts - B, B = the counter observed under the job lock
 *   when the episode began), 20 in total, a 24 h deadline from checkpoint creation, a 120 s lease, intra-episode delays 2 s / 4 s, inter-episode backoff
 *   30 s * 2^(k-1) capped at 30 min, ZERO additional provider requests.
 *   Acquisition is its OWN committed transaction: job row FOR UPDATE -> checkpoint row FOR UPDATE -> validation (ownership, valid PENDING state, provenance,
 *   usage eligibility, limits, due time) -> ONE conditional UPDATE that increments publishAttempts and sets nextPublishAt = now + lease. nextPublishAt therefore
 *   doubles as the lease expiry while an attempt is running and as the backoff due-time between attempts. The increment is committed BEFORE the publication
 *   transaction starts, so it survives that transaction's rollback; a crashed attempt stays consumed. The 21st attempt can never be acquired (checked under the
 *   locks, in the same statement order as the increment).
 *
 * ATOMIC PUBLICATION TRANSACTION (lock order Course -> GenerationJob -> checkpoint -> canonical writes -> settlement):
 *   revalidate ownership, the held attempt and its unexpired lease, checkpoint integrity / provenance / usage eligibility; allocate the next canonical version
 *   under the Course lock; publish the draft (IN_REVIEW when the analysed intake snapshot is still the latest one, STALE on arrival otherwise); strict N1
 *   (older IN_REVIEW drafts -> STALE, history untouched); settle exactly once (one CHARGE and the remainder as one RELEASE); job SUCCEEDED; checkpoint PUBLISHED with
 *   the duplicate result payload purged (the approved P2.1 lifecycle shape). All or nothing.
 *
 * AMBIGUITY: an error after the callback finished is NOT proof of rollback. Attempt acquisition and publication are each resolved by a synchronized, fenced
 * observation (max MAX_RESOLUTION_ATTEMPTS observations); a committed publication is never repeated; an unresolved one preserves everything.
 */

const NOT_DUE_WAIT_MS = 500;
const NOT_DUE_MAX_WAITS = 12;
const INTRA_EPISODE_DELAYS_MS: readonly number[] = [2000, 4000];

/** Inter-episode backoff in seconds: 30 s doubling per completed episode, capped at 30 min. `completedEpisodes` >= 1. */
export function interEpisodeBackoffSeconds(completedEpisodes: number): number {
  const n = Math.max(1, Math.floor(completedEpisodes));
  return Math.min(30 * 2 ** Math.min(n - 1, 30), RECOVERY_MAX_BACKOFF_MINUTES * 60);
}

/** The delay before the next attempt inside an episode after `attemptsInEpisode` (1 or 2) failures: 2 s then 4 s. */
export function intraEpisodeDelayMs(attemptsInEpisode: number): number {
  return INTRA_EPISODE_DELAYS_MS[Math.min(Math.max(attemptsInEpisode, 1), INTRA_EPISODE_DELAYS_MS.length) - 1]!;
}

const NOW_SQL = Prisma.sql`date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')`;

interface TimeFacts {
  due: boolean;
  leaseUnexpired: boolean;
  deadlinePassed: boolean;
}

/** Decided by PostgreSQL in one statement (same convention as the provider-spend and recovery guards). Called under the checkpoint row lock. */
async function readTimeFacts(tx: Tx, jobId: string): Promise<TimeFacts> {
  const rows = await tx.$queryRaw<Array<{ due: boolean; leaseUnexpired: boolean; deadlinePassed: boolean }>>`
    SELECT ("nextPublishAt" IS NULL OR "nextPublishAt" <= ${NOW_SQL}) AS "due",
           ("nextPublishAt" IS NOT NULL AND "nextPublishAt" > ${NOW_SQL}) AS "leaseUnexpired",
           ("createdAt" + (${RECOVERY_DEADLINE_HOURS}::int * interval '1 hour') < ${NOW_SQL}) AS "deadlinePassed"
      FROM "BriefAnalysisResultCheckpoint" WHERE "jobId" = ${jobId}`;
  return rows[0] ?? { due: false, leaseUnexpired: false, deadlinePassed: false };
}

type Attempted<T> = { status: "done"; value: T } | { status: "precommit"; error: unknown } | { status: "ambiguous"; error: unknown };

/** Runs a transaction and tells a pre-commit failure (callback never finished: nothing committed) from an ambiguous one (callback finished, call rejected). */
async function transact<T>(run: (flagFinished: () => void) => Promise<T>): Promise<Attempted<T>> {
  let finished = false;
  try {
    const value = await run(() => {
      finished = true;
    });
    return { status: "done", value };
  } catch (error) {
    return finished ? { status: "ambiguous", error } : { status: "precommit", error };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Attempt acquisition
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type AcquireOutcome =
  | { kind: "ACQUIRED"; attemptNumber: number }
  | { kind: "OWNERSHIP_LOST"; reason: string }
  | { kind: "NOT_DUE" }
  | { kind: "EPISODE_LIMIT" }
  | { kind: "TOTAL_LIMIT" }
  | { kind: "DEADLINE" }
  | { kind: "INELIGIBLE"; status: UsageEvidenceStatus }
  | { kind: "CHECKPOINT_STATE"; reason: string }
  | { kind: "PROVENANCE_MISMATCH" }
  | { kind: "COUNTER_ANOMALY" };

function provenanceMatches(inputSnapshot: unknown, cp: ValidatedPendingCheckpoint): boolean {
  try {
    return computeInputSnapshotSha256(inputSnapshot) === cp.inputSnapshotSha256;
  } catch {
    return false;
  }
}

/** Shared validation of a locked job + checkpoint for acquisition and publication. Returns the validated checkpoint or the refusing outcome. */
function validatePending(row: CheckpointRow | null, inputSnapshot: unknown): { ok: true; cp: ValidatedPendingCheckpoint } | { ok: false; outcome: AcquireOutcome } {
  if (!row) return { ok: false, outcome: { kind: "CHECKPOINT_STATE", reason: "CHECKPOINT_ABSENT" } };
  const v = validateCheckpointRow(row);
  if (v.kind === "VALID_TERMINAL") return { ok: false, outcome: { kind: "CHECKPOINT_STATE", reason: `CHECKPOINT_${v.state}` } };
  if (v.kind === "UNSUPPORTED_SCHEMA_VERSION") return { ok: false, outcome: { kind: "CHECKPOINT_STATE", reason: "UNSUPPORTED_SCHEMA_VERSION" } };
  if (v.kind === "CORRUPT") return { ok: false, outcome: { kind: "CHECKPOINT_STATE", reason: `CORRUPT_${v.code}` } };
  if (!provenanceMatches(inputSnapshot, v.checkpoint)) return { ok: false, outcome: { kind: "PROVENANCE_MISMATCH" } };
  return { ok: true, cp: v.checkpoint };
}

async function acquireOnce(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, baseline: number, expectedCount: number, flagFinished: () => void): Promise<AcquireOutcome> {
  const outcome = await deps.db.$transaction(async (tx): Promise<AcquireOutcome> => {
    const job = await lockJobForUpdate(tx, token.jobId); // (1) job
    const lost = ownershipLostReason(job, token);
    if (lost) return { kind: "OWNERSHIP_LOST", reason: lost };
    const row = await lockCheckpointForUpdate(tx, token.jobId); // (2) checkpoint
    const v = validatePending(row, job!.inputSnapshot);
    if (!v.ok) return v.outcome;
    const cp = v.cp;
    const eligibility = requirePublicationEligibility(cp);
    if (!eligibility.eligible) return { kind: "INELIGIBLE", status: eligibility.status };
    if (cp.publishAttempts !== expectedCount) return { kind: "COUNTER_ANOMALY" };
    const time = await readTimeFacts(tx, token.jobId);
    if (cp.publishAttempts >= APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS) return { kind: "TOTAL_LIMIT" };
    if (time.deadlinePassed) return { kind: "DEADLINE" };
    if (cp.publishAttempts - baseline >= APPLICATION_MAX_PUBLISH_ATTEMPTS_PER_EPISODE) return { kind: "EPISODE_LIMIT" };
    if (!time.due) return { kind: "NOT_DUE" };
    // ONE conditional UPDATE: increment + lease. The WHERE re-states the counter so a concurrent anomaly can never produce a 21st attempt.
    const updated = await tx.$queryRaw<Array<{ publishAttempts: number }>>`
      UPDATE "BriefAnalysisResultCheckpoint"
         SET "publishAttempts" = "publishAttempts" + 1,
             "nextPublishAt" = ${NOW_SQL} + (${RECOVERY_LEASE_SECONDS}::int * interval '1 second'),
             "updatedAt" = ${NOW_SQL}
       WHERE "jobId" = ${token.jobId} AND "state" = 'PENDING_PUBLICATION' AND "publishAttempts" = ${expectedCount}::int AND "publishAttempts" < ${APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS}::int
      RETURNING "publishAttempts"`;
    if (updated.length !== 1) return { kind: "COUNTER_ANOMALY" };
    flagFinished();
    return { kind: "ACQUIRED", attemptNumber: updated[0]!.publishAttempts };
  }, CHECKPOINT_TRANSACTION_OPTIONS);
  return outcome;
}

type Observation = { kind: "COMMITTED"; attemptNumber: number } | { kind: "NOT_COMMITTED" } | { kind: "OWNERSHIP_LOST"; reason: string } | { kind: "ANOMALY" };

/** Synchronized observation of an ambiguous acquisition: job lock, then checkpoint lock, then the durable counter and lease. */
async function observeAcquisition(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, expectedCount: number): Promise<Observation> {
  return deps.db.$transaction(async (tx): Promise<Observation> => {
    const job = await lockJobForUpdate(tx, token.jobId);
    // CONFIRMED ownership loss (durable evidence read under the job lock): another episode / state owns the job. This is NOT an anomaly: the caller must stop.
    const lost = ownershipLostReason(job, token);
    if (lost) return { kind: "OWNERSHIP_LOST", reason: lost };
    const row = await lockCheckpointForUpdate(tx, token.jobId);
    if (!row) return { kind: "ANOMALY" };
    const time = await readTimeFacts(tx, token.jobId);
    if (row.publishAttempts === expectedCount + 1 && time.leaseUnexpired) return { kind: "COMMITTED", attemptNumber: row.publishAttempts };
    if (row.publishAttempts === expectedCount) return { kind: "NOT_COMMITTED" };
    return { kind: "ANOMALY" };
  }, CHECKPOINT_TRANSACTION_OPTIONS);
}

export type AcquireResult = AcquireOutcome | { kind: "DEFERRED" } | { kind: "UNRESOLVED" };

export async function acquirePublicationAttempt(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, baseline: number, expectedCount: number): Promise<AcquireResult> {
  let rollbackRetries = 0;
  for (;;) {
    const r = await transact((flag) => acquireOnce(deps, token, baseline, expectedCount, flag));
    if (r.status === "done") return r.value;
    if (r.status === "ambiguous") {
      let observed: Observation | undefined;
      for (let i = 0; i < MAX_RESOLUTION_ATTEMPTS && !observed; i += 1) {
        try {
          observed = await observeAcquisition(deps, token, expectedCount);
        } catch {
          /* a failed observation says nothing: consume budget */
        }
      }
      if (!observed) return { kind: "UNRESOLVED" };
      if (observed.kind === "COMMITTED") return { kind: "ACQUIRED", attemptNumber: observed.attemptNumber };
      if (observed.kind === "OWNERSHIP_LOST") return { kind: "OWNERSHIP_LOST", reason: observed.reason };
      if (observed.kind === "ANOMALY") return { kind: "COUNTER_ANOMALY" };
      // NOT_COMMITTED: confirmed absent -> fall through to the bounded retry below
    }
    if (rollbackRetries >= 3) return { kind: "DEFERRED" };
    await deps.sleep(PERSISTENCE_RETRY_DELAYS_MS[Math.min(rollbackRetries, PERSISTENCE_RETRY_DELAYS_MS.length - 1)]!);
    rollbackRetries += 1;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// F38: live-intake / canonical-basis classification at publication (pure; runs on rows read AFTER the Course lock)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type PublicationBasisClass =
  | { kind: "CURRENT" }
  /** The draft is born STALE (approved stale-on-arrival semantics): the provider result is neither rebased nor discarded, and is settled (CHARGE) like any published result. */
  | { kind: "STALE_ON_ARRIVAL"; reason: "BASIS_SUPERSEDED" | "LIVE_INTAKE_DIVERGED" | "LIVE_INTAKE_UNREADABLE" }
  /** Incompatible / unverifiable basis EVIDENCE: no automatic financial outcome is invented; the job stays RUNNING, the checkpoint and the reservation are preserved. */
  | { kind: "OPERATOR"; reason: "BASIS_SNAPSHOT_UNAVAILABLE" | "BASIS_SNAPSHOT_UNREADABLE" };

interface BasisRow {
  id: string;
  courseId: string;
  dataJson: unknown;
}

/**
 * Reuses observeIntake (the A.3 infrastructure) exactly like assertCanonicalIntakeBasisCurrent, but CLASSIFIES instead of throwing. A basis is CURRENT only when
 * the analysed snapshot is readable and is the latest one, the live intake is readable and live intake equals that snapshot (in_sync). Anything
 * else is never treated as current.
 */
export function classifyPublicationBasis(
  course: IntakeCourseColumns & { id: string },
  basis: BasisRow | null,
  latest: (BasisRow & { version: number; submittedAt: Date }) | null,
): PublicationBasisClass {
  if (!basis || basis.courseId !== course.id) return { kind: "OPERATOR", reason: "BASIS_SNAPSHOT_UNAVAILABLE" };
  if (!projectSnapshotData(basis.dataJson as never).ok) return { kind: "OPERATOR", reason: "BASIS_SNAPSHOT_UNREADABLE" };
  const observed = observeIntake(course, latest as never);
  if (observed.sync === "live_unreadable") return { kind: "STALE_ON_ARRIVAL", reason: "LIVE_INTAKE_UNREADABLE" };
  if (!latest || latest.id !== basis.id) return { kind: "STALE_ON_ARRIVAL", reason: "BASIS_SUPERSEDED" };
  if (observed.sync !== "in_sync") return { kind: "STALE_ON_ARRIVAL", reason: "LIVE_INTAKE_DIVERGED" };
  return { kind: "CURRENT" };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The atomic publication transaction
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type PublishTxOutcome =
  | { kind: "PUBLISHED"; canonicalId: string; chargedAmount: number }
  | { kind: "OWNERSHIP_LOST"; reason: string }
  | { kind: "LEASE_LOST" }
  | { kind: "INELIGIBLE" }
  | { kind: "OPERATOR"; reason: string };

interface PublishContext {
  workspaceId: string;
  courseId: string;
}

async function publishOnce(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, heldAttempt: number, ctx: PublishContext, flagFinished: () => void): Promise<PublishTxOutcome> {
  try {
    const outcome = await withCourseLockedTransaction(deps.db, ctx.workspaceId, ctx.courseId, async (tx, course): Promise<PublishTxOutcome> => {
      // Course is ALREADY locked (first). Now job, then checkpoint.
      const job = await lockJobRowOnly(tx, token.jobId);
      const lost = ownershipLostReason(job, token);
      if (lost) return { kind: "OWNERSHIP_LOST", reason: lost };
      if (job!.courseId !== course.id) return { kind: "OPERATOR", reason: "COURSE_MISMATCH" };
      const row = await lockCheckpointForUpdate(tx, token.jobId);
      const v = validatePending(row, job!.inputSnapshot);
      if (!v.ok) return { kind: "OPERATOR", reason: v.outcome.kind === "CHECKPOINT_STATE" ? v.outcome.reason : v.outcome.kind };
      const cp = v.cp;
      if (!requirePublicationEligibility(cp).eligible) return { kind: "INELIGIBLE" };
      const time = await readTimeFacts(tx, token.jobId);
      if (cp.publishAttempts !== heldAttempt || !time.leaseUnexpired) return { kind: "LEASE_LOST" };
      // UX-3C.5A.4B.3-Fix1 (D8, approved Option A): there is deliberately NO archive check here. Archiving a course forbids NEW paid work (quotes, jobs) but never revokes a job
      // whose creation and reservation already committed: the accepted job keeps its checkpoint, publishes and settles like any other. An archived course with current dependencies is
      // classified exactly like a non-archived one (CURRENT / STALE_ON_ARRIVAL below depend only on the intake basis); genuinely changed dependencies keep the existing policy.

      const stageInput = (job!.inputSnapshot as { stageInput?: { basisBriefVersionId?: unknown } } | null)?.stageInput;
      const basisBriefVersionId = typeof stageInput?.basisBriefVersionId === "string" ? stageInput.basisBriefVersionId : null;
      if (!basisBriefVersionId) return { kind: "OPERATOR", reason: "BASIS_REFERENCE_MISSING" };
      const basis = await tx.courseBriefVersion.findUnique({ where: { id: basisBriefVersionId } });
      const latestSnapshot = await tx.courseBriefVersion.findFirst({ where: { courseId: course.id }, orderBy: { version: "desc" } });
      // F38: classify against the LOCKED course row + the immutable job basis (live intake can change without a new snapshot). Never silently rebased.
      const basisClass = classifyPublicationBasis(course, basis, latestSnapshot);
      if (basisClass.kind === "OPERATOR") return { kind: "OPERATOR", reason: basisClass.reason };
      const basisCurrent = basisClass.kind === "CURRENT";

      // Allocation under the Course lock (max across ALL statuses + 1). UX-3C.5C/5D (D5 / D-N3): the content comes from the ONE shared pure seeding function (identical on the
      // legacy path): Intake-owned fields from the analysed snapshot, outcomes by the three-way rule, the frozen predecessor verified under this lock.
      const nextVersion = await allocateNextCanonicalVersionNumber(tx, course.id);
      const seeded = seedCanonicalDraft({
        analysedBasis: { id: basis!.id, dataJson: basis!.dataJson },
        currentPredecessor: await selectSeedPredecessor(tx, course.id),
        frozenPredecessor: readFrozenSeedPredecessor(job!.inputSnapshot),
      });
      const recommendations = cp.result.recommendations as unknown as AiRecommendation[];
      const questions = cp.result.clarificationQuestions;

      const created = await tx.canonicalBriefVersion.create({
        data: {
          courseId: course.id,
          version: nextVersion,
          basisBriefVersionId: basis!.id,
          contentJson: seeded.contentJson as Prisma.InputJsonValue,
          aiAnalysisJson: recommendations as unknown as Prisma.InputJsonValue,
          // STALE on arrival: the analysed intake snapshot is no longer the latest, OR the frozen seed predecessor changed after acceptance. Still readable, never silently
          // rebased, re-selected or recomputed, and never a second provider call.
          status: basisCurrent && !seeded.bornStale ? "IN_REVIEW" : "STALE",
          seedProvenanceJson: seeded.provenance as unknown as Prisma.InputJsonValue,
        },
      });
      if (recommendations.length > 0) {
        await tx.recommendationDecision.createMany({ data: recommendations.map((r) => ({ canonicalBriefVersionId: created.id, recommendationKey: r.key, action: "PENDING" as const })) });
      }
      if (questions.length > 0) {
        await tx.clarificationQuestion.createMany({ data: questions.map((q) => ({ canonicalBriefVersionId: created.id, question: q.question, reasonContext: q.reasonContext ?? null })) });
      }
      if (basisCurrent && !seeded.bornStale) await staleSupersededCanonicalDrafts(tx, course.id, { id: created.id, version: created.version }); // strict N1

      // Settlement, exactly once, LAST among the writes that can fail for financial reasons.
      const quote = await tx.generationQuote.findUnique({ where: { id: job!.quoteId } });
      if (!quote) throw new ManagedRefusal("QUOTE_MISSING");
      const settled = await tx.creditLedgerEntry.count({ where: { jobId: token.jobId, type: { in: ["CHARGE", "RELEASE"] } } });
      if (settled > 0) throw new ManagedRefusal("SETTLEMENT_ALREADY_RECORDED");
      const reserve = await tx.creditLedgerEntry.findFirst({ where: { jobId: token.jobId, type: "RESERVE" } });
      if ((reserve?.amount ?? 0) !== quote.estimatedCredits) throw new ManagedRefusal("RESERVATION_MISMATCH");
      const { chargedAmount } = await reconcileJobSuccess(tx, {
        workspaceId: quote.workspaceId,
        jobId: token.jobId,
        quoteId: quote.id,
        reservedAmount: quote.estimatedCredits,
        actualCost: cp.actualCreditsUsed,
      });

      await tx.generationJob.update({
        where: { id: token.jobId },
        data: {
          status: "SUCCEEDED",
          completedAt: new Date(),
          actualCreditsUsed: chargedAmount,
          usageMetadataJson: cp.usageMetadata === undefined ? undefined : (cp.usageMetadata as Prisma.InputJsonValue),
          targetType: "CanonicalBriefVersion",
          targetId: created.id,
        },
      });
      await tx.briefAnalysisResultCheckpoint.update({
        where: { jobId: token.jobId },
        data: { state: "PUBLISHED", publishedAt: new Date(), resultJson: Prisma.DbNull, nextPublishAt: null, lastErrorCode: null },
      });
      flagFinished();
      return { kind: "PUBLISHED", canonicalId: created.id, chargedAmount };
    });
    return outcome;
  } catch (e) {
    if (e instanceof ManagedRefusal) return { kind: "OPERATOR", reason: e.reason };
    throw e;
  }
}

type PublishObservation = { kind: "PUBLISHED" } | { kind: "NOT_PUBLISHED" } | { kind: "OWNERSHIP_LOST"; reason: string } | { kind: "ANOMALY" };

/** Fenced observation after an ambiguous publication: Course -> job -> checkpoint, the same order as the publication itself. */
async function observePublication(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, ctx: PublishContext): Promise<PublishObservation> {
  return withCourseLockedTransaction(deps.db, ctx.workspaceId, ctx.courseId, async (tx): Promise<PublishObservation> => {
    const job = await lockJobRowOnly(tx, token.jobId);
    // A different (or missing) ownership episode on the locked row is CONFIRMED ownership loss. A committed publication never changes lockedBy / claimedAt (the job
    // is SUCCEEDED and cannot be re-claimed), so this can never hide a committed publication.
    if (!job) return { kind: "OWNERSHIP_LOST", reason: "JOB_NOT_FOUND" };
    if (job.lockedBy !== token.lockedBy || !(job.claimedAt instanceof Date) || job.claimedAt.getTime() !== token.claimedAt.getTime()) return { kind: "OWNERSHIP_LOST", reason: "EPISODE_MISMATCH" };
    const row = await lockCheckpointForUpdate(tx, token.jobId);
    if (!row) return { kind: "ANOMALY" };
    if (job.status === "SUCCEEDED" && row.state === "PUBLISHED") return { kind: "PUBLISHED" };
    if (job.status === "RUNNING" && row.state === "PENDING_PUBLICATION") return { kind: "NOT_PUBLISHED" };
    return { kind: "ANOMALY" };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Episode end: failed-attempt bookkeeping, requeue
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** Fenced write after a FAILED attempt inside an episode: the next attempt becomes due after `delayMs` (the lease is replaced by the retry delay). Best effort: if it fails, the 120 s lease simply expires. */
async function recordAttemptFailure(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, errorCode: string, delayMs: number): Promise<void> {
  try {
    await deps.db.$transaction(async (tx) => {
      const job = await lockJobForUpdate(tx, token.jobId);
      if (ownershipLostReason(job, token)) return;
      await lockCheckpointForUpdate(tx, token.jobId);
      await tx.$executeRaw`
        UPDATE "BriefAnalysisResultCheckpoint"
           SET "nextPublishAt" = ${NOW_SQL} + (${delayMs}::int * interval '1 millisecond'), "lastErrorCode" = ${errorCode}, "updatedAt" = ${NOW_SQL}
         WHERE "jobId" = ${token.jobId} AND "state" = 'PENDING_PUBLICATION'`;
    }, CHECKPOINT_TRANSACTION_OPTIONS);
  } catch {
    /* best effort */
  }
}

type RequeueOutcome = { kind: "REQUEUED" } | { kind: "EXHAUSTED" } | { kind: "OWNERSHIP_LOST"; reason: string } | { kind: "UNRESOLVED" } | { kind: "OPERATOR"; reason: string };

/**
 * Ends an episode that spent its per-episode allowance: ONE fenced transaction (job -> checkpoint) that sets the inter-episode backoff (30 s doubling per completed
 * episode, max 30 min) in nextPublishAt and returns the job to QUEUED (lockedBy / claimedAt / startedAt untouched, so it stays checkpoint-managed and the next claim
 * is strictly later). When the total / deadline limit is already reached it reports EXHAUSTED instead (the caller applies the terminal policy).
 */
async function requeueEpisode(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken): Promise<RequeueOutcome> {
  let last: unknown;
  for (let i = 0; i <= MAX_RESOLUTION_ATTEMPTS; i += 1) {
    try {
      return await deps.db.$transaction(async (tx): Promise<RequeueOutcome> => {
        const job = await lockJobForUpdate(tx, token.jobId);
        const lost = ownershipLostReason(job, token);
        if (lost) {
          // A re-run after a lost acknowledgement: already QUEUED with the same episode values means the original requeue committed.
          if (i > 0 && job && job.status === "QUEUED" && job.lockedBy === token.lockedBy && job.claimedAt?.getTime() === token.claimedAt.getTime()) return { kind: "REQUEUED" };
          return { kind: "OWNERSHIP_LOST", reason: lost };
        }
        const row = await lockCheckpointForUpdate(tx, token.jobId);
        const v = validatePending(row, job!.inputSnapshot);
        if (!v.ok) return { kind: "OPERATOR", reason: v.outcome.kind === "CHECKPOINT_STATE" ? v.outcome.reason : v.outcome.kind };
        const time = await readTimeFacts(tx, token.jobId);
        if (v.cp.publishAttempts >= APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS || time.deadlinePassed) return { kind: "EXHAUSTED" };
        const backoff = interEpisodeBackoffSeconds(Math.max(1, Math.floor(v.cp.publishAttempts / APPLICATION_MAX_PUBLISH_ATTEMPTS_PER_EPISODE)));
        await tx.$executeRaw`
          UPDATE "BriefAnalysisResultCheckpoint"
             SET "nextPublishAt" = ${NOW_SQL} + (${backoff}::int * interval '1 second'), "updatedAt" = ${NOW_SQL}
           WHERE "jobId" = ${token.jobId} AND "state" = 'PENDING_PUBLICATION'`;
        await tx.generationJob.update({ where: { id: token.jobId }, data: { status: "QUEUED" } });
        return { kind: "REQUEUED" };
      }, CHECKPOINT_TRANSACTION_OPTIONS);
    } catch (e) {
      last = e;
    }
  }
  void last;
  return { kind: "UNRESOLVED" };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The publication driver
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const PUBLICATION_EXHAUSTED_CODE = "BRIEF_ANALYSIS_PUBLICATION_EXHAUSTED";
const USAGE_INELIGIBLE_CODE = "BRIEF_ANALYSIS_USAGE_INELIGIBLE";

async function terminalFor(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, errorCode: string, message: string): Promise<ManagedRunOutcome> {
  const r = await terminalFailManagedJob(deps.db, token, { status: "FAILED", errorCode, errorMessage: message, checkpoint: "ABANDON_PENDING" });
  if (r.kind === "APPLIED") return { kind: "TERMINAL_FAILED", errorCode };
  if (r.kind === "OWNERSHIP_LOST") return { kind: "OWNERSHIP_LOST", reason: r.reason };
  if (r.kind === "REFUSED") return { kind: "OPERATOR_RESOLUTION", reason: r.reason };
  return { kind: "UNRESOLVED", reason: "TERMINAL_WRITE_OUTCOME_UNKNOWN" };
}

/**
 * Drives publication for ONE ownership episode. `baseline` = B (the durable counter when the episode began). Never calls a provider.
 */
export async function drivePublication(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, baseline: number): Promise<ManagedRunOutcome> {
  const job = await deps.db.generationJob.findUnique({ where: { id: token.jobId } });
  if (!job) return { kind: "OWNERSHIP_LOST", reason: "JOB_NOT_FOUND" };
  const quote = await deps.db.generationQuote.findUnique({ where: { id: job.quoteId } });
  if (!quote) return { kind: "OPERATOR_RESOLUTION", reason: "QUOTE_MISSING" };
  const ctx: PublishContext = { workspaceId: quote.workspaceId, courseId: job.courseId };

  let counter = baseline; // the durable publishAttempts value this episode last observed or produced
  let notDueWaits = 0;
  for (;;) {
    const acq = await acquirePublicationAttempt(deps, token, baseline, counter);
    switch (acq.kind) {
      case "ACQUIRED":
        break;
      case "OWNERSHIP_LOST":
        return { kind: "OWNERSHIP_LOST", reason: acq.reason };
      case "DEFERRED":
        return { kind: "DEFERRED", reason: "ATTEMPT_ACQUISITION_UNAVAILABLE" };
      case "UNRESOLVED":
        return { kind: "UNRESOLVED", reason: "ATTEMPT_ACQUISITION_OUTCOME_UNKNOWN" };
      case "INELIGIBLE":
        return terminalFor(deps, token, USAGE_INELIGIBLE_CODE, "The provider did not supply verifiable usage for this analysis, so it was not published or charged.");
      case "TOTAL_LIMIT":
      case "DEADLINE":
        return terminalFor(deps, token, PUBLICATION_EXHAUSTED_CODE, "The analysis result could not be published within the allowed attempts or time, so it was not charged.");
      case "EPISODE_LIMIT":
        return finishEpisode(deps, token);
      case "NOT_DUE":
        // After a failed attempt of THIS episode the retry delay is a database-clock due time; the process clock may be slightly ahead, so wait briefly (bounded) before
        // giving the episode up. A NOT_DUE at the very start of an episode (no attempt used yet) means the job should not have been claimed: end the episode.
        if (counter > baseline && notDueWaits < NOT_DUE_MAX_WAITS) {
          notDueWaits += 1;
          await deps.sleep(NOT_DUE_WAIT_MS);
          continue;
        }
        return finishEpisode(deps, token);
      case "CHECKPOINT_STATE":
        return { kind: "OPERATOR_RESOLUTION", reason: acq.reason };
      case "PROVENANCE_MISMATCH":
        return { kind: "OPERATOR_RESOLUTION", reason: "PROVENANCE_MISMATCH" };
      case "COUNTER_ANOMALY":
        return { kind: "OPERATOR_RESOLUTION", reason: "COUNTER_ANOMALY" };
    }
    counter = acq.attemptNumber;

    const attempt = await transact((flag) => publishOnce(deps, token, counter, ctx, flag));
    let result: PublishTxOutcome | undefined;
    let failureCode = "PUBLICATION_ATTEMPT_FAILED";
    if (attempt.status === "done") {
      result = attempt.value;
    } else if (attempt.status === "ambiguous") {
      let observed: PublishObservation | undefined;
      for (let i = 0; i < MAX_RESOLUTION_ATTEMPTS && !observed; i += 1) {
        try {
          observed = await observePublication(deps, token, ctx);
        } catch {
          /* a failed observation says nothing */
        }
      }
      if (!observed) return { kind: "UNRESOLVED", reason: "PUBLICATION_COMMIT_OUTCOME_UNKNOWN" };
      if (observed.kind === "PUBLISHED") return { kind: "PUBLISHED" }; // committed: NEVER repeated
      if (observed.kind === "OWNERSHIP_LOST") return { kind: "OWNERSHIP_LOST", reason: observed.reason };
      if (observed.kind === "ANOMALY") return { kind: "OPERATOR_RESOLUTION", reason: "PUBLICATION_STATE_ANOMALY" };
      failureCode = "PUBLICATION_COMMIT_ROLLED_BACK";
    } else {
      failureCode = "PUBLICATION_TRANSACTION_FAILED";
    }

    if (result) {
      switch (result.kind) {
        case "PUBLISHED":
          return { kind: "PUBLISHED" };
        case "OWNERSHIP_LOST":
          return { kind: "OWNERSHIP_LOST", reason: result.reason };
        case "INELIGIBLE":
          return terminalFor(deps, token, USAGE_INELIGIBLE_CODE, "The provider did not supply verifiable usage for this analysis, so it was not published or charged.");
        case "OPERATOR":
          return { kind: "OPERATOR_RESOLUTION", reason: result.reason };
        case "LEASE_LOST":
          failureCode = "PUBLICATION_LEASE_LOST";
          break;
      }
    }

    // The attempt failed and stays consumed. Intra-episode delay, or end the episode.
    const usedInEpisode = counter - baseline;
    if (usedInEpisode >= APPLICATION_MAX_PUBLISH_ATTEMPTS_PER_EPISODE) return finishEpisode(deps, token);
    const delay = intraEpisodeDelayMs(usedInEpisode);
    await recordAttemptFailure(deps, token, failureCode, delay);
    await deps.sleep(delay);
  }
}

async function finishEpisode(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken): Promise<ManagedRunOutcome> {
  const r = await requeueEpisode(deps, token);
  switch (r.kind) {
    case "REQUEUED":
      return { kind: "REQUEUED" };
    case "EXHAUSTED":
      return terminalFor(deps, token, PUBLICATION_EXHAUSTED_CODE, "The analysis result could not be published within the allowed attempts or time, so it was not charged.");
    case "OWNERSHIP_LOST":
      return { kind: "OWNERSHIP_LOST", reason: r.reason };
    case "OPERATOR":
      return { kind: "OPERATOR_RESOLUTION", reason: r.reason };
    case "UNRESOLVED":
      return { kind: "UNRESOLVED", reason: "REQUEUE_OUTCOME_UNKNOWN" };
  }
}
