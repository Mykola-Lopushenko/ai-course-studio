import { Prisma } from "@prisma/client";
import {
  CANONICAL_BRIEF_FRESHNESS_REASON_ORDER,
  canonicalBriefFreshnessSchema,
  deriveCanonicalBriefFreshnessStatus,
  projectSnapshotData,
  type CanonicalBriefFreshness,
  type CanonicalBriefFreshnessReason,
  type CanonicalBriefProvenanceUnknownReason,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { observeIntake } from "../courses/courses.intakeProjection";
import type { IntakeTransactionRunner } from "../courses/courses.intakeLock";
import { observeCanonicalBasis, type CanonicalBriefProvenance, type ProvenanceUnknownReason } from "./canonicalBrief.provenance";

/**
 * UX-3C.5A.4A.2b-Fix1. GET /api/courses/:courseId/canonical-brief/freshness - ADVISORY, READ-ONLY. One REPEATABLE READ transaction (a single PostgreSQL snapshot for every read below), no row
 * lock, no write, no provider request. Archived courses stay readable. No GenerationJob / checkpoint identifier and no raw provider data leaves this module.
 *
 * Everything is derived from existing durable evidence by the pure function evaluateCanonicalBriefFreshness; this wrapper only gathers the evidence coherently.
 */

/** Exact mapping of the internal provenance failure reason to the public category. */
export const PROVENANCE_PUBLIC_REASON: Readonly<Record<ProvenanceUnknownReason, CanonicalBriefProvenanceUnknownReason>> = {
  NO_PRODUCING_JOB: "NOT_RECORDED", // no job claims this version (research adoption, legacy rows)
  AMBIGUOUS_PRODUCING_JOBS: "AMBIGUOUS", // more than one job claims it
  EVIDENCE_CONFLICT: "INCONSISTENT", // one job claims it but course/stage/status/basis/snapshot disagree
  MALFORMED_EVIDENCE: "INCONSISTENT", // the recorded basis evidence is missing or unreadable on the job or the version
};

/** How the canonical version's recorded intake basis relates to the course's latest snapshot. */
export type BasisRelation = "NONE" | "MISSING" | "INCOMPATIBLE" | "UNREADABLE" | "OLDER" | "CURRENT";

export interface FreshnessEvidence {
  intakeSync: "in_sync" | "diverged" | "no_snapshot" | "snapshot_unreadable" | "live_unreadable";
  canonical: { id: string; version: number; confirmedAt: Date | null } | null;
  basis: BasisRelation;
  activeAnalysisJobs: number;
  pendingCheckpoints: number;
  newerDraft: boolean;
  provenance: CanonicalBriefProvenance | null;
  checkedAt: Date;
}

export function evaluateCanonicalBriefFreshness(e: FreshnessEvidence): CanonicalBriefFreshness {
  const unreadable = e.intakeSync === "live_unreadable" || e.intakeSync === "snapshot_unreadable" || (e.canonical !== null && e.basis === "UNREADABLE");
  const found = new Set<CanonicalBriefFreshnessReason>();
  if (unreadable) found.add("INTAKE_UNREADABLE");
  if (e.canonical === null) found.add("NO_CANONICAL");
  if (!unreadable) {
    if (e.intakeSync === "no_snapshot" || e.intakeSync === "diverged" || (e.canonical !== null && (e.basis === "MISSING" || e.basis === "INCOMPATIBLE"))) {
      found.add("INTAKE_DIVERGED");
    }
    if (e.canonical !== null && e.basis === "OLDER") found.add("INTAKE_OUTDATED");
  }
  if (e.activeAnalysisJobs > 0) found.add("ANALYSIS_ACTIVE");
  if (e.pendingCheckpoints > 0) found.add("PUBLICATION_PENDING");
  if (e.canonical !== null && e.newerDraft) found.add("DRAFT_PENDING");
  const provenanceUnknown = e.canonical !== null && (e.provenance === null || e.provenance.status === "UNKNOWN");
  if (provenanceUnknown) found.add("PROVENANCE_UNKNOWN");

  const reasons = CANONICAL_BRIEF_FRESHNESS_REASON_ORDER.filter((r) => found.has(r));
  const provenance: CanonicalBriefFreshness["provenance"] =
    e.canonical !== null && e.provenance !== null && e.provenance.status === "VERIFIED"
      ? { status: "VERIFIED", unknownReason: null }
      : { status: "UNKNOWN", unknownReason: e.provenance !== null && e.provenance.status === "UNKNOWN" ? PROVENANCE_PUBLIC_REASON[e.provenance.reason] : "NOT_RECORDED" };

  return {
    schemaVersion: 1,
    status: deriveCanonicalBriefFreshnessStatus(reasons),
    checkedAt: e.checkedAt.toISOString(),
    currentCanonical: e.canonical
      ? { id: e.canonical.id, version: e.canonical.version, confirmedAt: e.canonical.confirmedAt ? e.canonical.confirmedAt.toISOString() : null }
      : null,
    reasons,
    provenance,
    analysis: { activeJobCount: e.activeAnalysisJobs, publicationPending: e.pendingCheckpoints > 0 },
    anomalies: e.activeAnalysisJobs > 1 ? ["MULTIPLE_ACTIVE_ANALYSIS_JOBS"] : [],
  };
}

export interface FreshnessTestHooks {
  /** Inside the transaction, after the Course row was read and before any other evidence is read. */
  afterCourseRead?: () => Promise<void>;
}

export async function getCanonicalBriefFreshness(
  workspaceId: string,
  courseId: string,
  opts: { db?: IntakeTransactionRunner; now?: () => Date; hooks?: FreshnessTestHooks } = {},
): Promise<CanonicalBriefFreshness> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? (() => new Date());
  const evidence = await db.$transaction(
    async (tx): Promise<FreshnessEvidence> => {
      const course = await tx.course.findFirst({ where: { id: courseId, workspaceId } });
      if (!course) throw new HttpError(404, "Course not found");
      await opts.hooks?.afterCourseRead?.();
      if (course.intakeCompletedAt === null) {
        throw new CodedHttpError(409, "INTAKE_NOT_COMPLETED", "This course has not completed its intake yet.");
      }
      const latest = await tx.courseBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
      const intake = observeIntake(course, latest);
      const observed = await observeCanonicalBasis(tx, courseId);

      let canonical: FreshnessEvidence["canonical"] = null;
      let basis: BasisRelation = "NONE";
      if (observed.currentCanonical) {
        const row = await tx.canonicalBriefVersion.findUnique({ where: { id: observed.currentCanonical.id } });
        canonical = { id: observed.currentCanonical.id, version: observed.currentCanonical.version, confirmedAt: row?.confirmedAt ?? null };
        const basisId = observed.currentCanonical.basisBriefVersionId;
        if (!basisId) basis = "MISSING";
        else {
          const basisRow = await tx.courseBriefVersion.findUnique({ where: { id: basisId } });
          if (!basisRow || basisRow.courseId !== courseId) basis = "INCOMPATIBLE";
          else if (!projectSnapshotData(basisRow.dataJson).ok) basis = "UNREADABLE";
          else if (latest && basisRow.id === latest.id) basis = "CURRENT";
          else if (latest && basisRow.version < latest.version) basis = "OLDER";
          else basis = "INCOMPATIBLE";
        }
      }
      return {
        intakeSync: intake.sync,
        canonical,
        basis,
        activeAnalysisJobs: observed.activeAnalysisJobs,
        pendingCheckpoints: observed.pendingCheckpoints,
        newerDraft: observed.newerCanonicalDraft !== null,
        provenance: observed.currentCanonicalProvenance,
        checkedAt: now(),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 10000 },
  );
  const freshness = evaluateCanonicalBriefFreshness(evidence);
  const checked = canonicalBriefFreshnessSchema.safeParse(freshness);
  // Defensive: an invariant violation is a server defect, never a client error, and its details (which could name ids) are not exposed.
  if (!checked.success) throw new Error("canonical brief freshness invariant violated");
  return checked.data;
}
