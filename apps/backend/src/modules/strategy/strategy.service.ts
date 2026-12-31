import type {
  StrategyVersion as PrismaStrategyVersion,
  StrategyOption as PrismaStrategyOption,
  GenerationJob as PrismaGenerationJob,
  Prisma,
} from "@prisma/client";
import type {
  EditStrategyOptionInput,
  StartStrategyInput,
  StrategyOption,
  StrategyOptionContent,
  StrategyVersion,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { staleDependentsForReplacedStrategy } from "../lifecycle/downstreamStaleness";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { assertCourseWritable, readCurrentCanonicalBrief, withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import { GenerationValidationError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";

type Tx = Prisma.TransactionClient;

function toWireStrategyOption(row: PrismaStrategyOption): StrategyOption {
  return {
    id: row.id,
    strategyVersionId: row.strategyVersionId,
    label: row.label,
    generatedContentJson: row.generatedContentJson as unknown as StrategyOptionContent,
    editedContentJson: (row.editedContentJson as unknown as StrategyOptionContent | null) ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toWireStrategyVersion(row: PrismaStrategyVersion, options: PrismaStrategyOption[]): StrategyVersion {
  return {
    id: row.id,
    courseId: row.courseId,
    version: row.version,
    canonicalBriefVersionId: row.canonicalBriefVersionId,
    researchRunId: row.researchRunId,
    approvalStatus: row.approvalStatus.toLowerCase() as StrategyVersion["approvalStatus"],
    selectedOptionId: row.selectedOptionId,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    options: options.map(toWireStrategyOption),
  };
}

async function loadFull(versionId: string) {
  const version = await prisma.strategyVersion.findUnique({ where: { id: versionId } });
  if (!version) throw new HttpError(404, "Strategy version not found");
  const options = await prisma.strategyOption.findMany({ where: { strategyVersionId: versionId } });
  return { version, options };
}

async function getOwnedVersion(workspaceId: string, courseId: string, versionId: string) {
  await getOwnedCourse(workspaceId, courseId);
  const { version, options } = await loadFull(versionId);
  if (version.courseId !== courseId) throw new HttpError(404, "Strategy version not found");
  return { version, options };
}

export async function listStrategyVersions(workspaceId: string, courseId: string): Promise<StrategyVersion[]> {
  await getOwnedCourse(workspaceId, courseId);
  const versions = await prisma.strategyVersion.findMany({ where: { courseId }, orderBy: { version: "desc" } });
  return Promise.all(
    versions.map(async (v) => {
      const options = await prisma.strategyOption.findMany({ where: { strategyVersionId: v.id } });
      return toWireStrategyVersion(v, options);
    }),
  );
}

export async function getStrategyVersion(
  workspaceId: string,
  courseId: string,
  versionId: string,
): Promise<StrategyVersion> {
  const { version, options } = await getOwnedVersion(workspaceId, courseId, versionId);
  return toWireStrategyVersion(version, options);
}

/**
 * Editing an option only makes sense before the version's owning course has
 * moved on - but Task 3B does not attempt to lock this down further than
 * "the version itself isn't STALE" (a STALE version's options are read-only
 * context, not something to keep refining; the user should start a fresh
 * strategy run against the current canonical brief instead).
 */
export async function editStrategyOption(
  workspaceId: string,
  courseId: string,
  versionId: string,
  optionId: string,
  input: EditStrategyOptionInput,
): Promise<StrategyOption> {
  const { version, options } = await getOwnedVersion(workspaceId, courseId, versionId);
  if (version.approvalStatus === "STALE") {
    throw new HttpError(409, "This strategy version is stale; start a new strategy run instead of editing it");
  }
  const option = options.find((o) => o.id === optionId);
  if (!option) throw new HttpError(404, "Strategy option not found");

  const updated = await prisma.strategyOption.update({
    where: { id: optionId },
    data: { editedContentJson: input.editedContentJson as unknown as Prisma.InputJsonValue },
  });
  return toWireStrategyOption(updated);
}

export async function selectStrategyOption(
  workspaceId: string,
  courseId: string,
  versionId: string,
  optionId: string,
): Promise<StrategyVersion> {
  const { version, options } = await getOwnedVersion(workspaceId, courseId, versionId);
  if (version.approvalStatus === "STALE") {
    throw new HttpError(409, "This strategy version is stale; start a new strategy run instead of selecting from it");
  }
  const option = options.find((o) => o.id === optionId);
  if (!option) throw new HttpError(404, "Strategy option not found");

  const updated = await prisma.strategyVersion.update({
    where: { id: versionId },
    data: { selectedOptionId: optionId },
  });
  return toWireStrategyVersion(updated, options);
}

/**
 * UX-3C.5A.4A.2a. Strategy approval and waiver run under the Course-first protocol (courses.canonicalLock.ts): ownership, archive state, version status and canonical basis are all
 * RE-READ inside the transaction after the Course row lock, and the version-row write and the Course.approvedStrategyVersionId pointer write are one atomic unit. The version write is a
 * compare-and-set on the status that was just read (updateMany ... WHERE approvalStatus = observed), so a concurrent writer that has already changed the row (for example the canonical
 * supersession cascade, which does not take the Course lock until a later packet) is detected instead of overwritten. This removes the previous version -> Course acquisition order.
 * Existing messages, statuses and the order of the existing checks are unchanged. Approval additionally requires the version's canonical basis to still be the course's current canonical
 * brief; a WAIVE is the explicit acknowledgement of a STALE (superseded) version and therefore deliberately does not apply that check.
 */
const STRATEGY_CHANGED_MESSAGE = "This strategy version changed while the request was being processed. Reload and try again.";

async function readOwnedStrategyVersionInTx(tx: Prisma.TransactionClient, courseId: string, versionId: string): Promise<PrismaStrategyVersion> {
  const version = await tx.strategyVersion.findUnique({ where: { id: versionId } });
  if (!version || version.courseId !== courseId) throw new HttpError(404, "Strategy version not found");
  return version;
}

export async function approveStrategyVersion(
  workspaceId: string,
  courseId: string,
  versionId: string,
): Promise<StrategyVersion> {
  const { approved, options } = await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const version = await readOwnedStrategyVersionInTx(tx, courseId, versionId);
    if (version.approvalStatus === "STALE") {
      throw new HttpError(409, "This strategy version is stale and cannot be approved");
    }
    if (version.approvalStatus === "APPROVED") {
      throw new HttpError(409, "This strategy version is already approved");
    }
    if (!version.selectedOptionId) {
      throw new HttpError(400, "Select a strategy option before approving this version");
    }
    const current = await readCurrentCanonicalBrief(tx, courseId);
    if (!current || version.canonicalBriefVersionId !== current.id) {
      throw new CodedHttpError(
        409,
        "STRATEGY_BASIS_SUPERSEDED",
        "This strategy version was built from a canonical brief that has since been superseded and cannot be approved",
      );
    }

    const claim = await tx.strategyVersion.updateMany({
      where: { id: versionId, courseId, approvalStatus: { in: [version.approvalStatus] } },
      data: { approvalStatus: "APPROVED", approvedAt: new Date() },
    });
    if (claim.count !== 1) throw new CodedHttpError(409, "STRATEGY_VERSION_CHANGED", STRATEGY_CHANGED_MESSAGE);
    await tx.course.update({
      where: { id: courseId },
      data: { approvedStrategyVersionId: versionId },
    });
    // B5.4-Fix1 (D31 / F54): a REPLACEMENT of the approved strategy stales the live scripts (and their decks / audio / videos) whose own outline recorded the replaced strategy, atomically
    // with the pointer move, under the Course lock already held. No-op for a first approval, a re-approval of the same strategy, or an outline that recorded no strategy.
    if (course.approvedStrategyVersionId && course.approvedStrategyVersionId !== versionId) {
      await staleDependentsForReplacedStrategy(tx, courseId, course.approvedStrategyVersionId);
    }
    const row = await tx.strategyVersion.findUnique({ where: { id: versionId } });
    const rowOptions = await tx.strategyOption.findMany({ where: { strategyVersionId: versionId } });
    return { approved: row ?? version, options: rowOptions };
  });
  return toWireStrategyVersion(approved, options);
}

export async function waiveStrategyVersion(
  workspaceId: string,
  courseId: string,
  versionId: string,
): Promise<StrategyVersion> {
  const { waived, options } = await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const version = await readOwnedStrategyVersionInTx(tx, courseId, versionId);
    if (version.approvalStatus !== "STALE") {
      throw new HttpError(409, "Only a stale strategy version can be waived");
    }
    // A.4A.2a-Fix1 (F26): a WAIVED strategy is "outline-ready" (isOutlineReady) and becomes the approved pointer, so a version whose canonical basis is no longer the current canonical brief may NOT
    // be waived into currency. (The supersession cascade is the only source of STALE strategy rows, so in practice a stale strategy is waivable only if its basis is somehow still current.)
    const current = await readCurrentCanonicalBrief(tx, courseId);
    if (!current || version.canonicalBriefVersionId !== current.id) {
      throw new CodedHttpError(
        409,
        "STRATEGY_BASIS_SUPERSEDED",
        "This strategy version was built from a canonical brief that has since been superseded and cannot be waived. Generate a new strategy instead.",
      );
    }
    if (!version.selectedOptionId) {
      throw new HttpError(400, "Select a strategy option before waiving this version");
    }

    const claim = await tx.strategyVersion.updateMany({
      where: { id: versionId, courseId, approvalStatus: { in: ["STALE"] } },
      data: { approvalStatus: "WAIVED", approvedAt: new Date() },
    });
    if (claim.count !== 1) throw new CodedHttpError(409, "STRATEGY_VERSION_CHANGED", STRATEGY_CHANGED_MESSAGE);
    await tx.course.update({
      where: { id: courseId },
      data: { approvedStrategyVersionId: versionId },
    });
    // B5.4-Fix1 (D31 / F54): a REPLACEMENT of the approved strategy stales the live scripts (and their decks / audio / videos) whose own outline recorded the replaced strategy, atomically
    // with the pointer move, under the Course lock already held. No-op for a first approval, a re-approval of the same strategy, or an outline that recorded no strategy.
    if (course.approvedStrategyVersionId && course.approvedStrategyVersionId !== versionId) {
      await staleDependentsForReplacedStrategy(tx, courseId, course.approvedStrategyVersionId);
    }
    const row = await tx.strategyVersion.findUnique({ where: { id: versionId } });
    const rowOptions = await tx.strategyOption.findMany({ where: { strategyVersionId: versionId } });
    return { waived: row ?? version, options: rowOptions };
  });
  return toWireStrategyVersion(waived, options);
}

/**
 * UX-3C.5A.4A.2b (F29). Strategy currency for an Outline. The durable relationship is OutlineVersion.strategyVersionId (written by handleOutlineSuccess from the job's input snapshot and
 * copied unchanged by forkDraftFromCurrent). Called under the Course lock. An Outline whose strategyVersionId is NULL (legacy/seeded rows; the supported "no strategy recorded" shape) is
 * not checked - no parent identifier is ever invented. Otherwise the referenced Strategy must (a) exist on the same course, (b) still be APPROVED or WAIVED (STALE/IN_REVIEW is invalid),
 * (c) be built on the CURRENT canonical brief, and (d) still be the course's approved-strategy pointer (a replaced strategy is superseded). Any failure -> 409 OUTLINE_STRATEGY_BASIS_INVALID;
 * nothing is rebased and historical outlines stay readable.
 */
export async function assertStrategyBasisForOutline(
  tx: Tx,
  params: { courseId: string; strategyVersionId: string | null; approvedStrategyVersionId: string | null; currentCanonicalId: string | null },
): Promise<void> {
  if (!params.strategyVersionId) return;
  const invalid = (why: string) =>
    new CodedHttpError(409, "OUTLINE_STRATEGY_BASIS_INVALID", `This outline depends on a strategy that is no longer valid (${why}). Approve a current strategy and generate a new outline.`);
  const strategy = await tx.strategyVersion.findUnique({ where: { id: params.strategyVersionId } });
  if (!strategy || strategy.courseId !== params.courseId) throw invalid("it no longer exists");
  if (strategy.approvalStatus !== "APPROVED" && strategy.approvalStatus !== "WAIVED") throw invalid("it is not approved");
  if (!params.currentCanonicalId || strategy.canonicalBriefVersionId !== params.currentCanonicalId) throw invalid("its canonical brief was superseded");
  if (params.approvedStrategyVersionId !== strategy.id) throw invalid("a different strategy is now approved");
}

/**
 * Task 4 readiness gate (approved plan decision 8): a course is ready for
 * the next stage only if it has an explicit approved-strategy pointer AND
 * that version's own approval status is still live (APPROVED or WAIVED) -
 * STALE blocks even if the pointer itself hasn't been cleared, since a
 * later canonical-brief confirmation can supersede a previously-approved
 * strategy without immediately nulling out the pointer.
 */
export async function isOutlineReady(courseId: string): Promise<boolean> {
  const course = await prisma.course.findUnique({
    where: { id: courseId },
    include: { approvedStrategyVersion: true },
  });
  if (!course?.approvedStrategyVersionId || !course.approvedStrategyVersion) return false;
  return course.approvedStrategyVersion.approvalStatus === "APPROVED" || course.approvedStrategyVersion.approvalStatus === "WAIVED";
}

/** Research-run statuses that are live inputs (the same live set the canonical supersession cascade uses). */
const STRATEGY_RESEARCH_LIVE_STATUSES: readonly string[] = ["IN_REVIEW", "APPROVED", "WAIVED"];

/**
 * UX-3C.5A.4A.2a (D). A research run may feed a NEW Strategy job only if it is a live run (not STALE, not unfinished) built on the SAME canonical brief the strategy is being built on.
 * A run whose canonical basis is missing cannot be verified as compatible and is refused (fail closed). Pure; the caller supplies the already-loaded run and the canonical id, and has
 * already verified course ownership. Used at quote time (buildStrategyInputSnapshot) and again under the Course lock at job creation (generation.service.ts).
 */
export function assertResearchRunUsableForStrategy(
  run: { status: string; canonicalBriefVersionId: string | null },
  canonicalBriefVersionId: string,
): void {
  if (run.status === "STALE") {
    throw new CodedHttpError(409, "RESEARCH_RUN_STALE", "This research run is stale. Run research again on the current canonical brief before building a strategy from it.");
  }
  if (!STRATEGY_RESEARCH_LIVE_STATUSES.includes(run.status)) {
    throw new CodedHttpError(409, "RESEARCH_RUN_NOT_READY", "This research run is not ready to be used as a strategy input.");
  }
  if (run.canonicalBriefVersionId !== canonicalBriefVersionId) {
    throw new CodedHttpError(409, "RESEARCH_RUN_BASIS_MISMATCH", "This research run was not built on the course's current canonical brief and cannot be used as a strategy input.");
  }
}

export async function buildStrategyInputSnapshot(
  courseId: string,
  input: StartStrategyInput,
): Promise<Record<string, unknown>> {
  const canonical = await prisma.canonicalBriefVersion.findFirst({
    where: { courseId, status: { in: ["APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });
  if (!canonical) {
    throw new HttpError(400, "This course has no confirmed canonical brief to build a strategy from");
  }

  let researchRunId: string | null = null;
  // Phase 3 addition: the research run's own claims (text/type/confidence),
  // not just its id - the strategy prompt (providers/ai/prompts/
  // strategy.ts) needs the actual research findings to ground its options
  // in, the same way scripts.service.ts already inlines upstream content
  // for its own stage. Excludes claim ids/citation ids (not needed for the
  // model's reasoning; strategyAiOutputSchema never references a claim by
  // id).
  let researchClaimsSummary: { text: string; type: string; confidence: string | null }[] | null = null;
  if (input.researchRunId) {
    const run = await prisma.researchRun.findUnique({
      where: { id: input.researchRunId },
      include: { claims: true },
    });
    if (!run || run.courseId !== courseId) {
      throw new HttpError(404, "Research run not found");
    }
    assertResearchRunUsableForStrategy(run, canonical.id);
    researchRunId = run.id;
    researchClaimsSummary = run.claims
      .filter((c) => c.reviewStatus !== "ignored")
      .map((c) => ({ text: c.text, type: c.type, confidence: c.confidence }));
  }

  return {
    canonicalBriefVersionId: canonical.id,
    canonicalBriefContent: canonical.contentJson,
    researchRunId,
    researchClaimsSummary,
  };
}

/**
 * Worker stage-success handler for "strategy" - see
 * generation.worker.ts's transactional completion boundary. Creates the
 * StrategyVersion and >=2 StrategyOption rows from the provider's output.
 *
 * Task 3B hardening: "at least 2 genuinely distinct options" is a Task 3B
 * domain invariant, not just a mock-provider convention, so it
 * is validated here - before any row is written - rather than relied upon
 * from the provider. Two options are treated as the same option if their
 * `content` serializes identically; `content` (not `label`) is what the
 * comparison UI actually shows the user, so it is the natural identity
 * field for "distinct" here. Throwing GenerationValidationError inside this
 * transaction rolls back everything in it (see generation.worker.ts) and
 * the worker's existing catch maps it to FAILED_VALIDATION with the
 * reservation fully released - the same path a malformed request already
 * takes, not a parallel error system.
 */
/*
 * UX-3C.5A.4A.2a (E) - PREPARATION NOTE, NOT ACTIVE. This handler runs inside the worker success transaction, which already holds the GenerationJob lock; the Course lock must NOT be
 * taken here (that would acquire Course after GenerationJob). Required future change (deferred until durable paid-result publication safety exists, B2): when this transaction is
 * entered through a path that has ALREADY taken the Course lock first (the publication path of the later packets), read the current canonical brief with readCurrentCanonicalBrief
 * (courses.canonicalLock.ts) and, if snapshot.canonicalBriefVersionId is no longer its id, create the StrategyVersion with approvalStatus "STALE" (the paid result is retained) instead of
 * "IN_REVIEW"; allocate `version` from the maximum across all statuses (already the case below); and never write Course.approvedStrategyVersionId here. The row must never become the current
 * approved artifact on arrival. Until then this handler is unchanged.
 */
export async function handleStrategySuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  const snapshot =
    (job.inputSnapshot as { stageInput?: { canonicalBriefVersionId?: string; researchRunId?: string | null } } | null)
      ?.stageInput ?? {};
  const canonicalBriefVersionId = snapshot.canonicalBriefVersionId;
  if (!canonicalBriefVersionId) {
    throw new Error("strategy job is missing canonicalBriefVersionId in its input snapshot");
  }

  const optionsInput = (result.output.options as { label: string; content: StrategyOptionContent }[]) ?? [];

  if (optionsInput.length < 2) {
    throw new GenerationValidationError(
      `strategy provider output must include at least 2 options, got ${optionsInput.length}`,
    );
  }
  const seenContent = new Set<string>();
  for (const opt of optionsInput) {
    const key = JSON.stringify(opt.content);
    if (seenContent.has(key)) {
      throw new GenerationValidationError(
        "strategy provider output must include at least 2 genuinely distinct options, but two options had identical content",
      );
    }
    seenContent.add(key);
  }

  const previous = await tx.strategyVersion.findFirst({
    where: { courseId: job.courseId },
    orderBy: { version: "desc" },
  });
  const nextVersion = (previous?.version ?? 0) + 1;

  const created = await tx.strategyVersion.create({
    data: {
      courseId: job.courseId,
      canonicalBriefVersionId,
      researchRunId: snapshot.researchRunId ?? null,
      generationJobId: job.id,
      version: nextVersion,
      inputsJson: snapshot as Prisma.InputJsonValue,
      strategyJson: { optionCount: optionsInput.length } as Prisma.InputJsonValue,
      approvalStatus: "IN_REVIEW",
    },
  });

  for (const opt of optionsInput) {
    await tx.strategyOption.create({
      data: {
        strategyVersionId: created.id,
        label: opt.label,
        generatedContentJson: opt.content as unknown as Prisma.InputJsonValue,
      },
    });
  }

  return { targetType: "StrategyVersion", targetId: created.id };
}
