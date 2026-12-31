import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { StorageAdapter } from "../../lib/storage/StorageAdapter";

/**
 * UX-3C.5A.4B.5.2 (F45) - OUTCOME-AWARE CLEANUP of a file that a generation job wrote to storage BEFORE its publication transaction (voice audio, video).
 *
 * THE DEFECT THIS CLOSES. generation.worker.ts used to delete `storedAudioKey` / `storedVideoKey` in its catch block BEFORE the fenced failure transaction, for ANY error thrown
 * by the publication ("success") transaction. A thrown error is not proof of rollback: if the transaction COMMITTED and only its acknowledgement was lost, the committed
 * Artifact + AudioVersion / VideoVersion row then pointed at a deleted file, and the fenced failure update (which correctly matches nothing) could not repair it.
 *
 * STORAGE KEY OWNERSHIP (evidence, not assumption). Keys are produced by StorageAdapter.put / putFile (LocalFilesystemStorageAdapter.buildStorageKey: `randomUUID()` + a sanitised
 * extension): a fresh random key per call, never derived from content, job or user input. For voice / video the key exists ONLY in the memory of the execution that wrote it until the
 * publication transaction inserts the Artifact row (`Artifact.storageKey` is the only persistent holder of a key and is NOT unique-constrained), so no other attempt can know it, adopt
 * it or legitimately reuse it. Because the column is not unique and other writers also create Artifact rows, deletion still REQUIRES a successful read proving that no Artifact
 * references the key (this also covers a shared or reused key).
 *
 * THE RULE. A file is deleted only when ALL of these hold (otherwise it is PRESERVED and one bounded diagnostic is logged; no sweeper is introduced):
 *   1. It was written by THIS execution of THIS job (the caller passes only its own `storedAudioKey` / `storedVideoKey`).
 *   2. The publication transaction is established NOT to have committed any reference to it:
 *        - the body wrote nothing (ownership was lost at the body's FIRST statement, which returned normally), or
 *        - the body never started / threw (a thrown body is rolled back: COMMIT is never issued), or
 *        - the body completed or was cut off mid-way (ambiguous) AND the job's fenced failure transaction then CLAIMED the job (it was still RUNNING and owned, so the publication
 *          transaction, whose first write sets SUCCEEDED, cannot have committed).
 *      A failure fence that lost ownership or errored never proves this after an ambiguous publication: the file is preserved.
 *   3. The fenced failure handling has already finished (this function is called AFTER it) - cleanup is never the first thing a catch block does.
 *   4. A verification read found NO Artifact row (of any type or workspace) with this storage key. A failed read is NOT proof of absence: the file is preserved.
 * A failed storage delete is logged and never rethrown: it changes neither the terminal job outcome nor any settlement (this module touches no job, balance or ledger row).
 */

/** Where the publication ("success") transaction of this execution stands, as observed by the worker. */
export type PublicationPhase = "NOT_ENTERED" | "IN_BODY" | "BODY_THREW" | "BODY_COMPLETED";
/** What the publication body reported when it returned normally. */
export type BodyResult = "NONE" | "NO_WRITES_OWNERSHIP_LOST" | "WROTE";
/** The outcome of the job's ownership-fenced failure transaction (run BEFORE any cleanup). */
export type FailureFence = "NOT_RUN" | "CLAIMED" | "OWNERSHIP_LOST" | "UNCONFIRMED";

export type PreserveReason =
  | "PUBLICATION_OUTCOME_AMBIGUOUS"
  | "OWNERSHIP_LOST_OUTCOME_UNPROVEN"
  | "FAILURE_FENCE_UNCONFIRMED"
  | "ARTIFACT_REFERENCE_FOUND"
  | "VERIFICATION_FAILED";

export type CleanupBasis = "NO_PUBLICATION_WRITES" | "PUBLICATION_ROLLED_BACK" | "FAILURE_FENCE_CLAIMED";

export type CleanupVerdict = { action: "VERIFY_THEN_DELETE"; basis: CleanupBasis } | { action: "PRESERVE"; reason: PreserveReason };

export type CleanupResult = "DELETED" | "DELETE_FAILED" | "PRESERVED";

export interface CleanupFacts {
  phase: PublicationPhase;
  bodyResult: BodyResult;
  fence: FailureFence;
}

/** Pure decision (no I/O): whether this execution's file may even be considered for deletion. */
export function decideOrphanCleanup(f: CleanupFacts): CleanupVerdict {
  // The body returned normally having written NOTHING (the ownership fence is its first statement): no reference can exist whatever happens to the commit afterwards.
  if (f.bodyResult === "NO_WRITES_OWNERSHIP_LOST") return { action: "VERIFY_THEN_DELETE", basis: "NO_PUBLICATION_WRITES" };

  // Every other path runs after the fenced failure handling. If that handling errored or never ran, the job state is unknown: keep the file.
  if (f.fence === "UNCONFIRMED" || f.fence === "NOT_RUN") return { action: "PRESERVE", reason: "FAILURE_FENCE_UNCONFIRMED" };

  // The publication body never started or threw: a thrown body is rolled back, COMMIT is never issued - certain, independent of what the fence found.
  if (f.phase === "NOT_ENTERED" || f.phase === "BODY_THREW") return { action: "VERIFY_THEN_DELETE", basis: "PUBLICATION_ROLLED_BACK" };

  // The body completed, or was cut off mid-way: the COMMIT may or may not have happened. Only a fence that CLAIMED the job proves it did not.
  if (f.fence === "CLAIMED") return { action: "VERIFY_THEN_DELETE", basis: "FAILURE_FENCE_CLAIMED" };
  if (f.fence === "OWNERSHIP_LOST") return { action: "PRESERVE", reason: "OWNERSHIP_LOST_OUTCOME_UNPROVEN" };
  return { action: "PRESERVE", reason: "PUBLICATION_OUTCOME_AMBIGUOUS" };
}

/** A short, non-reversible reference for logs: raw storage keys (they carry a file extension) are never logged. */
export function storageRef(storageKey: string): string {
  return `sha256:${createHash("sha256").update(storageKey).digest("hex").slice(0, 12)}`;
}

/** Error class tag only: driver / storage error text (which may carry paths or connection details) is never logged. */
export function errorTag(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown } | null;
  return `${typeof e?.name === "string" ? e.name : "Error"}${typeof e?.code === "string" ? `/${e.code}` : ""}`;
}

export interface CleanupDeps {
  db: Pick<PrismaClient, "artifact">;
  storage: Pick<StorageAdapter, "delete">;
}

export interface CleanupSubject {
  /** Log context only (fixed vocabulary): never a key, a payload or a credential. */
  context: string;
  jobId?: string;
  stage?: string;
  storageKey: string;
}

/**
 * Verification read, then delete. Never throws. Used by the verdict-driven job cleanup below and, directly, by adjacent paths that already know the file is unreferenced unless a
 * commit happened (slide render uploads).
 */
export async function deleteStorageKeyIfUnreferenced(deps: CleanupDeps, subject: CleanupSubject): Promise<CleanupResult> {
  const ref = storageRef(subject.storageKey);
  const where = { context: subject.context, jobId: subject.jobId, stage: subject.stage, storageRef: ref };
  try {
    const referenced = await deps.db.artifact.findFirst({ where: { storageKey: subject.storageKey }, select: { id: true } });
    if (referenced) {
      console.warn("[storage-cleanup] file PRESERVED: a committed Artifact references it", { ...where, reason: "ARTIFACT_REFERENCE_FOUND" as PreserveReason });
      return "PRESERVED";
    }
  } catch (err) {
    console.warn("[storage-cleanup] file PRESERVED: the verification read failed, absence of a reference is unproven", { ...where, reason: "VERIFICATION_FAILED" as PreserveReason, error: errorTag(err) });
    return "PRESERVED";
  }
  try {
    await deps.storage.delete(subject.storageKey);
  } catch (err) {
    console.error("[storage-cleanup] cleanup FAILED: the unreferenced file remains", { ...where, error: errorTag(err) });
    return "DELETE_FAILED";
  }
  console.info("[storage-cleanup] unreferenced file removed", where);
  return "DELETED";
}

/** Applies a verdict to one file written by this execution. Never throws; touches no job, balance or ledger row. */
export async function cleanUpOrphanedStageFile(deps: CleanupDeps, subject: CleanupSubject, verdict: CleanupVerdict): Promise<CleanupResult> {
  if (verdict.action === "PRESERVE") {
    console.warn("[storage-cleanup] file PRESERVED: it is not proven safe to delete", {
      context: subject.context,
      jobId: subject.jobId,
      stage: subject.stage,
      storageRef: storageRef(subject.storageKey),
      reason: verdict.reason,
    });
    return "PRESERVED";
  }
  return deleteStorageKeyIfUnreferenced(deps, subject);
}

/**
 * UX-3C.5A.4B.5.2-Fix1. Decision for paths that have NO ownership fence to consult (slide-deck PPTX render, Slide Plan render): the only evidence of the publication outcome is where
 * the transaction stood when it errored.
 *   - NOT_ENTERED (the transaction never started its body) and BODY_THREW (the body threw, so COMMIT was never issued) => nothing was committed: VERIFY_THEN_DELETE.
 *   - BODY_COMPLETED / IN_BODY => the COMMIT may have happened with only its acknowledgement lost, or may still be in flight. A verification read that finds no row is NOT proof
 *     (the commit may not be visible yet), so the file is PRESERVED.
 */
export function decideUnfencedOrphanCleanup(phase: PublicationPhase): CleanupVerdict {
  if (phase === "NOT_ENTERED" || phase === "BODY_THREW") return { action: "VERIFY_THEN_DELETE", basis: "PUBLICATION_ROLLED_BACK" };
  return { action: "PRESERVE", reason: "PUBLICATION_OUTCOME_AMBIGUOUS" };
}

/**
 * Cleanup after a publication transaction ERRORED, for fence-less paths. Guaranteed never to throw (a diagnostic or cleanup failure must never replace the caller's original error
 * or change its result).
 */
export async function cleanUpAfterUnfencedPublicationError(deps: CleanupDeps, subject: CleanupSubject, phase: PublicationPhase): Promise<CleanupResult> {
  try {
    return await cleanUpOrphanedStageFile(deps, subject, decideUnfencedOrphanCleanup(phase));
  } catch {
    return "PRESERVED";
  }
}

/** Cleanup of a key that THIS request allocated but that a COMMITTED transaction (it returned normally) did not reference (e.g. it returned an equivalent concurrent result). Never throws. */
export async function cleanUpUnreferencedAfterCommit(deps: CleanupDeps, subject: CleanupSubject): Promise<CleanupResult> {
  try {
    return await deleteStorageKeyIfUnreferenced(deps, subject);
  } catch {
    return "PRESERVED";
  }
}
