import type {
  CanonicalBriefVersion as PrismaCanonicalBriefVersion,
  RecommendationDecision as PrismaRecommendationDecision,
  ClarificationQuestion as PrismaClarificationQuestion,
  GenerationJob as PrismaGenerationJob,
  StageStatus,
} from "@prisma/client";
// Not `import type` - Prisma.JsonNull below is a runtime value (a
// sentinel object), not just a type, so this needs a real value import.
import { Prisma } from "@prisma/client";
import type {
  AiRecommendation,
  AnswerClarificationQuestionInput,
  CanonicalBriefVersion,
  CanonicalSeedProvenance,
  ClarificationQuestion,
  DecideRecommendationInput,
  RecommendationDecision,
} from "@ai-course-builder/shared";
import { canonicalSeedProvenanceSchema, hasUnresolvedOutcomesConflict } from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { assertCourseWritable, withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import { assertCanonicalIntakeBasisCurrent, staleSupersededCanonicalDrafts } from "./canonicalBrief.lifecycle";
import { predecessorEvidence, readFrozenSeedPredecessor, seedCanonicalDraft } from "./canonicalBrief.seed";
import { selectSeedPredecessor } from "./canonicalBrief.predecessor";
import { staleScriptsForOutlineVersions } from "../outline/outline.service";
import type { GenerationResult } from "../../providers/ai/types";

type Tx = Prisma.TransactionClient;

function toWireRecommendationDecision(row: PrismaRecommendationDecision): RecommendationDecision {
  return {
    id: row.id,
    canonicalBriefVersionId: row.canonicalBriefVersionId,
    recommendationKey: row.recommendationKey,
    action: row.action.toLowerCase() as RecommendationDecision["action"],
    editedValueJson: row.editedValueJson as Record<string, unknown> | null,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toWireClarificationQuestion(row: PrismaClarificationQuestion): ClarificationQuestion {
  return {
    id: row.id,
    canonicalBriefVersionId: row.canonicalBriefVersionId,
    question: row.question,
    reasonContext: row.reasonContext,
    answerText: row.answerText,
    status: row.status.toLowerCase() as ClarificationQuestion["status"],
    answeredAt: row.answeredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The generated row type (it now carries `revision`, `seedProvenanceJson` and `discardedAt`). Kept as a named alias so existing imports are unchanged. */
export type CanonicalBriefRow = PrismaCanonicalBriefVersion;

/** Spread into an update `data` to advance the draft revision atomically with the change it accompanies. */
export const REVISION_BUMP: Pick<Prisma.CanonicalBriefVersionUpdateInput, "revision"> = { revision: { increment: 1 } };

/** Reads the stored provenance through the shared validated schema. An absent or invalid value is null: provenance is never inferred or repaired. */
export function readSeedProvenance(row: { seedProvenanceJson?: Prisma.JsonValue | null }): CanonicalSeedProvenance | null {
  if (row.seedProvenanceJson === null || row.seedProvenanceJson === undefined) return null;
  const parsed = canonicalSeedProvenanceSchema.safeParse(row.seedProvenanceJson);
  return parsed.success ? parsed.data : null;
}

export function toWireCanonicalBriefVersion(
  rowInput: PrismaCanonicalBriefVersion,
  decisions: PrismaRecommendationDecision[],
  questions: PrismaClarificationQuestion[],
): CanonicalBriefVersion {
  const row = rowInput;
  return {
    id: row.id,
    courseId: row.courseId,
    version: row.version,
    basisBriefVersionId: row.basisBriefVersionId,
    contentJson: row.contentJson as Record<string, unknown>,
    aiAnalysisJson: (row.aiAnalysisJson as AiRecommendation[] | null) ?? null,
    status: row.status.toLowerCase() as CanonicalBriefVersion["status"],
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    revision: row.revision ?? 1,
    seedProvenance: readSeedProvenance(row),
    discardedAt: row.discardedAt ? row.discardedAt.toISOString() : null,
    recommendationDecisions: decisions.map(toWireRecommendationDecision),
    clarificationQuestions: questions.map(toWireClarificationQuestion),
  };
}

export async function loadFull(versionId: string) {
  const version = await prisma.canonicalBriefVersion.findUnique({ where: { id: versionId } });
  if (!version) throw new HttpError(404, "Canonical brief version not found");
  const [decisions, questions] = await Promise.all([
    prisma.recommendationDecision.findMany({ where: { canonicalBriefVersionId: versionId } }),
    prisma.clarificationQuestion.findMany({ where: { canonicalBriefVersionId: versionId } }),
  ]);
  return { version, decisions, questions };
}

export async function getCurrentCanonicalBrief(
  workspaceId: string,
  courseId: string,
): Promise<CanonicalBriefVersion | null> {
  await getOwnedCourse(workspaceId, courseId);
  // UX-3C.5C/5D (D-N6): an explicitly discarded draft is historical, so "return to the authoritative confirmed version" means it is skipped here (it stays readable
  // through the versions API). Every other status keeps the existing "latest version" meaning.
  const version = await prisma.canonicalBriefVersion.findFirst({
    where: { courseId, discardedAt: null },
    orderBy: { version: "desc" },
  });
  if (!version) return null;
  const { decisions, questions } = await loadFull(version.id);
  return toWireCanonicalBriefVersion(version, decisions, questions);
}

/**
 * UX-3C.5A.4A.2b. Shared by every canonical-brief mutation (decide / answer / confirm), called inside a Course-locked transaction (Course lock FIRST, then these reads):
 * the version is re-read under the lock, must belong to the course (404), must not be STALE (409 CANONICAL_VERSION_STALE) and must still be the LATEST canonical version of the course
 * (409 CANONICAL_VERSION_SUPERSEDED when a newer version of any status exists - nothing is rebased).
 */
async function readCurrentEditableVersionInTx(tx: Tx, courseId: string, versionId: string): Promise<PrismaCanonicalBriefVersion> {
  const version = await tx.canonicalBriefVersion.findUnique({ where: { id: versionId } });
  if (!version || version.courseId !== courseId) throw new HttpError(404, "Canonical brief version not found");
  return version;
}

export async function assertCanonicalVersionCurrent(tx: Tx, courseId: string, version: PrismaCanonicalBriefVersion): Promise<void> {
  if (version.status === "STALE") {
    throw new CodedHttpError(409, "CANONICAL_VERSION_STALE", "This canonical brief version is stale (it was superseded) and can no longer be changed or confirmed");
  }
  const latest = await tx.canonicalBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
  if (latest && latest.id !== version.id) {
    throw new CodedHttpError(409, "CANONICAL_VERSION_SUPERSEDED", "A newer canonical brief version exists for this course; this one can no longer be changed or confirmed");
  }
}

export async function decideRecommendation(
  workspaceId: string,
  courseId: string,
  versionId: string,
  decisionId: string,
  input: DecideRecommendationInput,
): Promise<RecommendationDecision> {
  // UX-3C.5A.4A.2b: validation and mutation are ONE Course-locked transaction (Course -> CanonicalBriefVersion -> RecommendationDecision); a confirm/supersession/adoption
  // that commits before the lock is granted is visible to the re-reads below, one that starts afterwards waits for this transaction.
  const updated = await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const version = await readCurrentEditableVersionInTx(tx, courseId, versionId);
    await assertCanonicalVersionCurrent(tx, courseId, version);
    assertVersionNotConfirmed(version); // UX-3C.5C/5D (D8): an APPROVED / WAIVED version is immutable
    await assertCanonicalIntakeBasisCurrent(tx, course, version); // F31
    const decisions = await tx.recommendationDecision.findMany({ where: { canonicalBriefVersionId: versionId } });
    const decision = decisions.find((d) => d.id === decisionId);
    if (!decision) throw new HttpError(404, "Recommendation not found");
    assertExpectedRevision(version, input.expectedRevision); // F1: ABA-safe, server-side, under the Course lock
    const decided = await tx.recommendationDecision.update({
      where: { id: decisionId },
      data: {
        action: input.action.toUpperCase() as "ACCEPTED" | "EDITED" | "IGNORED",
        // Prisma.JsonNull (not a bare `null`) is required to write an actual
        // SQL NULL into a nullable Json column; semantics are unchanged - any
        // action other than "edited" clears a previously-stored edited value.
        editedValueJson: input.action === "edited" ? (input.editedValueJson as Prisma.InputJsonValue) : Prisma.JsonNull,
        decidedAt: new Date(),
      },
    });
    await tx.canonicalBriefVersion.update({ where: { id: versionId }, data: REVISION_BUMP }); // UX-3C.5C/5D: every effective draft change advances the revision
    return decided;
  });
  return toWireRecommendationDecision(updated);
}

export async function answerClarificationQuestion(
  workspaceId: string,
  courseId: string,
  versionId: string,
  questionId: string,
  input: AnswerClarificationQuestionInput,
): Promise<ClarificationQuestion> {
  const updated = await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const version = await readCurrentEditableVersionInTx(tx, courseId, versionId);
    await assertCanonicalVersionCurrent(tx, courseId, version);
    assertVersionNotConfirmed(version); // UX-3C.5C/5D (D8): an APPROVED / WAIVED version is immutable
    await assertCanonicalIntakeBasisCurrent(tx, course, version); // F31
    const questions = await tx.clarificationQuestion.findMany({ where: { canonicalBriefVersionId: versionId } });
    const question = questions.find((q) => q.id === questionId);
    if (!question) throw new HttpError(404, "Clarification question not found");
    assertExpectedRevision(version, input.expectedRevision); // F1
    const answered = await tx.clarificationQuestion.update({
      where: { id: questionId },
      data:
        input.status === "answered"
          ? { status: "ANSWERED", answerText: input.answerText, answeredAt: new Date() }
          : { status: "SKIPPED", answeredAt: new Date() },
    });
    await tx.canonicalBriefVersion.update({ where: { id: versionId }, data: REVISION_BUMP });
    return answered;
  });
  return toWireClarificationQuestion(updated);
}

/**
 * UX-3C.5C/5D (D8). A confirmed (APPROVED / WAIVED) version is immutable: no recommendation decision or clarification answer may change it. Called AFTER the stale /
 * superseded checks so the established error precedence is unchanged, and before the Intake-basis check.
 */
/**
 * UX-3C.5CD.FIX1 (F1). The ONE revision guard of every draft mutation (decision, answer, confirm, outcomes edit, discard, conflict resolution). The revision is monotonic and is
 * advanced by every effective change, so a request built against an earlier state is refused even when the content has since returned to the same value (ABA). A missing
 * stored revision is read as 1 (the column's default; only a legacy in-memory test double can lack it). Never compares content.
 */
export function revisionOf(row: { revision?: number | null }): number {
  const r = row.revision;
  return typeof r === "number" ? r : 1;
}
export function assertExpectedRevision(row: { revision?: number | null }, expected: number): void {
  if (revisionOf(row) !== expected) {
    throw new CodedHttpError(409, "CANONICAL_REVISION_CONFLICT", "This draft changed since you loaded it. Reload it and review the latest version before continuing.");
  }
}

export function assertVersionNotConfirmed(version: { status: StageStatus }): void {
  if (version.status === "APPROVED" || version.status === "WAIVED") {
    throw new CodedHttpError(409, "CANONICAL_VERSION_CONFIRMED", "This canonical brief version is already confirmed and can no longer be changed. Edit a new draft instead.");
  }
}

/**
 * Confirms a CanonicalBriefVersion: every RecommendationDecision and every
 * ClarificationQuestion must already be explicitly actioned (non-PENDING) -
 * per the approved plan's final correction, a PENDING recommendation blocks
 * confirmation rather than being silently treated as ignored. Folds
 * ACCEPTED/EDITED recommendation values into contentJson; IGNORED ones are
 * not folded. Marks any other APPROVED/WAIVED CanonicalBriefVersion for this
 * course, and any ResearchRun/StrategyVersion still referencing it, STALE in
 * the same transaction (persisted staleness cascade - see
 * applyCanonicalBriefSupersessionCascade below).
 */
export async function confirmCanonicalBrief(
  workspaceId: string,
  courseId: string,
  versionId: string,
  /** UX-3C.5C/5D: when supplied, the revision the reviewer actually saw. A mismatch (another tab changed the draft meanwhile) refuses the confirmation. */
  options: { expectedRevision: number },
): Promise<CanonicalBriefVersion> {
  // UX-3C.5A.4A.2b: ONE Course-locked transaction. Lock order: Course -> CanonicalBriefVersion rows (the confirmed row, then the cascade) -> derived rows (research, strategy, outline,
  // script, slide - applyCanonicalBriefSupersessionCascade). Ownership, archive state, the version, its decisions/questions, newer canonical versions and the intake basis are all
  // (re-)read AFTER the lock; the confirmation, strict-N1 staling and the supersession cascade commit or roll back together.
  const { confirmed, decisions, questions } = await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const version = await readCurrentEditableVersionInTx(tx, courseId, versionId);
    if (version.status === "APPROVED" || version.status === "WAIVED") {
      throw new HttpError(409, "This canonical brief version is already confirmed");
    }
    await assertCanonicalVersionCurrent(tx, courseId, version);
    await assertCanonicalIntakeBasisCurrent(tx, course, version);
    // UX-3C.5C/5D (H23 / H26): the revision the reviewer saw must still be current (ABA-safe: content equality is never used), and an unresolved Learning Outcomes
    // conflict blocks confirmation.
    assertExpectedRevision(version, options.expectedRevision);
    if (hasUnresolvedOutcomesConflict(readSeedProvenance(version))) {
      throw new CodedHttpError(409, "OUTCOMES_CONFLICT_UNRESOLVED", "Choose how to resolve the Learning Outcomes conflict before confirming this brief.");
    }

    const decisions = await tx.recommendationDecision.findMany({ where: { canonicalBriefVersionId: versionId } });
    const questions = await tx.clarificationQuestion.findMany({ where: { canonicalBriefVersionId: versionId } });
    if (decisions.some((d) => d.action === "PENDING")) {
      throw new HttpError(400, "Every recommendation must be Accepted, Edited, or Ignored before confirming");
    }
    if (questions.some((q) => q.status === "PENDING")) {
      throw new HttpError(400, "Every clarification question must be answered or skipped before confirming");
    }

    const analysis = (version.aiAnalysisJson as AiRecommendation[] | null) ?? [];
    const contentJson = (version.contentJson as Record<string, unknown>) ?? {};
    const adoptedNotes: Record<string, unknown> = {};
    for (const decision of decisions) {
      if (decision.action === "IGNORED" || decision.action === "PENDING") continue;
      const finding = analysis.find((a) => a.key === decision.recommendationKey);
      const value =
        decision.action === "EDITED"
          ? (decision.editedValueJson as Record<string, unknown> | null)
          : (finding?.suggestedValueJson as Record<string, unknown> | undefined) ?? null;
      if (value) {
        adoptedNotes[decision.recommendationKey] = value;
      }
    }
    const answeredClarifications = questions
      .filter((q) => q.status === "ANSWERED")
      .map((q) => ({ question: q.question, answer: q.answerText }));

    const mergedContentJson: Record<string, unknown> = {
      ...contentJson,
      adoptedRecommendations: adoptedNotes,
      clarificationAnswers: answeredClarifications,
    };

    const confirmed = await tx.canonicalBriefVersion.update({
      where: { id: versionId },
      data: {
        ...REVISION_BUMP,
        status: "APPROVED",
        confirmedAt: new Date(),
        contentJson: mergedContentJson as Prisma.InputJsonValue,
      },
    });
    // Strict N1 (shared lifecycle logic, canonicalBrief.lifecycle.ts) + the existing downstream cascade, atomic with the confirmation.
    await staleSupersededCanonicalDrafts(tx, courseId, { id: confirmed.id, version: confirmed.version });
    await applyCanonicalBriefSupersessionCascade(tx, courseId, versionId);
    return { confirmed, decisions, questions };
  });

  return toWireCanonicalBriefVersion(confirmed, decisions, questions);
}

/**
 * Persisted staleness cascade (approved plan §10/decision 7): run in the
 * same transaction as the operation that supersedes a CanonicalBriefVersion.
 * Any other CanonicalBriefVersion for this course still APPROVED/WAIVED is
 * itself superseded -> STALE. Any ResearchRun/StrategyVersion pointing at a
 * canonical brief version OTHER than the one just confirmed, and still in a
 * live review/approved/waived state, is transitioned to STALE. This is an
 * explicit write, not a read-time computation - see the approved plan's
 * decision 7.
 *
 * Task 4 extension: OutlineVersion is itself downstream of all three of the
 * above (it stores canonicalBriefVersionId always, strategyVersionId always,
 * and researchRunId when Research was used), so staleness has to propagate
 * one level further, through the same transaction, using the same
 * "live status" definition (IN_REVIEW/APPROVED/WAIVED):
 *
 *  1. Any live OutlineVersion not built from the newly-confirmed canonical
 *     brief is itself superseded -> STALE (identical rule to the
 *     ResearchRun/StrategyVersion cases above).
 *  2. Any live OutlineVersion whose strategyVersionId is one of the
 *     StrategyVersion rows this same cascade invocation just staled -> STALE.
 *     Captured as an explicit id set (rather than re-deriving the condition)
 *     so this stays correct even if a future change stales a
 *     StrategyVersion some other way without also changing
 *     canonicalBriefVersionId.
 *  3. Any live OutlineVersion whose researchRunId is one of the ResearchRun
 *     rows this same cascade invocation just staled -> STALE. An Outline
 *     that never referenced a ResearchRun (researchRunId is null) is never
 *     matched here - Research being optional for Outline means an Outline
 *     that didn't use it is unaffected by Research's own staleness.
 *
 * In practice rule 1 alone already covers nearly every real case (an
 * Outline's Strategy/Research can only have gone stale via this same
 * cascade, which only fires on a canonical-brief confirm, and an Outline's
 * own canonicalBriefVersionId will already differ from the new one whenever
 * that happened) - rules 2/3 are kept as explicit, independent checks so the
 * cascade stays correct by construction rather than by that coincidence.
 */
export async function applyCanonicalBriefSupersessionCascade(
  tx: Tx,
  courseId: string,
  newlyConfirmedVersionId: string,
): Promise<void> {
  await tx.canonicalBriefVersion.updateMany({
    where: {
      courseId,
      id: { not: newlyConfirmedVersionId },
      status: { in: ["APPROVED", "WAIVED"] },
    },
    data: { status: "STALE" },
  });

  const staleResearchRuns = await tx.researchRun.findMany({
    where: {
      courseId,
      canonicalBriefVersionId: { not: newlyConfirmedVersionId },
      status: { in: ["IN_REVIEW", "APPROVED", "WAIVED"] },
    },
  });
  await tx.researchRun.updateMany({
    where: {
      courseId,
      canonicalBriefVersionId: { not: newlyConfirmedVersionId },
      status: { in: ["IN_REVIEW", "APPROVED", "WAIVED"] },
    },
    data: { status: "STALE" },
  });

  const staleStrategyVersions = await tx.strategyVersion.findMany({
    where: {
      courseId,
      canonicalBriefVersionId: { not: newlyConfirmedVersionId },
      approvalStatus: { in: ["IN_REVIEW", "APPROVED", "WAIVED"] },
    },
  });
  await tx.strategyVersion.updateMany({
    where: {
      courseId,
      canonicalBriefVersionId: { not: newlyConfirmedVersionId },
      approvalStatus: { in: ["IN_REVIEW", "APPROVED", "WAIVED"] },
    },
    data: { approvalStatus: "STALE" },
  });

  // Task 4: propagate staleness onward to Outline - see this function's doc
  // comment above for the three rules. Each updateMany below is scoped to
  // still-live OutlineVersions, so an already-STALE (or otherwise terminal)
  // historical version is never touched twice or "re-staled".
  //
  // Task 5 extension: this cascade must now go one level further, onto any
  // ScriptVersion generated from an OutlineVersion this call stales (section
  // 11 of the Task 5 spec - "extend [the staleness model] rather than
  // replacing it"). The three OutlineVersion ids sets below are captured via
  // findMany BEFORE any of the three updateMany calls mutate their status,
  // so each capture reflects the true pre-cascade "live" set - exactly the
  // same read-before-write shape already used above for
  // staleResearchRuns/staleStrategyVersions. staleScriptsForOutlineVersions
  // (outline.service.ts) is the single shared implementation of "stale any
  // live script generated from these outlines", also reused by this
  // module's own approve/waive when a *different* outline is approved.
  const liveOutlineStatuses: StageStatus[] = ["IN_REVIEW", "APPROVED", "WAIVED"];
  const staleOutlineByBrief = await tx.outlineVersion.findMany({
    where: {
      courseId,
      canonicalBriefVersionId: { not: newlyConfirmedVersionId },
      status: { in: liveOutlineStatuses },
    },
  });
  const staleOutlineByStrategy =
    staleStrategyVersions.length > 0
      ? await tx.outlineVersion.findMany({
          where: {
            courseId,
            strategyVersionId: { in: staleStrategyVersions.map((v) => v.id) },
            status: { in: liveOutlineStatuses },
          },
        })
      : [];
  const staleOutlineByResearch =
    staleResearchRuns.length > 0
      ? await tx.outlineVersion.findMany({
          where: {
            courseId,
            researchRunId: { in: staleResearchRuns.map((r) => r.id) },
            status: { in: liveOutlineStatuses },
          },
        })
      : [];
  const staleOutlineIds = [
    ...new Set([...staleOutlineByBrief, ...staleOutlineByStrategy, ...staleOutlineByResearch].map((v) => v.id)),
  ];

  await tx.outlineVersion.updateMany({
    where: {
      courseId,
      canonicalBriefVersionId: { not: newlyConfirmedVersionId },
      status: { in: liveOutlineStatuses },
    },
    data: { status: "STALE" },
  });
  if (staleStrategyVersions.length > 0) {
    await tx.outlineVersion.updateMany({
      where: {
        courseId,
        strategyVersionId: { in: staleStrategyVersions.map((v) => v.id) },
        status: { in: liveOutlineStatuses },
      },
      data: { status: "STALE" },
    });
  }
  if (staleResearchRuns.length > 0) {
    await tx.outlineVersion.updateMany({
      where: {
        courseId,
        researchRunId: { in: staleResearchRuns.map((r) => r.id) },
        status: { in: liveOutlineStatuses },
      },
      data: { status: "STALE" },
    });
  }

  await staleScriptsForOutlineVersions(tx, courseId, staleOutlineIds);
}

/**
 * Worker stage-success handler for "brief_analysis" - invoked from inside
 * generation.worker.ts's single completion transaction (see that file).
 * Creates the new CanonicalBriefVersion (IN_REVIEW, seeded contentJson from
 * the prior confirmed version or the raw intake snapshot) plus one
 * RecommendationDecision (PENDING) per AI finding and one
 * ClarificationQuestion (PENDING) per AI question. Never sets status to
 * APPROVED itself - only confirmCanonicalBrief (an explicit user action)
 * does that, per "AI recommendations remain advisory until confirmed."
 */
export async function handleBriefAnalysisSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  // job.inputSnapshot is the GenerationQuote's costDriversJson, copied
  // verbatim at job-creation time (see generation.service.ts's
  // createGenerationJob, unmodified) - the stage-specific resolved input
  // this handler needs lives under its `stageInput` key (see
  // estimateCreditsForStage's Task 3B extension in generation.service.ts).
  const snapshot = (job.inputSnapshot as { stageInput?: { basisBriefVersionId?: string } } | null)?.stageInput ?? {};
  const basisBriefVersionId = snapshot.basisBriefVersionId;
  if (!basisBriefVersionId) {
    throw new Error("brief_analysis job is missing basisBriefVersionId in its input snapshot");
  }
  const basisBriefVersion = await tx.courseBriefVersion.findUniqueOrThrow({
    where: { id: basisBriefVersionId },
  });

  const previous = await tx.canonicalBriefVersion.findFirst({
    where: { courseId: job.courseId },
    orderBy: { version: "desc" },
  });
  const nextVersion = (previous?.version ?? 0) + 1;
  // UX-3C.5C/5D (D5): ONE shared pure seeding function (canonicalBrief.seed.ts) decides the draft content and provenance, identically on this path and on the durable
  // checkpoint publication path. Intake-owned fields come from the analysed snapshot, never from an older canonical content.
  const seeded = seedCanonicalDraft({
    analysedBasis: { id: basisBriefVersion.id, dataJson: basisBriefVersion.dataJson },
    currentPredecessor: await selectSeedPredecessor(tx, job.courseId),
    frozenPredecessor: readFrozenSeedPredecessor(job.inputSnapshot),
  });

  const recommendations = (result.output.recommendations as AiRecommendation[] | undefined) ?? [];
  const questions =
    (result.output.clarificationQuestions as { question: string; reasonContext?: string }[] | undefined) ?? [];

  const created = await tx.canonicalBriefVersion.create({
    data: {
      courseId: job.courseId,
      version: nextVersion,
      basisBriefVersionId,
      contentJson: seeded.contentJson as Prisma.InputJsonValue,
      aiAnalysisJson: recommendations as unknown as Prisma.InputJsonValue,
      // A frozen predecessor that no longer matches means this result was produced against evidence that has since changed: it is delivered (the provider was paid)
      // but born STALE, never authoritative and never silently rebased.
      status: seeded.bornStale ? "STALE" : "IN_REVIEW",
      seedProvenanceJson: seeded.provenance as unknown as Prisma.InputJsonValue,
    },
  });
  if (!seeded.bornStale) await staleSupersededCanonicalDrafts(tx, job.courseId, { id: created.id, version: created.version }); // strict N1 (the writer holds the Course lock)

  if (recommendations.length > 0) {
    await tx.recommendationDecision.createMany({
      data: recommendations.map((r) => ({
        canonicalBriefVersionId: created.id,
        recommendationKey: r.key,
        action: "PENDING",
      })),
    });
  }
  if (questions.length > 0) {
    await tx.clarificationQuestion.createMany({
      data: questions.map((q) => ({
        canonicalBriefVersionId: created.id,
        question: q.question,
        reasonContext: q.reasonContext ?? null,
      })),
    });
  }

  return { targetType: "CanonicalBriefVersion", targetId: created.id };
}

/**
 * Builds the input snapshot for a new brief_analysis GenerationJob -
 * resolves the current CourseBriefVersion once at job-creation time so the
 * worker's later success handler doesn't need to re-derive "which brief
 * version" from scratch (and so a later intake edit between job creation
 * and completion doesn't retroactively change what this job is analyzing).
 */
export async function buildBriefAnalysisInputSnapshot(courseId: string): Promise<Record<string, unknown>> {
  const briefVersion = await prisma.courseBriefVersion.findFirst({
    where: { courseId },
    orderBy: { version: "desc" },
  });
  if (!briefVersion) {
    throw new HttpError(400, "This course has no submitted intake yet");
  }
  const sourceMaterials = await prisma.sourceMaterial.findMany({ where: { courseId, status: "READY" } });
  // UX-3C.5C/5D (D-N3): freeze the identity + revision evidence of the seed predecessor at quote time (null = there was none). Verified again under the Course lock at job
  // acceptance and at publication, so a predecessor that changed (or changed and changed back: the revision is monotonic) is never silently adopted.
  const predecessor = await selectSeedPredecessor(prisma, courseId);
  return {
    seedPredecessor: predecessor ? predecessorEvidence(predecessor) : null,
    basisBriefVersionId: briefVersion.id,
    // Phase 3 addition: the raw intake content itself (basics/
    // audienceAndGoals/styleAndConstraints/researchAndSources - see
    // courses.service.ts's completeCourseIntake), not just the version id -
    // a real AI provider's brief_analysis prompt (providers/ai/prompts/
    // briefAnalysis.ts) needs the actual intake answers to analyze, the
    // same way scripts.service.ts/slides.service.ts already inline
    // canonicalBriefContent for their own stages. Additive only; existing
    // consumers of basisBriefVersionId (handleBriefAnalysisSuccess,
    // mockProvider.ts) are unaffected.
    courseBriefContent: briefVersion.dataJson,
    sourceMaterialIds: sourceMaterials.map((s) => s.id),
    // Minimal, non-binary summaries of each source material - deliberately
    // excludes internal artifactId (not needed for the model's reasoning;
    // brief_analysis never references a source material by id in its
    // output schema).
    sourceMaterials: sourceMaterials.map((s) => ({
      kind: s.kind,
      title: s.title,
      url: s.url,
      noteText: s.noteText,
    })),
  };
}
