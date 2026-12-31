import type {
  ResearchRun as PrismaResearchRun,
  Claim as PrismaClaim,
  Source as PrismaSource,
  Citation as PrismaCitation,
  GenerationJob as PrismaGenerationJob,
  Prisma,
} from "@prisma/client";
import type { Claim, ResearchRun, StartResearchInput } from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { assertCourseWritable, readCurrentCanonicalBrief, withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import { applyCanonicalBriefSupersessionCascade } from "../canonicalBrief/canonicalBrief.service";
import {
  allocateNextCanonicalVersionNumber,
  assertCanonicalIntakeBasisCurrent,
  assertNoActiveBriefAnalysis,
  staleSupersededCanonicalDrafts,
} from "../canonicalBrief/canonicalBrief.lifecycle";
import { GenerationValidationError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";

type Tx = Prisma.TransactionClient;

type ClaimWithCitations = PrismaClaim & { citations: (PrismaCitation & { source: PrismaSource })[] };

function toWireClaim(row: ClaimWithCitations): Claim {
  return {
    id: row.id,
    text: row.text,
    type: row.type as Claim["type"],
    confidence: row.confidence,
    reviewStatus: row.reviewStatus as Claim["reviewStatus"],
    citations: row.citations.map((c) => ({
      id: c.id,
      sourceId: c.sourceId,
      excerpt: c.excerpt,
      locator: c.locator,
      source: {
        id: c.source.id,
        url: c.source.url,
        title: c.source.title,
        publisher: c.source.publisher,
        publishedAt: c.source.publishedAt?.toISOString() ?? null,
        retrievedAt: c.source.retrievedAt.toISOString(),
      },
    })),
  };
}

async function loadFull(runId: string) {
  const run = await prisma.researchRun.findUnique({ where: { id: runId } });
  if (!run) throw new HttpError(404, "Research run not found");
  const claims = await prisma.claim.findMany({
    where: { researchRunId: runId },
    include: { citations: { include: { source: true } } },
  });
  return { run, claims };
}

function toWireResearchRun(run: PrismaResearchRun, claims: ClaimWithCitations[]): ResearchRun {
  return {
    id: run.id,
    courseId: run.courseId,
    version: run.version,
    canonicalBriefVersionId: run.canonicalBriefVersionId,
    scopeJson: run.scopeJson as Record<string, unknown> | null,
    status: run.status.toLowerCase() as ResearchRun["status"],
    createdAt: run.createdAt.toISOString(),
    claims: claims.map(toWireClaim),
  };
}

async function getOwnedRun(workspaceId: string, courseId: string, runId: string) {
  await getOwnedCourse(workspaceId, courseId);
  const { run, claims } = await loadFull(runId);
  if (run.courseId !== courseId) throw new HttpError(404, "Research run not found");
  return { run, claims };
}

export async function listResearchRuns(workspaceId: string, courseId: string): Promise<ResearchRun[]> {
  await getOwnedCourse(workspaceId, courseId);
  const runs = await prisma.researchRun.findMany({ where: { courseId }, orderBy: { version: "desc" } });
  return Promise.all(
    runs.map(async (run) => {
      const claims = await prisma.claim.findMany({
        where: { researchRunId: run.id },
        include: { citations: { include: { source: true } } },
      });
      return toWireResearchRun(run, claims);
    }),
  );
}

export async function getResearchRun(workspaceId: string, courseId: string, runId: string): Promise<ResearchRun> {
  const { run, claims } = await getOwnedRun(workspaceId, courseId, runId);
  return toWireResearchRun(run, claims);
}

/**
 * F33. A claim decision is a mutation of a research run, so it runs under the same Course-first lock as adoption (Course -> ResearchRun/Claim) and re-reads everything after the lock:
 * ownership + writable course; the run (404 foreign) and its lifecycle (STALE -> RESEARCH_RUN_STALE: a run staled by a superseding confirmation or by an adoption can no longer be
 * decided; not IN_REVIEW/APPROVED/WAIVED -> RESEARCH_RUN_NOT_READY); that the run was built on the CURRENT canonical brief (RESEARCH_RUN_BASIS_MISMATCH); and the claim identity (it must belong
 * to this run, else 404). The meaning of "adopted" / "ignored" (a per-claim review mark; "adopted" does not itself create a canonical version) is unchanged. No job, quote or provider is touched.
 */
export async function decideClaim(
  workspaceId: string,
  courseId: string,
  runId: string,
  claimId: string,
  reviewStatus: "adopted" | "ignored",
): Promise<Claim> {
  const updated = await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const run = await tx.researchRun.findUnique({ where: { id: runId } });
    if (!run || run.courseId !== courseId) throw new HttpError(404, "Research run not found");
    if (run.status === "STALE") {
      throw new CodedHttpError(409, "RESEARCH_RUN_STALE", "This research run is stale (its canonical brief was superseded or its findings were adopted) and can no longer be reviewed");
    }
    if (run.status !== "IN_REVIEW" && run.status !== "APPROVED" && run.status !== "WAIVED") {
      throw new CodedHttpError(409, "RESEARCH_RUN_NOT_READY", "This research run is not ready to be reviewed");
    }
    const currentCanonical = await readCurrentCanonicalBrief(tx, courseId);
    if (!currentCanonical || run.canonicalBriefVersionId !== currentCanonical.id) {
      throw new CodedHttpError(409, "RESEARCH_RUN_BASIS_MISMATCH", "This research run was built on a different canonical brief than the current one and can no longer be reviewed");
    }
    const claims = await tx.claim.findMany({ where: { researchRunId: runId } });
    if (!claims.some((c) => c.id === claimId)) throw new HttpError(404, "Claim not found");
    return tx.claim.update({
      where: { id: claimId },
      data: { reviewStatus },
      include: { citations: { include: { source: true } } },
    });
  });
  return toWireClaim(updated);
}

/**
 * Selective adoption folds the given claims' text into a new
 * CanonicalBriefVersion (per the approved plan §5 - "Adopting into
 * canonical context creates a new CanonicalBriefVersion"). This is a
 * deterministic, user-triggered action - not an AI job - so the new
 * version goes straight to APPROVED (there is nothing for the user to
 * review here beyond the adoption choice they just made) and immediately
 * runs the same persisted-staleness cascade a confirm() would.
 *
 * UX-3C.5A.4A.2b: ONE Course-locked transaction (Course -> ResearchRun/Claim -> CanonicalBriefVersion -> cascade over derived rows). Everything is (re-)read after the lock:
 *   ownership + writable course; the run (404 foreign) and its lifecycle (STALE -> RESEARCH_RUN_STALE, not IN_REVIEW/APPROVED/WAIVED -> RESEARCH_RUN_NOT_READY); the requested claims (must belong
 *   to the run and not be "ignored"); the CURRENT canonical brief (400 when none) and that the run was built on exactly it (RESEARCH_RUN_BASIS_MISMATCH - the run is never rebased onto another
 *   canonical version); no newer IN_REVIEW canonical draft (CANONICAL_DRAFT_PENDING); the completed-intake basis is still the latest snapshot and live intake is readable and in sync with it (CANONICAL_BASIS_* / INTAKE_LIVE_DATA_MALFORMED / INTAKE_RECONCILIATION_REQUIRED); no queued/running
 *   brief_analysis job and no PENDING_PUBLICATION checkpoint (BRIEF_ANALYSIS_ACTIVE / BRIEF_ANALYSIS_PUBLICATION_PENDING). The new version number is max(version) across ALL statuses + 1, allocated under
 *   the lock. Repeated or concurrent adoption: the first adoption stales the source run through the cascade (that transition is preserved), so a second attempt fails the lifecycle check.
 * No GenerationJob, quote, reservation, ledger entry or provider call is created or made here.
 */
export async function adoptClaims(
  workspaceId: string,
  courseId: string,
  runId: string,
  claimIds: string[],
): Promise<ResearchRun> {
  await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);

    const run = await tx.researchRun.findUnique({ where: { id: runId } });
    if (!run || run.courseId !== courseId) throw new HttpError(404, "Research run not found");
    if (run.status === "STALE") {
      throw new CodedHttpError(409, "RESEARCH_RUN_STALE", "This research run is stale (its canonical brief was superseded) and cannot be adopted");
    }
    if (run.status !== "IN_REVIEW" && run.status !== "APPROVED" && run.status !== "WAIVED") {
      throw new CodedHttpError(409, "RESEARCH_RUN_NOT_READY", "This research run is not ready to be adopted");
    }

    const claims = await tx.claim.findMany({ where: { researchRunId: runId } });
    const toAdopt = claims.filter((c) => claimIds.includes(c.id));
    if (toAdopt.length !== claimIds.length) {
      throw new HttpError(400, "One or more claim ids were not found on this research run");
    }
    if (toAdopt.some((c) => c.reviewStatus === "ignored")) {
      throw new CodedHttpError(409, "RESEARCH_CLAIM_IGNORED", "An ignored claim cannot be adopted; change its review decision first");
    }

    const currentCanonical = await readCurrentCanonicalBrief(tx, courseId);
    if (!currentCanonical) {
      throw new HttpError(400, "This course has no confirmed canonical brief to adopt findings into");
    }
    if (run.canonicalBriefVersionId !== currentCanonical.id) {
      throw new CodedHttpError(409, "RESEARCH_RUN_BASIS_MISMATCH", "This research run was built on a different canonical brief than the current one and cannot be adopted");
    }
    const newerDraft = await tx.canonicalBriefVersion.findFirst({
      where: { courseId, status: "IN_REVIEW", version: { gt: currentCanonical.version } },
    });
    if (newerDraft) {
      throw new CodedHttpError(409, "CANONICAL_DRAFT_PENDING", "A newer canonical brief draft is waiting for review; confirm or discard it before adopting research findings");
    }
    await assertCanonicalIntakeBasisCurrent(tx, course, currentCanonical);
    await assertNoActiveBriefAnalysis(tx, courseId);

    await tx.claim.updateMany({ where: { id: { in: claimIds } }, data: { reviewStatus: "adopted" } });

    const nextVersion = await allocateNextCanonicalVersionNumber(tx, courseId);
    const created = await tx.canonicalBriefVersion.create({
      data: {
        courseId,
        version: nextVersion,
        basisBriefVersionId: currentCanonical.basisBriefVersionId,
        contentJson: {
          ...(currentCanonical.contentJson as Record<string, unknown>),
          adoptedResearchClaims: toAdopt.map((c) => c.text),
        } as Prisma.InputJsonValue,
        status: "APPROVED",
        confirmedAt: new Date(),
      },
    });
    await staleSupersededCanonicalDrafts(tx, courseId, { id: created.id, version: created.version });
    await applyCanonicalBriefSupersessionCascade(tx, courseId, created.id);
  });

  const { claims: refreshedClaims } = await loadFull(runId);
  const refreshedRun = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
  return toWireResearchRun(refreshedRun, refreshedClaims);
}

export async function buildResearchInputSnapshot(
  courseId: string,
  input: StartResearchInput,
): Promise<Record<string, unknown>> {
  const canonical = await prisma.canonicalBriefVersion.findFirst({
    where: { courseId, status: { in: ["APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });
  if (!canonical) {
    throw new HttpError(400, "This course has no confirmed canonical brief to research against");
  }
  return {
    canonicalBriefVersionId: canonical.id,
    // Phase 3 addition: inline the confirmed canonical brief's own content
    // (same field name/precedent as scripts.service.ts/slides.service.ts)
    // so the research prompt (providers/ai/prompts/research.ts) has the
    // actual brief to research against, not just its id.
    canonicalBriefContent: canonical.contentJson,
    scopeNote: input.scopeNote,
  };
}

/**
 * Worker stage-success handler for "research" - see generation.worker.ts's
 * transactional completion boundary. Creates the ResearchRun, its Source
 * rows, and its Claim rows (with Citation rows linking fact-type claims
 * back to a source) atomically with credit reconciliation and the job's
 * SUCCEEDED transition.
 */
export async function handleResearchSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  const snapshot =
    (job.inputSnapshot as { stageInput?: { canonicalBriefVersionId?: string; scopeNote?: string } } | null)
      ?.stageInput ?? {};
  const canonicalBriefVersionId = snapshot.canonicalBriefVersionId;
  if (!canonicalBriefVersionId) {
    throw new Error("research job is missing canonicalBriefVersionId in its input snapshot");
  }

  const sourcesInput = (result.output.sources as { key: string; url: string; title?: string; publisher?: string }[]) ?? [];
  const claimsInput =
    (result.output.claims as { text: string; type: string; confidence?: string; citationSourceKeys?: string[] }[]) ?? [];

  // Task 3B hardening: "every externally-derived factual claim must have at
  // least one Citation" (see the Claim model's own doc comment in
  // schema.prisma) is a Task 3B domain invariant, not just a mock-provider
  // convention - it must hold regardless of which AI provider produced this
  // output. Validated here, before any row is written, so a provider that
  // violates it never leaves a persisted ResearchRun/Claim behind: throwing
  // GenerationValidationError inside this transaction (see
  // generation.worker.ts) rolls back everything in it, and the worker's
  // existing catch maps it to GenerationJobStatus.FAILED_VALIDATION with
  // the job's reservation fully released - the same path a malformed
  // request already takes, not a parallel error system.
  const sourceKeys = new Set(sourcesInput.map((s) => s.key));
  for (const c of claimsInput) {
    if (c.type === "fact") {
      const hasValidCitation = (c.citationSourceKeys ?? []).some((key) => sourceKeys.has(key));
      if (!hasValidCitation) {
        throw new GenerationValidationError(
          `research provider output included a fact claim with no valid citation: "${c.text}"`,
        );
      }
    }
  }

  const previous = await tx.researchRun.findFirst({
    where: { courseId: job.courseId },
    orderBy: { version: "desc" },
  });
  const nextVersion = (previous?.version ?? 0) + 1;

  const run = await tx.researchRun.create({
    data: {
      courseId: job.courseId,
      canonicalBriefVersionId,
      generationJobId: job.id,
      version: nextVersion,
      scopeJson: snapshot.scopeNote ? { scopeNote: snapshot.scopeNote } : undefined,
      status: "IN_REVIEW",
    },
  });

  const sourceIdByKey = new Map<string, string>();
  for (const s of sourcesInput) {
    const created = await tx.source.create({
      data: { researchRunId: run.id, url: s.url, title: s.title ?? null, publisher: s.publisher ?? null },
    });
    sourceIdByKey.set(s.key, created.id);
  }

  for (const c of claimsInput) {
    const claim = await tx.claim.create({
      data: {
        researchRunId: run.id,
        text: c.text,
        type: c.type,
        confidence: c.confidence ?? null,
        reviewStatus: "pending",
      },
    });
    for (const sourceKey of c.citationSourceKeys ?? []) {
      const sourceId = sourceIdByKey.get(sourceKey);
      if (sourceId) {
        await tx.citation.create({ data: { claimId: claim.id, sourceId } });
      }
    }
  }

  return { targetType: "ResearchRun", targetId: run.id };
}
