import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  hasUnresolvedOutcomesConflict,
  learningOutcomesSchema,
  outcomesEqual,
  readCanonicalOutcomes,
  withCanonicalOutcomes,
  type CanonicalBriefVersion,
  type CanonicalBriefVersionRole,
  type CanonicalBriefVersionsResponse,
  type CanonicalSeedProvenance,
  type HideCanonicalBriefFromHistoryResponse,
  type ResolveOutcomesConflictRequest,
  type SaveLearningOutcomesOutcome,
  type SaveLearningOutcomesRequest,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { assertCourseWritable, readCurrentCanonicalBrief, withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import { isLearningOutcomesExecutionAvailable } from "../generation/learningOutcomesGate";
import { allocateNextCanonicalVersionNumber, assertCanonicalIntakeBasisCurrent, assertNoActiveBriefAnalysis } from "./canonicalBrief.lifecycle";
import { outcomesSha256, seedManualFork, type SeedPredecessorRow } from "./canonicalBrief.seed";
import { readSeedPredecessorRow } from "./canonicalBrief.predecessor";
import { HIDE_REFUSAL_MESSAGE, evaluateHideEligibility } from "./canonicalBrief.historyVisibility";
import { REVISION_BUMP, assertCanonicalVersionCurrent, assertExpectedRevision, revisionOf, loadFull, readSeedProvenance, toWireCanonicalBriefVersion, type CanonicalBriefRow } from "./canonicalBrief.service";

/**
 * UX-3C.5C/5D. The unconfirmed-DRAFT lifecycle of the canonical Brief: historical reads, the manual Learning Outcomes edit (which forks a replacement draft from a
 * confirmed version on first save), safe discard and explicit conflict resolution.
 *
 * Invariants (all enforced under the Course lock, Course FIRST, exactly like every other canonical mutation):
 *   - A confirmed (APPROVED / WAIVED) row is never modified here. A fork creates a NEW IN_REVIEW row with a newly allocated monotonic version number.
 *   - Nothing here touches a quote, a reservation, a ledger entry, a job, a provider, or any downstream row. Only an explicit confirmation runs the cascade.
 *   - The revision is the only concurrency token for a change: content equality is never trusted (ABA).
 *   - Historical reads (versions, detail) take no lock and work for archived courses.
 */

type Tx = Prisma.TransactionClient;

const HISTORY_LIMIT = 50;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Reads (D2)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

function roleOf(row: CanonicalBriefRow, ids: { confirmedId: string | null; activeDraftId: string | null }): CanonicalBriefVersionRole {
  if (row.id === ids.confirmedId) return "current_confirmed";
  if (row.id === ids.activeDraftId) return "active_draft";
  if (row.discardedAt) return "discarded_draft";
  if (row.status === "STALE") return "superseded";
  return "other";
}

/**
 * Compact, owner-scoped version history. Archived courses stay readable. No lock, no write, no provider, no job.
 *
 * R5.FIX5.B. Versions removed from history (`historyHiddenAt`) are EXCLUDED here, before the page limit is applied. Every number the user sees is `displayNumber`: the row's rank among
 * the course's visible versions ordered by the immutable `version`, computed by the database over the COMPLETE visible history (never from the loaded page). The confirmed version, the
 * active draft, the page, the ranks and the visible count are all read inside ONE RepeatableRead snapshot, so they can never disagree with each other.
 */
export async function getCanonicalBriefVersions(workspaceId: string, courseId: string, options: { before?: number } = {}): Promise<CanonicalBriefVersionsResponse> {
  await getOwnedCourse(workspaceId, courseId); // ownership (a foreign or unknown course is the same 404); the archived state is read INSIDE the snapshot below
  // FIX1 (section 11). The authoritative rows are read by their OWN queries, never inferred from a bounded slice: the current confirmed version (highest APPROVED / WAIVED - the exact
  // definition downstream stages use), the active draft (highest IN_REVIEW above it) and the latest visible version. They are ALWAYS on the first page, however many versions exist, so a
  // long history can neither hide the confirmed content nor mislabel a role. Older history is paged by a version cursor (the immutable `version`, never the display number).
  const snapshot = await prisma.$transaction(
    async (tx) => {
      // R5.FIX5.F (D7): the archived state decides `canRemoveFromHistory` for every row, so it is read in the SAME RepeatableRead snapshot as the rows and is part of the token.
      const courseRow = await tx.course.findUnique({ where: { id: courseId }, select: { archivedAt: true, status: true } });
      const archived = courseRow === null || courseRow.archivedAt !== null || courseRow.status === "ARCHIVED";
      const [confirmedRow, latestRow] = await Promise.all([
        tx.canonicalBriefVersion.findFirst({ where: { courseId, status: { in: ["APPROVED", "WAIVED"] } }, orderBy: { version: "desc" } }),
        tx.canonicalBriefVersion.findFirst({ where: { courseId, historyHiddenAt: null }, orderBy: { version: "desc" } }),
      ]);
      const draftRow = await tx.canonicalBriefVersion.findFirst({
        where: { courseId, status: "IN_REVIEW", ...(confirmedRow ? { version: { gt: confirmedRow.version } } : {}) },
        orderBy: { version: "desc" },
      });
      const before = options.before;
      const page = await tx.canonicalBriefVersion.findMany({
        where: { courseId, historyHiddenAt: null, ...(before !== undefined ? { version: { lt: before } } : {}) },
        orderBy: { version: "desc" },
        take: HISTORY_LIMIT + 1,
      });
      const truncated = page.length > HISTORY_LIMIT;
      const pageRows = truncated ? page.slice(0, HISTORY_LIMIT) : page;
      const byId = new Map<string, CanonicalBriefRow>(pageRows.map((r) => [r.id, r]));
      // SUPPLEMENTAL rows (R5.FIX5.F, D3): the confirmed version, the active draft and the latest visible version are ALWAYS delivered with the first page even when they are older than the
      // page's natural window. They are listed explicitly so a client never has to infer them; such a row legitimately appears again at its natural position on a later page.
      const supplementalVersionIds: string[] = [];
      if (before === undefined) {
        for (const pinned of [confirmedRow, draftRow, latestRow]) {
          if (pinned && pinned.historyHiddenAt === null && !pageRows.some((r) => r.id === pinned.id) && !supplementalVersionIds.includes(pinned.id)) supplementalVersionIds.push(pinned.id);
          if (pinned && pinned.historyHiddenAt === null) byId.set(pinned.id, pinned);
        }
      }
      const rows = [...byId.values()].sort((a, b) => b.version - a.version);
      const ids = rows.map((r) => r.id);
      // Prisma.join is the documented way to bind a list of values in a tagged raw query (no array-typed parameter is relied on).
      const ranks =
        ids.length === 0
          ? []
          : await tx.$queryRaw<{ id: string; displayNumber: number }[]>`
              SELECT t."id", t."displayNumber"
              FROM (
                SELECT "id", (ROW_NUMBER() OVER (ORDER BY "version" ASC))::int AS "displayNumber"
                FROM "CanonicalBriefVersion"
                WHERE "courseId" = ${courseId} AND "historyHiddenAt" IS NULL
              ) t
              WHERE t."id" IN (${Prisma.join(ids)})`;
      const visibleCount = await tx.canonicalBriefVersion.count({ where: { courseId, historyHiddenAt: null } });
      // A NON-persisted, deterministic fingerprint of the complete VISIBLE history as presented: membership, order, status and discard state of every visible row (hashed in the database, so
      // only 32 hex characters leave it), plus which rows are the confirmed version and the active draft. It is computed inside the same snapshot, does not depend on the page boundaries
      // and changes whenever a rank, a role or an eligibility could have changed. Clients compare it before merging pages loaded by different requests.
      const [{ digest }] = await tx.$queryRaw<{ digest: string }[]>`
        SELECT md5(COALESCE(string_agg("id" || ':' || "status"::text || ':' || (CASE WHEN "discardedAt" IS NULL THEN '0' ELSE '1' END), ',' ORDER BY "version" ASC), '')) AS digest
        FROM "CanonicalBriefVersion"
        WHERE "courseId" = ${courseId} AND "historyHiddenAt" IS NULL`;
      // Fixed-field serialization: the digest is fixed-length hex, ids are cuids (no "|"), and the archived flag is a single digit, so no two different inputs share a serialization.
      const historyToken = createHash("sha256").update(`${digest}|${confirmedRow?.id ?? ""}|${draftRow?.id ?? ""}|${archived ? 1 : 0}`).digest("hex").slice(0, 32);
      return {
        archived,
        supplementalVersionIds,
        historyToken,
        confirmedVersion: confirmedRow?.version ?? null,
        rows,
        ranks: new Map(ranks.map((r) => [r.id, Number(r.displayNumber)])),
        visibleCount,
        confirmedId: confirmedRow?.id ?? null,
        activeDraftId: draftRow?.id ?? null,
        latestId: latestRow?.id ?? null,
        nextBefore: truncated ? pageRows[pageRows.length - 1]!.version : null,
        truncated,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 10000 },
  );
  const ids = { confirmedId: snapshot.confirmedId, activeDraftId: snapshot.activeDraftId };
  const aiAvailable = isLearningOutcomesExecutionAvailable();
  const versions = [];
  for (const row of snapshot.rows) {
    const displayNumber = snapshot.ranks.get(row.id);
    // Fail closed: a row without a visible rank is never shown with an invented number.
    if (displayNumber === undefined) continue;
    const provenance = readSeedProvenance(row);
    // The SAME function the mutation uses, over the SAME snapshot (R5.FIX5.D). The mutation still re-validates under the Course lock; an archived course never offers removal.
    const canRemoveFromHistory =
      !snapshot.archived &&
      evaluateHideEligibility(
        { id: row.id, version: row.version, status: row.status, discardedAt: row.discardedAt, historyHiddenAt: row.historyHiddenAt },
        { confirmedId: snapshot.confirmedId, confirmedVersion: snapshot.confirmedVersion, activeDraftId: snapshot.activeDraftId },
      ).eligible;
    versions.push({
      id: row.id,
      version: row.version,
      displayNumber,
      canRemoveFromHistory,
      status: row.status.toLowerCase(),
      role: roleOf(row, ids),
      revision: row.revision ?? 1,
      basisBriefVersionId: row.basisBriefVersionId,
      createdAt: row.createdAt.toISOString(),
      confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
      discardedAt: row.discardedAt ? row.discardedAt.toISOString() : null,
      seedSource: provenance ? provenance.source : null,
      hasUnresolvedConflict: hasUnresolvedOutcomesConflict(provenance),
    });
  }
  return {
    currentConfirmedId: snapshot.confirmedId,
    activeDraftId: snapshot.activeDraftId,
    latestId: snapshot.latestId,
    versions,
    truncated: snapshot.truncated,
    nextBefore: snapshot.nextBefore,
    nextDraftDisplayNumber: snapshot.visibleCount + 1,
    historyToken: snapshot.historyToken,
    supplementalVersionIds: snapshot.supplementalVersionIds,
    capabilities: { aiOutcomes: { available: aiAvailable, reason: aiAvailable ? null : "GATED" } },
  };
}

/** One historical version, course-scoped: an id that belongs to another course is indistinguishable from an id that does not exist (404). */
export async function getCanonicalBriefVersionDetail(workspaceId: string, courseId: string, versionId: string): Promise<CanonicalBriefVersion> {
  await getOwnedCourse(workspaceId, courseId);
  const row = await prisma.canonicalBriefVersion.findFirst({ where: { id: versionId, courseId } });
  if (!row) throw new HttpError(404, "Canonical brief version not found");
  // R5.FIX5.B. A version removed from history is no longer a user-facing version. Internal resolution (provenance, classification, downstream snapshots) reads the row by id through
  // its own paths and is unaffected; this user-facing read answers with a distinct, coded 404 so the client can move to a visible version instead of showing a generic failure.
  if (row.historyHiddenAt !== null) {
    throw new CodedHttpError(404, "CANONICAL_VERSION_REMOVED_FROM_HISTORY", "This version was removed from history.");
  }
  const { decisions, questions } = await loadFull(row.id);
  return toWireCanonicalBriefVersion(row, decisions, questions);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const revisionConflict = () =>
  new CodedHttpError(409, "CANONICAL_REVISION_CONFLICT", "This draft changed since you loaded it. Reload it and try again.");

async function readWire(tx: Tx, id: string): Promise<CanonicalBriefVersion> {
  const row = await tx.canonicalBriefVersion.findUniqueOrThrow({ where: { id } });
  const [decisions, questions] = await Promise.all([
    tx.recommendationDecision.findMany({ where: { canonicalBriefVersionId: id } }),
    tx.clarificationQuestion.findMany({ where: { canonicalBriefVersionId: id } }),
  ]);
  return toWireCanonicalBriefVersion(row, decisions, questions);
}

async function readOwnedVersion(tx: Tx, courseId: string, versionId: string): Promise<CanonicalBriefRow> {
  const row = await tx.canonicalBriefVersion.findUnique({ where: { id: versionId } });
  if (!row || row.courseId !== courseId) throw new HttpError(404, "Canonical brief version not found");
  return row;
}

function replaceOutcomes(row: CanonicalBriefRow, outcomes: readonly string[]): Prisma.InputJsonValue {
  return withCanonicalOutcomes(row.contentJson, outcomes) as Prisma.InputJsonValue;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Manual Learning Outcomes edit
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export async function saveLearningOutcomes(
  workspaceId: string,
  courseId: string,
  input: SaveLearningOutcomesRequest,
): Promise<{ outcome: SaveLearningOutcomesOutcome; canonicalBrief: CanonicalBriefVersion }> {
  return withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const base = await readOwnedVersion(tx, courseId, input.baseVersionId);
    // H15: no Outcomes write while an analysis is queued / running or its result is awaiting publication.
    await assertNoActiveBriefAnalysis(tx, courseId);

    // ---- editing the existing unconfirmed draft ----------------------------------------------------------------------------------------------------
    if (base.status === "IN_REVIEW") {
      await assertCanonicalVersionCurrent(tx, courseId, base);
      const currentOutcomes = readCanonicalOutcomes(base.contentJson);
      // UX-3C.5CD.FIX1 (F3). NO server-side replay: a draft that is one revision ahead and happens to hold the requested outcomes cannot be proven to be THIS request's
      // own write (an unrelated writer's identical or coincidental change looks the same, and no per-request evidence is persisted). It is a conservative conflict instead; the
      // client reconciles by reloading and comparing - it never claims a save the server did not confirm.
      assertExpectedRevision(base, input.expectedRevision);
      await assertCanonicalIntakeBasisCurrent(tx, course, base);
      if (hasUnresolvedOutcomesConflict(readSeedProvenance(base))) {
        throw new CodedHttpError(409, "OUTCOMES_CONFLICT_UNRESOLVED", "Resolve the Learning Outcomes conflict before editing the outcomes.");
      }
      if (outcomesEqual(currentOutcomes, input.outcomes)) {
        return { outcome: "unchanged" as const, canonicalBrief: await readWire(tx, base.id) };
      }
      await tx.canonicalBriefVersion.update({
        where: { id: base.id },
        data: { ...REVISION_BUMP, contentJson: replaceOutcomes(base, input.outcomes) },
      });
      return { outcome: "updated_draft" as const, canonicalBrief: await readWire(tx, base.id) };
    }

    // ---- first manual edit of a CONFIRMED version: fork a replacement draft ------------------------------------------------------------------------
    if (base.status === "APPROVED" || base.status === "WAIVED") {
      const confirmed = await readCurrentCanonicalBrief(tx, courseId);
      if (!confirmed || confirmed.id !== base.id) {
        throw new CodedHttpError(409, "CANONICAL_BASE_NOT_EDITABLE", "That is not the current confirmed brief. Reload and edit from the current version.");
      }
      const existingDraft = await tx.canonicalBriefVersion.findFirst({
        where: { courseId, status: "IN_REVIEW", version: { gt: base.version } },
        orderBy: { version: "desc" },
      });
      if (existingDraft) {
        // F3: whatever the existing draft is (including one this very request created before an ambiguous response), a second draft is never created and success is never
        // claimed without proof. The client reloads, finds the draft, and continues from it.
        throw new CodedHttpError(409, "CANONICAL_DRAFT_EXISTS", "A draft of this brief already exists. Open the draft to edit it.");
      }
      assertExpectedRevision(base, input.expectedRevision);
      await assertCanonicalIntakeBasisCurrent(tx, course, base);
      if (outcomesEqual(readCanonicalOutcomes(base.contentJson), input.outcomes)) {
        return { outcome: "unchanged" as const, canonicalBrief: await readWire(tx, base.id) };
      }

      const predecessor: SeedPredecessorRow = await readSeedPredecessorRow(tx, base);
      const seeded = seedManualFork({ confirmed: predecessor, outcomes: input.outcomes });
      const nextVersion = await allocateNextCanonicalVersionNumber(tx, courseId);
      const created = await tx.canonicalBriefVersion.create({
        data: {
          courseId,
          version: nextVersion,
          basisBriefVersionId: base.basisBriefVersionId,
          contentJson: seeded.contentJson as Prisma.InputJsonValue,
          aiAnalysisJson: base.aiAnalysisJson === null ? Prisma.JsonNull : (base.aiAnalysisJson as Prisma.InputJsonValue),
          status: "IN_REVIEW",
          seedProvenanceJson: seeded.provenance as unknown as Prisma.InputJsonValue,
          revision: 1,
        },
      });
      // The unchanged source basis keeps its analysis valid, so the manual fork preserves the applicable decisions and answers (a changed-basis analysis never does).
      const decisions = await tx.recommendationDecision.findMany({ where: { canonicalBriefVersionId: base.id } });
      if (decisions.length > 0) {
        await tx.recommendationDecision.createMany({
          data: decisions.map((d) => ({
            canonicalBriefVersionId: created.id,
            recommendationKey: d.recommendationKey,
            action: d.action,
            editedValueJson: d.editedValueJson === null ? Prisma.JsonNull : (d.editedValueJson as Prisma.InputJsonValue),
            decidedAt: d.decidedAt,
          })),
        });
      }
      const questions = await tx.clarificationQuestion.findMany({ where: { canonicalBriefVersionId: base.id } });
      if (questions.length > 0) {
        await tx.clarificationQuestion.createMany({
          data: questions.map((q) => ({
            canonicalBriefVersionId: created.id,
            question: q.question,
            reasonContext: q.reasonContext,
            answerText: q.answerText,
            status: q.status,
            answeredAt: q.answeredAt,
          })),
        });
      }
      // The draft slot changed: advance the confirmed row's revision so a stale first-save request can never create a second or a resurrected draft.
      await tx.canonicalBriefVersion.update({ where: { id: base.id }, data: REVISION_BUMP });
      return { outcome: "created_draft" as const, canonicalBrief: await readWire(tx, created.id) };
    }

    // ---- anything else is history ------------------------------------------------------------------------------------------------------------------
    await assertCanonicalVersionCurrent(tx, courseId, base); // STALE -> CANONICAL_VERSION_STALE
    throw new CodedHttpError(409, "CANONICAL_BASE_NOT_EDITABLE", "This brief version cannot be edited.");
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Discard
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Discards an UNCONFIRMED draft: IN_REVIEW -> STALE (the existing history transition) plus `discardedAt`. The row, its decisions and its answers stay readable; the
 * confirmed version is untouched (only its revision advances, so stale requests are refused); no downstream row is touched; the version number is never reused.
 *
 * Deliberately refused when the course has NO confirmed version: returning to "nothing" has unresolved product and lifecycle implications (the Brief stage would have no
 * authoritative version at all), so that case is reported rather than guessed.
 */
export async function discardCanonicalDraft(
  workspaceId: string,
  courseId: string,
  versionId: string,
  input: { expectedRevision: number },
): Promise<{ outcome: "discarded" | "replayed"; canonicalBrief: CanonicalBriefVersion }> {
  return withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const row = await readOwnedVersion(tx, courseId, versionId);
    if (row.discardedAt !== null) {
      // A discarded row only ever receives its discard bump, so "exactly one ahead" can only be this discard; the claim is about the persisted end state, not authorship.
      if (revisionOf(row) === input.expectedRevision + 1) return { outcome: "replayed" as const, canonicalBrief: await readWire(tx, row.id) };
      throw revisionConflict();
    }
    if (row.status !== "IN_REVIEW") {
      throw new CodedHttpError(409, "CANONICAL_NOT_A_DRAFT", "Only an unconfirmed draft can be discarded.");
    }
    await assertNoActiveBriefAnalysis(tx, courseId);
    await assertCanonicalVersionCurrent(tx, courseId, row);
    assertExpectedRevision(row, input.expectedRevision);
    const confirmed = await readCurrentCanonicalBrief(tx, courseId);
    if (!confirmed) {
      throw new CodedHttpError(409, "CANONICAL_DISCARD_NO_CONFIRMED", "There is no confirmed brief to return to. Re-run the analysis instead of discarding this draft.");
    }
    await tx.canonicalBriefVersion.update({
      where: { id: row.id },
      data: { ...REVISION_BUMP, status: "STALE", discardedAt: new Date() },
    });
    await tx.canonicalBriefVersion.update({ where: { id: confirmed.id }, data: REVISION_BUMP });
    return { outcome: "discarded" as const, canonicalBrief: await readWire(tx, row.id) };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Explicit conflict resolution
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export async function resolveOutcomesConflict(
  workspaceId: string,
  courseId: string,
  versionId: string,
  input: ResolveOutcomesConflictRequest,
): Promise<{ outcome: "resolved" | "replayed"; canonicalBrief: CanonicalBriefVersion }> {
  return withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const row = await readOwnedVersion(tx, courseId, versionId);
    if (row.status !== "IN_REVIEW") await assertCanonicalVersionCurrent(tx, courseId, row);
    if (row.status !== "IN_REVIEW") throw new CodedHttpError(409, "CANONICAL_NOT_A_DRAFT", "Only an unconfirmed draft has a conflict to resolve.");
    const provenance = readSeedProvenance(row);
    if (!provenance || provenance.outcomes.conflict === null) {
      throw new CodedHttpError(409, "OUTCOMES_NO_CONFLICT", "This draft has no Learning Outcomes conflict to resolve.");
    }
    if (provenance.outcomes.resolution !== null) {
      // FIX2 review: a replay must prove it is the SAME resolution - same choice AND the same resulting outcomes (a second tab choosing "manual" with different text is not a replay).
      const wouldChoose =
        input.choice === "use_setup" ? provenance.outcomes.conflict.setupOutcomes : input.choice === "preserve_brief" ? provenance.outcomes.conflict.briefOutcomes : input.outcomes;
      const wouldValid = learningOutcomesSchema.safeParse(wouldChoose);
      if (
        revisionOf(row) === input.expectedRevision + 1 &&
        provenance.outcomes.resolution.choice === input.choice &&
        wouldValid.success &&
        provenance.outcomes.resolution.resultSha256 === outcomesSha256(wouldValid.data)
      ) {
        return { outcome: "replayed" as const, canonicalBrief: await readWire(tx, row.id) };
      }
      throw new CodedHttpError(409, "OUTCOMES_CONFLICT_ALREADY_RESOLVED", "This Learning Outcomes conflict has already been resolved.");
    }
    await assertNoActiveBriefAnalysis(tx, courseId);
    await assertCanonicalVersionCurrent(tx, courseId, row);
    assertExpectedRevision(row, input.expectedRevision);
    await assertCanonicalIntakeBasisCurrent(tx, course, row);

    const chosen =
      input.choice === "use_setup" ? provenance.outcomes.conflict.setupOutcomes : input.choice === "preserve_brief" ? provenance.outcomes.conflict.briefOutcomes : input.outcomes!;
    const valid = learningOutcomesSchema.safeParse(chosen);
    if (!valid.success) {
      throw new CodedHttpError(409, "OUTCOMES_CHOICE_INVALID", "Those outcomes cannot be used as they are. Choose to write replacement outcomes instead.");
    }
    const next: CanonicalSeedProvenance = {
      ...provenance,
      outcomes: {
        ...provenance.outcomes,
        resolution: { choice: input.choice, resolvedAt: new Date().toISOString(), resultSha256: outcomesSha256(valid.data) },
      },
    };
    await tx.canonicalBriefVersion.update({
      where: { id: row.id },
      data: { ...REVISION_BUMP, contentJson: replaceOutcomes(row, valid.data), seedProvenanceJson: next as unknown as Prisma.InputJsonValue },
    });
    return { outcome: "resolved" as const, canonicalBrief: await readWire(tx, row.id) };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// R5.FIX5.B. Remove a historical version from the visible history (visibility flag only)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Sets `historyHiddenAt` on one superseded or discarded version. Course lock FIRST (the existing protocol); authoritative state and eligibility are re-read under it. It changes
 * NOTHING else: no content, no revision, no status, no pointer, no provenance, no StageProgress, no job / quote / checkpoint / provider attempt / ledger / reservation, no downstream row.
 * It does not call `assertNoActiveBriefAnalysis`: a running or publishing analysis only ever creates a NEWER row and never reads history visibility, so there is nothing to protect.
 *
 * Idempotent: an already-hidden row of this course returns `already_hidden` with the ORIGINAL timestamp, whatever its current role (the role was verified when it was first removed).
 * An archived course is refused first (409 COURSE_ARCHIVED) - including for a replay, because a replay is also a mutation request on an archived course.
 */
export async function hideCanonicalBriefFromHistory(
  workspaceId: string,
  courseId: string,
  versionId: string,
): Promise<HideCanonicalBriefFromHistoryResponse> {
  return withCourseLockedTransaction(prisma, workspaceId, courseId, (tx, course) => hideCanonicalBriefFromHistoryInTx(tx, course, courseId, versionId));
}

export async function hideCanonicalBriefFromHistoryInTx(
  tx: Tx,
  course: Parameters<typeof assertCourseWritable>[0],
  courseId: string,
  versionId: string,
): Promise<HideCanonicalBriefFromHistoryResponse> {
  assertCourseWritable(course);
  const row = await readOwnedVersion(tx, courseId, versionId);
  if (row.historyHiddenAt !== null) {
    return { outcome: "already_hidden", versionId: row.id, historyHiddenAt: row.historyHiddenAt.toISOString() };
  }
  const confirmed = await readCurrentCanonicalBrief(tx, courseId);
  const draft = await tx.canonicalBriefVersion.findFirst({
    where: { courseId, status: "IN_REVIEW", ...(confirmed ? { version: { gt: confirmed.version } } : {}) },
    orderBy: { version: "desc" },
  });
  const decision = evaluateHideEligibility(
    { id: row.id, version: row.version, status: row.status, discardedAt: row.discardedAt, historyHiddenAt: row.historyHiddenAt },
    { confirmedId: confirmed?.id ?? null, confirmedVersion: confirmed?.version ?? null, activeDraftId: draft?.id ?? null },
  );
  if (!decision.eligible) {
    const refusal = HIDE_REFUSAL_MESSAGE[decision.reason];
    throw new CodedHttpError(409, refusal.code, refusal.message);
  }
  const at = new Date();
  // Guarded update: the predicate repeats the eligibility facts that matter, so a row that changed between the read and the write (impossible under the lock, but cheap to prove) is
  // never flagged. Only ONE column is written; the revision is deliberately NOT bumped (history visibility is not content).
  const result = await tx.canonicalBriefVersion.updateMany({
    where: { id: row.id, courseId, historyHiddenAt: null, status: "STALE" },
    data: { historyHiddenAt: at },
  });
  if (result.count !== 1) {
    const current = await tx.canonicalBriefVersion.findUnique({ where: { id: row.id } });
    if (current?.historyHiddenAt) return { outcome: "already_hidden", versionId: row.id, historyHiddenAt: current.historyHiddenAt.toISOString() };
    throw new CodedHttpError(409, "CANONICAL_HIDE_NOT_HISTORICAL", "This version changed while it was being removed, so nothing was changed.");
  }
  return { outcome: "hidden", versionId: row.id, historyHiddenAt: at.toISOString() };
}
