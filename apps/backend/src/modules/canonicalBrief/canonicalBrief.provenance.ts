import type { Prisma } from "@prisma/client";
import { canonicalSeedProvenanceSchema } from "@ai-course-builder/shared";
import { readBriefAnalysisActivity } from "./canonicalBrief.lifecycle";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4A.2b - READ-ONLY provenance resolver and basis observation. INTERNAL: nothing here is exposed on a public route (the Freshness route is NOT activated), and the resolved
 * job identifier must never be copied into a public response.
 *
 * Evidence used (existing durable columns only, no schema change, nothing inferred from timestamps): GenerationJob.targetType / targetId / courseId / stage / status / inputSnapshot
 * (the immutable quote snapshot copied at job creation: inputSnapshot.stageInput.basisBriefVersionId). A canonical version is attributed to a producing job ONLY when exactly one job
 * claims it and every check below agrees; anything else resolves to UNKNOWN with a reason - never a guess. Research-adopted versions have no producing job, so they resolve to
 * UNKNOWN (NO_PRODUCING_JOB), never to a fabricated job.
 */
export type ProvenanceUnknownReason =
  | "NO_PRODUCING_JOB" // no GenerationJob targets this version (research adoption, legacy rows)
  | "AMBIGUOUS_PRODUCING_JOBS" // more than one job targets this version
  | "EVIDENCE_CONFLICT" // exactly one job targets it but its course / stage / status / recorded basis disagrees with the version
  | "MALFORMED_EVIDENCE"; // the job (or the version) lacks a readable recorded intake basis

export type CanonicalBriefProvenance =
  | { status: "VERIFIED"; jobId: string; basisBriefVersionId: string; /** Number of verified manual_fork links followed to reach the producing analysis (0 = this version itself was analysis-generated). */ manualForkDepth?: number }
  | { status: "UNKNOWN"; reason: ProvenanceUnknownReason };

export const BRIEF_ANALYSIS_TARGET_TYPE = "CanonicalBriefVersion";

function recordedBasis(inputSnapshot: unknown): string | null {
  if (typeof inputSnapshot !== "object" || inputSnapshot === null || Array.isArray(inputSnapshot)) return null;
  const stageInput = (inputSnapshot as { stageInput?: unknown }).stageInput;
  if (typeof stageInput !== "object" || stageInput === null || Array.isArray(stageInput)) return null;
  const id = (stageInput as { basisBriefVersionId?: unknown }).basisBriefVersionId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** Bounded ancestry walk: a manual-fork chain longer than this is treated as unverifiable (fail closed), never followed indefinitely. */
export const MAX_MANUAL_FORK_DEPTH = 25;

type ProvenanceTx = Pick<Tx, "generationJob" | "courseBriefVersion"> & { canonicalBriefVersion?: Pick<Tx["canonicalBriefVersion"], "findUnique"> };

/**
 * UX-3C.5CD.FIX1 (F2). A version with a producing analysis job resolves exactly as before. A version WITHOUT one is verified through its OWN seed provenance ONLY when it is a manual fork:
 * each link must (1) carry a parsable `seedProvenanceJson` with source "manual_fork" and a named predecessor, (2) point to an existing row of the SAME course with a LOWER version number
 * that was confirmed, and (3) record the SAME intake basis as the version forked from it (a manual edit never changes the basis). The walk follows the chain iteratively (bounded depth,
 * cycle-safe) to the first version with a verified producing job; that analysis's evidence is the manual fork's evidence. Nothing is fabricated: any missing, unparsable, cross-course,
 * non-decreasing, basis-mismatched, cyclic, over-deep or ambiguous link fails closed to UNKNOWN with the matching reason. An analysis-generated version without a job stays UNKNOWN.
 */
export async function resolveCanonicalBriefProvenance(
  tx: ProvenanceTx,
  canonical: { id: string; courseId: string; basisBriefVersionId: string | null },
): Promise<CanonicalBriefProvenance> {
  let current = canonical;
  const visited = new Set<string>([canonical.id]);
  for (let depth = 0; depth <= MAX_MANUAL_FORK_DEPTH; depth += 1) {
    const direct = await resolveProducingJob(tx, current);
    if (direct.status === "VERIFIED") return depth === 0 ? direct : { ...direct, manualForkDepth: depth };
    if (direct.reason !== "NO_PRODUCING_JOB" || !tx.canonicalBriefVersion) return direct;
    const row = await tx.canonicalBriefVersion.findUnique({ where: { id: current.id } });
    if (!row || row.courseId !== canonical.courseId) return { status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" };
    const raw = (row as { seedProvenanceJson?: unknown }).seedProvenanceJson;
    if (raw === null || raw === undefined) return direct; // no recorded provenance: stays "not recorded"
    const parsed = canonicalSeedProvenanceSchema.safeParse(raw);
    if (!parsed.success) return { status: "UNKNOWN", reason: "MALFORMED_EVIDENCE" };
    if (parsed.data.source !== "manual_fork") return direct; // analysis-generated but no job: nothing to follow
    const predecessorId = parsed.data.predecessor?.id;
    if (!predecessorId) return { status: "UNKNOWN", reason: "MALFORMED_EVIDENCE" };
    if (visited.has(predecessorId)) return { status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" }; // cycle
    const predecessor = await tx.canonicalBriefVersion.findUnique({ where: { id: predecessorId } });
    if (!predecessor || predecessor.courseId !== canonical.courseId || predecessor.version >= row.version || predecessor.confirmedAt === null) {
      return { status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" };
    }
    if (predecessor.basisBriefVersionId === null || row.basisBriefVersionId === null) return { status: "UNKNOWN", reason: "MALFORMED_EVIDENCE" };
    if (predecessor.basisBriefVersionId !== row.basisBriefVersionId) return { status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" };
    visited.add(predecessor.id);
    current = { id: predecessor.id, courseId: predecessor.courseId, basisBriefVersionId: predecessor.basisBriefVersionId };
  }
  return { status: "UNKNOWN", reason: "MALFORMED_EVIDENCE" }; // over-deep chain
}

async function resolveProducingJob(
  tx: Pick<Tx, "generationJob" | "courseBriefVersion">,
  canonical: { id: string; courseId: string; basisBriefVersionId: string | null },
): Promise<CanonicalBriefProvenance> {
  const candidates = await tx.generationJob.findMany({ where: { targetType: BRIEF_ANALYSIS_TARGET_TYPE, targetId: canonical.id } });
  if (candidates.length === 0) return { status: "UNKNOWN", reason: "NO_PRODUCING_JOB" };
  if (candidates.length > 1) return { status: "UNKNOWN", reason: "AMBIGUOUS_PRODUCING_JOBS" };

  const job = candidates[0]!;
  if (job.courseId !== canonical.courseId || job.stage !== "brief_analysis" || job.status !== "SUCCEEDED") {
    return { status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" };
  }
  const jobBasis = recordedBasis(job.inputSnapshot);
  if (jobBasis === null || canonical.basisBriefVersionId === null) return { status: "UNKNOWN", reason: "MALFORMED_EVIDENCE" };
  if (jobBasis !== canonical.basisBriefVersionId) return { status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" };

  const snapshot = await tx.courseBriefVersion.findUnique({ where: { id: jobBasis } });
  if (!snapshot || snapshot.courseId !== canonical.courseId) return { status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" };
  return { status: "VERIFIED", jobId: job.id, basisBriefVersionId: jobBasis };
}

/** Internal, un-interpreted observations that a future Freshness contract maps to public reason codes. Deliberately contains no public wording and exposes no precedence. */
export interface CanonicalBasisObservation {
  latestIntakeSnapshotId: string | null;
  currentCanonical: { id: string; version: number; basisBriefVersionId: string | null } | null;
  newerCanonicalDraft: { id: string; version: number } | null;
  activeAnalysisJobs: number;
  pendingCheckpoints: number;
  currentCanonicalProvenance: CanonicalBriefProvenance | null;
}

/** Reads everything above from ONE transaction client; the caller chooses the isolation (the future Freshness route needs a single REPEATABLE READ snapshot - not opened here). */
export async function observeCanonicalBasis(tx: Tx, courseId: string): Promise<CanonicalBasisObservation> {
  const latestSnapshot = await tx.courseBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
  const current = await tx.canonicalBriefVersion.findFirst({ where: { courseId, status: { in: ["APPROVED", "WAIVED"] } }, orderBy: { version: "desc" } });
  const draft = current
    ? await tx.canonicalBriefVersion.findFirst({ where: { courseId, status: "IN_REVIEW", version: { gt: current.version } }, orderBy: { version: "desc" } })
    : await tx.canonicalBriefVersion.findFirst({ where: { courseId, status: "IN_REVIEW" }, orderBy: { version: "desc" } });
  const activity = await readBriefAnalysisActivity(tx, courseId);
  return {
    latestIntakeSnapshotId: latestSnapshot?.id ?? null,
    currentCanonical: current ? { id: current.id, version: current.version, basisBriefVersionId: current.basisBriefVersionId } : null,
    newerCanonicalDraft: draft ? { id: draft.id, version: draft.version } : null,
    activeAnalysisJobs: activity.activeJobs,
    pendingCheckpoints: activity.pendingCheckpoints,
    currentCanonicalProvenance: current ? await resolveCanonicalBriefProvenance(tx, current) : null,
  };
}
