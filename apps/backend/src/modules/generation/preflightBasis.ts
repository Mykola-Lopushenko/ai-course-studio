import type { GenerationJob, Prisma, PrismaClient } from "@prisma/client";
import { withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import type { BasisVerdict } from "../lifecycle/completionClassification";
import { classifyAcceptedBasis } from "../lifecycle/scriptEditClassification";
import { DEPENDENT_COMPLETION_STAGES, runCourseFirstCompletion, type CompletionRetryDeps } from "./completionConsistency";
import { HOLD_REASON_CODES, holdData, persistHoldFenced, type HoldPersistDeps, type HoldPersistOutcome, type HoldWrite } from "./operatorHold";

/**
 * UX-3C.5A.4B.5.6 (F47 / D69). PRE-PROVIDER BASIS PREFLIGHT for the dependent stages script, slides, voice and video.
 *
 * Today the accepted dependency snapshot is revalidated only at COMPLETION. A job whose basis was superseded while it waited in the queue still paid for a provider / renderer call whose
 * result is then published born-STALE. This preflight runs ONCE, right after the job is claimed and BEFORE any provider, renderer, storage or other expensive step.
 *
 * It is a SHORT, READ-ONLY Course-first transaction (Course FOR NO KEY UPDATE - the same lock completion takes - then plain reads; no job row lock, no write). It reuses
 * classifyDependentBasis, which verifies the ORIGINAL acceptance evidence (quote, snapshot copy, single RESERVE ledger entry) BEFORE it consults the live course. Outcomes:
 *
 *   CURRENT                    -> PROCEED (the ordinary execution continues unchanged)
 *   SUPERSEDED / UNVERIFIABLE  -> REFUSE. The caller throws a typed FAILED_VALIDATION error into the ORDINARY fenced failure settlement (ownership fence first, then releaseFullReservation
 *                                 exactly once). The original evidence was confirmed by the classifier BEFORE these verdicts can be returned, so the release is safe; nothing is released
 *                                 merely because a validator refused. The provider is never called.
 *   CORRUPT / UNCONFIRMED      -> HOLD. The job moves to OPERATOR_HOLD through the existing ownership-fenced, idempotent persistHoldFenced; the reservation is PRESERVED.
 *   job no longer owned        -> OWNERSHIP_LOST: no provider call (stale recovery, cancellation or another execution already decided the job).
 *   any database / lock failure, or an unexpected error -> DEFERRED. No provider call, no settlement: the job stays RUNNING with its reservation intact and the existing protective stale
 *                                 recovery (recoverStaleDependentJobOutcome: fenced FAILED write, re-classification under the Course lock, hold-or-release) resolves it (Fix2C posture).
 *
 * slide_plan is NOT covered: it keeps its own pre-provider snapshot validation (SNAPSHOT_CHANGED). script_edit (D74) IS covered through classifyScriptEditBasis (scriptEditClassification.ts), which
 * reuses verifyOriginalAcceptanceEvidence and findScriptEditApplicationViolation; script_edit remains a proposal-only stage (no domain publication, no born-STALE form).
 *
 * Unavoidable race (documented): the basis can still change AFTER this check and before / during the provider call. That window is closed by the unchanged completion-time classification,
 * which publishes the paid result born-STALE and settles normally. No provider retry is added and no stale-recovery window is changed.
 */
export const PREFLIGHT_ERROR_CODES = {
  BASIS_SUPERSEDED: "PREFLIGHT_BASIS_SUPERSEDED",
  BASIS_UNVERIFIABLE: "PREFLIGHT_BASIS_UNVERIFIABLE",
} as const;

export const PREFLIGHT_REFUSAL_MESSAGE = "The course changed after this generation was accepted, so it was not started and the reserved credits were released. Request it again from the current version.";

export type PreflightOutcome =
  | { kind: "PROCEED" }
  | { kind: "REFUSE"; code: string; message: string }
  | { kind: "HELD"; hold: HoldPersistOutcome }
  | { kind: "OWNERSHIP_LOST" }
  | { kind: "DEFERRED" };

/** script, slides, voice, video (publishing stages) and script_edit (D74: proposal-only stage, covered by the SAME preflight outcome contract with its own base-script classifier). */
export const stagePreflightApplies = (stage: string): boolean => DEPENDENT_COMPLETION_STAGES.has(stage) || stage === "script_edit";

type PreflightJob = Pick<GenerationJob, "id" | "courseId" | "stage" | "quoteId" | "inputSnapshot" | "createdAt">;

export interface PreflightDeps {
  /** The Course-locked transaction runner (default: withCourseLockedTransaction). */
  lockedTransaction: typeof withCourseLockedTransaction;
  persistHold: typeof persistHoldFenced;
  holdDeps?: HoldPersistDeps;
  /** Test seam for the bounded Course-lock retry (sleep / random). */
  retry?: Partial<CompletionRetryDeps>;
}

const defaults: PreflightDeps = { lockedTransaction: withCourseLockedTransaction, persistHold: persistHoldFenced };

/** Never throws. A caller treats DEFERRED / OWNERSHIP_LOST / HELD as "do not execute". */
export async function preflightDependentBasis(
  db: PrismaClient,
  job: PreflightJob,
  workspaceId: string,
  ownedRunning: Prisma.GenerationJobWhereInput,
  overrides: Partial<PreflightDeps> = {},
): Promise<PreflightOutcome> {
  const deps = { ...defaults, ...overrides };
  if (!stagePreflightApplies(job.stage)) return { kind: "PROCEED" };
  let verdict: BasisVerdict | "OWNERSHIP_LOST" | "HELD_IN_TRANSACTION";
  // H17 (Fix3): the hold is written INSIDE the Course-locked transaction (Course -> job row, the order completion and recovery already use), so a hold and a quote / acceptance are serialized by the
  // Course lock exactly like every other hold writer. `decidedHold` is set BEFORE the write: if the transaction then fails with an unknown outcome (rollback or lost acknowledgement) the existing
  // ambiguous-outcome protocol (persistHoldFenced: job row only, fenced, idempotent) takes over; a failure BEFORE a hold was decided stays DEFERRED.
  let decidedHold: HoldWrite | null = null;
  try {
    // The SAME bounded Course-lock retry the completion transaction uses: only a CONFIRMED lock timeout (body never entered, nothing read) is retried, with sleeping between transactions
    // (no lock held). It never repeats a started body and never touches the provider.
    verdict = await runCourseFirstCompletion(
      workspaceId,
      job.courseId,
      async (tx, course) => {
        // Read-only ownership check under the Course lock: a job cancelled, recovered or taken over since the claim must not start an expensive step.
        if ((await tx.generationJob.count({ where: ownedRunning })) === 0) return "OWNERSHIP_LOST" as const;
        const v = await classifyAcceptedBasis(tx, job, course);
        if (v.kind === "CORRUPT" || v.kind === "UNCONFIRMED") {
          decidedHold = { code: v.kind === "CORRUPT" ? HOLD_REASON_CODES.EVIDENCE_CORRUPT : HOLD_REASON_CODES.EVIDENCE_UNCONFIRMED };
          const r = await tx.generationJob.updateMany({ where: ownedRunning, data: holdData(decidedHold) });
          return r.count === 1 ? ("HELD_IN_TRANSACTION" as const) : ("OWNERSHIP_LOST" as const);
        }
        return v;
      },
      { lockedTransaction: ((_unused: unknown, w: string, c: string, fn: never) => deps.lockedTransaction(db, w, c, fn)) as never, ...deps.retry },
    );
  } catch {
    // A hold was already decided: the write may have committed (lost acknowledgement), rolled back, or never run -> the fenced, idempotent protocol decides (never a release).
    if (decidedHold) return { kind: "HELD", hold: await deps.persistHold(db, job.id, ownedRunning, decidedHold, deps.holdDeps) };
    // Operational or unexpected failure: it proves nothing about the evidence, so nothing is released or held. (Error text is never logged: it may carry connection details.)
    return { kind: "DEFERRED" };
  }
  if (verdict === "OWNERSHIP_LOST") return { kind: "OWNERSHIP_LOST" };
  if (verdict === "HELD_IN_TRANSACTION") return { kind: "HELD", hold: "HELD" };
  switch (verdict.kind) {
    case "CURRENT":
      return { kind: "PROCEED" };
    case "SUPERSEDED":
      return { kind: "REFUSE", code: PREFLIGHT_ERROR_CODES.BASIS_SUPERSEDED, message: PREFLIGHT_REFUSAL_MESSAGE };
    case "UNVERIFIABLE":
      return { kind: "REFUSE", code: PREFLIGHT_ERROR_CODES.BASIS_UNVERIFIABLE, message: PREFLIGHT_REFUSAL_MESSAGE };
    case "CORRUPT":
    case "UNCONFIRMED":
      // Unreachable: both are written inside the Course-locked transaction above. Defensive only: never proceed, never release.
      return { kind: "DEFERRED" };
  }
}
