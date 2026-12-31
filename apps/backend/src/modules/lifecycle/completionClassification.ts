import type { Course, Prisma } from "@prisma/client";
import { verifyOriginalAcceptanceEvidence } from "./originalEvidence";
import { readCurrentCanonicalBrief } from "../courses/courses.canonicalLock";
import {
  findOutlineStrategyViolation,
  findScriptParentViolation,
  findStrategyBasisViolation,
  findVideoDependencyViolation,
} from "./dependencyValidators";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.5.4-Fix1 / D29. COMPLETION-TIME classification of the accepted, IMMUTABLE dependency snapshot of a dependent stage (script, slides, voice, video).
 *
 * Four SEMANTICALLY DISTINCT outcomes (never one lumped "409"):
 *   CURRENT       valid original basis, confirmed current                                   -> normal publication
 *   SUPERSEDED    valid original basis, CONFIRMED superseded by persisted live evidence     -> born-STALE publication
 *   UNVERIFIABLE  valid original basis, but the current state cannot be established from
 *                 persisted evidence (live evidence missing)                                -> born-STALE publication WHEN persistence is safe (`persistable`)
 *   CORRUPT       malformed, contradictory or invalid ORIGINAL accepted evidence            -> OPERATOR_HOLD (D30 / Fix2B)
 *   UNCONFIRMED   the ORIGINAL acceptance evidence (quote, snapshot copy, reservation ledger) does not agree, so integrity is NOT established (D39) -> OPERATOR_HOLD (Fix2B)
 * Fix2B: original-evidence integrity is verified FIRST (originalEvidence.ts). Consequently UNVERIFIABLE can only be reported for a job whose original evidence is confirmed valid, which is
 * what makes "release" (non-persistable) and "born-STALE" (persistable) safe: a missing row is then a fact about the LIVE course, not a symptom of damaged acceptance data.
 *
 * ORIGINAL-BASIS INTEGRITY is established from persisted evidence, not from the snapshot's shape alone: every id the snapshot froze is read back and the IMMUTABLE relations it implies
 * must hold (the lesson belongs to the job's course; the script / deck / audio belongs to the frozen lesson and course; a video's deck and audio share one script; a script job's lesson sits
 * in the frozen module which sits in the frozen outline version; a frozen non-null strategy agrees with the strategy the persisted outline recorded). A row that EXISTS but contradicts the
 * snapshot is CORRUPT original evidence. A row that is ABSENT is missing LIVE evidence (UNVERIFIABLE), never corruption.
 *
 * Only AFTER integrity passes are the live validators consulted, and only a reason from the fixed SUPERSESSION set is reported as SUPERSEDED. An unrecognised reason is never asserted as
 * supersession (it is UNVERIFIABLE). Transient database errors are NOT caught here: they propagate unchanged so they can never be mistaken for any of the four outcomes.
 *
 * STRATEGY. The authoritative strategy relationship is the persisted OutlineVersion.strategyVersionId (B5.3-Fix2); explicit null is exempt. The strategy a slides / script quote FROZE is a
 * consistency witness only: it can prove contradiction (CORRUPT) but a frozen value alone never supersedes a result whose persisted outline recorded no strategy. This keeps completion
 * symmetric with the strategy-replacement cascade (downstreamStaleness.staleDependentsForReplacedStrategy), which follows the same persisted relation. Acceptance (B5.3) is unchanged.
 * No fork ancestry is read anywhere in this file.
 */
export type BasisKind = "CURRENT" | "SUPERSEDED" | "UNVERIFIABLE" | "CORRUPT" | "UNCONFIRMED";
export interface BasisVerdict {
  kind: BasisKind;
  /** A fixed reason code (never user data). */
  reason: string | null;
  /** UNVERIFIABLE only: every row the new version references (foreign keys) still exists, so a historical STALE row can be written safely. */
  persistable: boolean;
}

const CURRENT: BasisVerdict = { kind: "CURRENT", reason: null, persistable: true };
const corrupt = (reason: string): BasisVerdict => ({ kind: "CORRUPT", reason, persistable: false });
const unconfirmed = (reason: string): BasisVerdict => ({ kind: "UNCONFIRMED", reason, persistable: false });
const superseded = (reason: string): BasisVerdict => ({ kind: "SUPERSEDED", reason, persistable: true });
const unverifiable = (reason: string, persistable: boolean): BasisVerdict => ({ kind: "UNVERIFIABLE", reason, persistable });

/** The ONLY validator reasons that confirm supersession. Anything else is not asserted as such. */
export const SUPERSESSION_REASONS: ReadonlySet<string> = new Set([
  "SCRIPT_NOT_APPROVED_POINTER",
  "SCRIPT_NOT_ELIGIBLE",
  "DECK_NOT_APPROVED_POINTER",
  "AUDIO_NOT_APPROVED_POINTER",
  "DECK_NOT_ELIGIBLE",
  "AUDIO_NOT_ELIGIBLE",
  "STRATEGY_BASIS_SUPERSEDED",
  "OUTLINE_NOT_ELIGIBLE",
]);
const fromReason = (reason: string): BasisVerdict => (SUPERSESSION_REASONS.has(reason) ? superseded(reason) : unverifiable(reason, true));

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const hasNullableString = (s: Record<string, unknown>, key: string): boolean => Object.prototype.hasOwnProperty.call(s, key) && (s[key] === null || isNonEmptyString(s[key]));

/** PURE. Is the ORIGINAL accepted snapshot well formed for its stage? Necessary, NOT sufficient: integrity is then checked against persisted rows. */
export function acceptedSnapshotIsWellFormed(stage: string, s: Record<string, unknown>): boolean {
  switch (stage) {
    case "script":
      return isNonEmptyString(s.lessonId) && isNonEmptyString(s.moduleId) && isNonEmptyString(s.outlineVersionId) && isNonEmptyString(s.canonicalBriefVersionId) && hasNullableString(s, "strategyVersionId");
    case "slides":
      return isNonEmptyString(s.lessonId) && isNonEmptyString(s.scriptVersionId) && hasNullableString(s, "strategyVersionId");
    case "voice":
      return isNonEmptyString(s.lessonId) && isNonEmptyString(s.scriptVersionId);
    case "video":
      return isNonEmptyString(s.lessonId) && isNonEmptyString(s.deckVersionId) && isNonEmptyString(s.audioVersionId);
    default:
      return false;
  }
}

const frozenStrategyOf = (s: Record<string, unknown>): string | null => (typeof s.strategyVersionId === "string" ? s.strategyVersionId : null);

export async function classifyDependentBasis(
  tx: Tx,
  job: { id: string; courseId: string; stage: string; quoteId: string; inputSnapshot: Prisma.JsonValue | null; createdAt: Date },
  course: Pick<Course, "id" | "workspaceId" | "approvedOutlineVersionId" | "approvedStrategyVersionId">,
): Promise<BasisVerdict> {
  const stageInput = ((job.inputSnapshot as { stageInput?: unknown } | null)?.stageInput ?? null) as Record<string, unknown> | null;
  if (!stageInput || typeof stageInput !== "object" || Array.isArray(stageInput) || !acceptedSnapshotIsWellFormed(job.stage, stageInput)) return corrupt("SNAPSHOT_SHAPE");
  const s = stageInput;
  const lessonId = s.lessonId as string;

  // D39: the ORIGINAL acceptance evidence first. Not established -> UNCONFIRMED (protective hold); the live course is not consulted on an untrustworthy basis.
  const evidence = await verifyOriginalAcceptanceEvidence(tx, job, course);
  if (!evidence.confirmed) return unconfirmed(`EVIDENCE_${evidence.reason}`);
  // Frozen canonical / strategy ids: a row that EXISTS but belongs to another course contradicts the snapshot (CORRUPT); an absent row is live evidence, handled below.
  if (typeof s.canonicalBriefVersionId === "string") {
    const frozenCanonical = await tx.canonicalBriefVersion.findUnique({ where: { id: s.canonicalBriefVersionId } });
    if (frozenCanonical && frozenCanonical.courseId !== job.courseId) return corrupt("CANONICAL_FOREIGN_COURSE");
  }
  if (frozenStrategyOf(s) !== null) {
    const frozenStrategy = await tx.strategyVersion.findUnique({ where: { id: frozenStrategyOf(s) as string } });
    if (frozenStrategy && frozenStrategy.courseId !== job.courseId) return corrupt("STRATEGY_FOREIGN_COURSE");
  }

  const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson) return unverifiable("LESSON_MISSING", false); // the new version's lesson foreign key cannot be satisfied
  if (lesson.courseId !== job.courseId) return corrupt("LESSON_FOREIGN_COURSE");

  switch (job.stage) {
    case "script": {
      const outlineVersionId = s.outlineVersionId as string;
      const moduleId = s.moduleId as string;
      const outline = await tx.outlineVersion.findUnique({ where: { id: outlineVersionId } });
      if (!outline) return unverifiable("OUTLINE_MISSING", false);
      if (outline.courseId !== job.courseId) return corrupt("OUTLINE_FOREIGN_COURSE");
      const mod = await tx.module.findUnique({ where: { id: moduleId } });
      if (mod && (mod.courseId !== job.courseId || mod.outlineVersionId !== outlineVersionId)) return corrupt("MODULE_CONTRADICTS_SNAPSHOT");
      if (lesson.moduleId !== moduleId) return corrupt("LESSON_NOT_IN_MODULE");
      const frozen = frozenStrategyOf(s);
      if (frozen !== null && outline.strategyVersionId !== null && frozen !== outline.strategyVersionId) return corrupt("FROZEN_STRATEGY_CONTRADICTS_OUTLINE");
      // Confirmed live supersession first.
      if (course.approvedOutlineVersionId !== outlineVersionId) return superseded("OUTLINE_REPLACED");
      const current = await readCurrentCanonicalBrief(tx, job.courseId);
      if (!current) return unverifiable("CANONICAL_UNREADABLE", true);
      if (current.id !== s.canonicalBriefVersionId) return superseded("CANONICAL_REPLACED");
      if (!["APPROVED", "WAIVED"].includes(outline.status)) return superseded("OUTLINE_NOT_ELIGIBLE");
      const strategy = await findOutlineStrategyViolation(tx, course, outline);
      if (strategy !== null) return fromReason(strategy);
      if (!mod) return unverifiable("MODULE_MISSING", true); // the module is read-only evidence; a script row does not reference it
      return CURRENT;
    }
    case "slides":
    case "voice": {
      const scriptVersionId = s.scriptVersionId as string;
      const script = await tx.scriptVersion.findUnique({ where: { id: scriptVersionId } });
      if (!script) return unverifiable("SCRIPT_MISSING", false);
      if (script.courseId !== job.courseId || script.lessonId !== lessonId) return corrupt("SCRIPT_CONTRADICTS_SNAPSHOT");
      const outline = await tx.outlineVersion.findUnique({ where: { id: script.outlineVersionId } });
      if (!outline) return unverifiable("OUTLINE_MISSING", true);
      const frozen = frozenStrategyOf(s);
      if (job.stage === "slides" && frozen !== null && outline.strategyVersionId !== null && frozen !== outline.strategyVersionId) return corrupt("FROZEN_STRATEGY_CONTRADICTS_OUTLINE");
      const parent = await findScriptParentViolation(tx, job.courseId, { lessonId, scriptVersionId });
      if (parent !== null) return fromReason(parent);
      const strategy = await findStrategyBasisViolation(tx, course, scriptVersionId);
      return strategy === null ? CURRENT : fromReason(strategy);
    }
    case "video": {
      const deckVersionId = s.deckVersionId as string;
      const audioVersionId = s.audioVersionId as string;
      const deck = await tx.slideDeckVersion.findUnique({ where: { id: deckVersionId } });
      const audio = await tx.audioVersion.findUnique({ where: { id: audioVersionId } });
      if (!deck || !audio) return unverifiable(!deck ? "DECK_MISSING" : "AUDIO_MISSING", false);
      if (deck.courseId !== job.courseId || deck.lessonId !== lessonId || audio.courseId !== job.courseId || audio.lessonId !== lessonId) return corrupt("PARENT_CONTRADICTS_SNAPSHOT");
      if (deck.scriptVersionId !== audio.scriptVersionId) return corrupt("DECK_AUDIO_SCRIPT_MISMATCH");
      const structural = await findVideoDependencyViolation(tx, job.courseId, { lessonId, deckVersionId, audioVersionId });
      if (structural !== null) return fromReason(structural);
      const strategy = await findStrategyBasisViolation(tx, course, deck.scriptVersionId);
      return strategy === null ? CURRENT : fromReason(strategy);
    }
    default:
      return corrupt("UNSUPPORTED_STAGE");
  }
}
