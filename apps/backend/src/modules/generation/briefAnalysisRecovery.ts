import { Prisma } from "@prisma/client";
import type { GenerationJob, PrismaClient } from "@prisma/client";
import {
  APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS,
  BRIEF_ANALYSIS_STAGE,
  CHECKPOINT_TRANSACTION_OPTIONS,
  RECOVERY_DEADLINE_HOURS,
  computeInputSnapshotSha256,
  requirePublicationEligibility,
  validateCheckpointRow,
} from "./briefAnalysisCheckpoint";
import { ManagedRefusal, applyTerminalFailureInTx, lockCheckpointForUpdate, lockJobForUpdate } from "./briefAnalysisDurable";
import { isEpisodeOwner } from "./briefAnalysisOwnership";

/**
 * UX-3C.5A.4A.P2.2 - CHECKPOINT-AWARE stale-job recovery for brief_analysis. Runs BEFORE the generic stale RUNNING failure handling and stays active whatever the
 * execution gate says. It never calls a provider and never repeats provider work.
 *
 * ONE READ COMMITTED transaction, lock order job -> checkpoint (the job row lock is also what fences any late persistence by the stale episode: its
 * persistence / publication / failure writes compare the exact episode under that same lock):
 *   A. managed job, NO durable checkpoint      -> the unavoidable crash window: WORKER_ABANDONED, exactly one RELEASE, no charge, no provider call.
 *   B. valid PENDING_PUBLICATION checkpoint    -> usage ineligible: P-D1 terminal policy; 20 attempts used or 24 h deadline passed: terminal exhaustion policy;
 *                                                  otherwise REQUEUED for PUBLICATION ONLY (status QUEUED; lockedBy / claimedAt / startedAt untouched so it stays
 *                                                  managed, startedAt survives and the next claim is strictly later; nextPublishAt keeps the due time / backoff).
 *   C. PUBLISHED checkpoint on a RUNNING job    -> REFUSED (inconsistent durable state; publication is atomic so this cannot arise from this code).
 *   D. ABANDONED checkpoint on a RUNNING job    -> REFUSED (same reasoning).
 *   E. corrupt / unsupported / provenance-inconsistent checkpoint -> REFUSED: operator resolution. NO automatic abandonment, NO automatic release.
 * A job that is not checkpoint-managed (no episode owner marker and no checkpoint) is reported NOT_MANAGED and handled by the unchanged generic path.
 * A refusal rolls the transaction back: the job stays RUNNING with its reservation until an operator acts.
 */
export type BriefAnalysisRecoveryResult =
  | { kind: "NOT_MANAGED" }
  | { kind: "RECOVERED"; action: "WORKER_ABANDONED" | "REQUEUED_FOR_PUBLICATION" | "TERMINAL_USAGE_INELIGIBLE" | "TERMINAL_PUBLICATION_EXHAUSTED" }
  | { kind: "SKIPPED" }
  | { kind: "REFUSED"; reason: string };

const NOW_SQL = Prisma.sql`date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')`;

export async function recoverStaleBriefAnalysis(
  db: Pick<PrismaClient, "$transaction" | "briefAnalysisResultCheckpoint">,
  candidate: Pick<GenerationJob, "id" | "stage" | "lockedBy" | "claimedAt">,
  staleThreshold: Date,
): Promise<BriefAnalysisRecoveryResult> {
  if (candidate.stage !== BRIEF_ANALYSIS_STAGE) return { kind: "NOT_MANAGED" };
  // A job whose current owner is NOT a checkpoint episode can only own a checkpoint if an earlier managed episode created one (the managed persistence fence
  // requires the episode marker). With no checkpoint it is a plain legacy job: leave it to the unchanged generic path without taking any new lock or transaction.
  if (!isEpisodeOwner(candidate.lockedBy) && (await db.briefAnalysisResultCheckpoint.count({ where: { jobId: candidate.id } })) === 0) return { kind: "NOT_MANAGED" };
  try {
    return await db.$transaction(async (tx): Promise<BriefAnalysisRecoveryResult> => {
      const job = await lockJobForUpdate(tx, candidate.id); // (1) job row
      if (!job || job.stage !== BRIEF_ANALYSIS_STAGE || job.status !== "RUNNING") return { kind: "SKIPPED" };
      // The candidate may have been re-claimed (or already recovered) since the sweep's read: act only on the very episode that was observed stale.
      if (job.lockedBy !== candidate.lockedBy || job.claimedAt?.getTime() !== candidate.claimedAt?.getTime()) return { kind: "SKIPPED" };
      if (!(job.claimedAt instanceof Date) || job.claimedAt.getTime() >= staleThreshold.getTime()) return { kind: "SKIPPED" };

      const row = await lockCheckpointForUpdate(tx, candidate.id); // (2) checkpoint row
      if (!row && !isEpisodeOwner(job.lockedBy)) return { kind: "NOT_MANAGED" };

      if (!row) {
        // A. No durable checkpoint after the owning episode went stale. Fenced by the job lock: a late persistence by that episode is now impossible.
        await applyTerminalFailureInTx(tx, job, {
          status: "FAILED",
          errorCode: "WORKER_ABANDONED",
          errorMessage: "This generation was abandoned by the worker process that claimed it and no durable result existed to publish.",
          checkpoint: "NONE_EXPECTED",
        });
        return { kind: "RECOVERED", action: "WORKER_ABANDONED" };
      }

      const v = validateCheckpointRow(row);
      if (v.kind === "VALID_TERMINAL") return { kind: "REFUSED", reason: `CHECKPOINT_${v.state}_ON_RUNNING_JOB` }; // C / D
      if (v.kind === "UNSUPPORTED_SCHEMA_VERSION") return { kind: "REFUSED", reason: "UNSUPPORTED_SCHEMA_VERSION" }; // E
      if (v.kind === "CORRUPT") return { kind: "REFUSED", reason: `CORRUPT_${v.code}` }; // E

      const cp = v.checkpoint; // B
      let provenanceOk = false;
      try {
        provenanceOk = computeInputSnapshotSha256(job.inputSnapshot) === cp.inputSnapshotSha256;
      } catch {
        provenanceOk = false;
      }
      if (!provenanceOk) return { kind: "REFUSED", reason: "PROVENANCE_MISMATCH" }; // E

      if (!requirePublicationEligibility(cp).eligible) {
        await applyTerminalFailureInTx(tx, job, {
          status: "FAILED",
          errorCode: "BRIEF_ANALYSIS_USAGE_INELIGIBLE",
          errorMessage: "The provider did not supply verifiable usage for this analysis, so it was not published or charged.",
          checkpoint: "ABANDON_PENDING",
        });
        return { kind: "RECOVERED", action: "TERMINAL_USAGE_INELIGIBLE" };
      }

      const facts = await tx.$queryRaw<Array<{ deadlinePassed: boolean }>>`
        SELECT ("createdAt" + (${RECOVERY_DEADLINE_HOURS}::int * interval '1 hour') < ${NOW_SQL}) AS "deadlinePassed" FROM "BriefAnalysisResultCheckpoint" WHERE "jobId" = ${candidate.id}`;
      if (cp.publishAttempts >= APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS || facts[0]?.deadlinePassed === true) {
        await applyTerminalFailureInTx(tx, job, {
          status: "FAILED",
          errorCode: "BRIEF_ANALYSIS_PUBLICATION_EXHAUSTED",
          errorMessage: "The analysis result could not be published within the allowed attempts or time, so it was not charged.",
          checkpoint: "ABANDON_PENDING",
        });
        return { kind: "RECOVERED", action: "TERMINAL_PUBLICATION_EXHAUSTED" };
      }

      // Publication-only requeue. The attempt counter, lease / due time and startedAt are NOT touched: a crashed attempt stays consumed.
      await tx.generationJob.update({ where: { id: candidate.id }, data: { status: "QUEUED" } });
      return { kind: "RECOVERED", action: "REQUEUED_FOR_PUBLICATION" };
    }, CHECKPOINT_TRANSACTION_OPTIONS);
  } catch (e) {
    if (e instanceof ManagedRefusal) return { kind: "REFUSED", reason: e.reason };
    throw e;
  }
}
