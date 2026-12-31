import type { Course, Prisma } from "@prisma/client";
import { COURSE_LANGUAGE_UNSUPPORTED_CODE, isEnglishCourseLanguage } from "@ai-course-builder/shared";
import { CodedHttpError } from "../../middleware/errorHandler";
import { readCurrentCanonicalBrief } from "../courses/courses.canonicalLock";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.3. Creation-time guards for NEW paid generation jobs and quotes (generic stages only).
 *
 * WHAT THIS IS NOT. Nothing here runs at completion/publication time and nothing here touches an ACCEPTED job: an accepted job keeps its immutable snapshot and its financial
 * rows, and its publication behaviour (assertCompletionConsistency, runCourseFirstCompletion, briefAnalysisPublication) is unchanged. A creation-time check can never prove
 * completion-time consistency (F14: a worker can still publish a dependent after a cascade's last statement).
 *
 * LOCKING. Every function below that takes a `tx` is called from createGenerationJob AFTER the Course row lock (FOR NO KEY UPDATE) and BEFORE the credit reservation, inside
 * the same transaction, so what it reads cannot be changed by another Course-locked writer (source writers, archive/restore, outline/strategy/canonical approval) before the
 * job row and the reservation commit. It takes NO further lock and reads only rows already protected by the Course lock (Course, SourceMaterial, OutlineVersion/Module/Lesson
 * structure written by Course-locked writers). Rows that are written WITHOUT the Course lock (Lesson approval pointers, Deck/Audio/Video status) are deliberately NOT validated
 * here - see the deferral list in the A.4B.3 report (slides / voice / video / script_edit dependency chains belong to A.4B.5).
 */

const stageInputOf = (quote: { costDriversJson: Prisma.JsonValue | null }): Record<string, unknown> | null => {
  const s = (quote.costDriversJson as { stageInput?: unknown } | null)?.stageInput;
  return s && typeof s === "object" && !Array.isArray(s) ? (s as Record<string, unknown>) : null;
};

const basisSuperseded = () =>
  new CodedHttpError(409, "QUOTE_BASIS_SUPERSEDED", "The course changed since this quote was created. Request a new quote and try again.");

/** D7: a locked Course row that is archived refuses NEW paid work. Reuses the archive predicate of assertCourseWritable (status ARCHIVED or archivedAt set). */
export function isCourseArchived(course: Pick<Course, "archivedAt" | "status">): boolean {
  return (course.archivedAt ?? null) !== null || course.status === "ARCHIVED";
}
export function archivedCourseError(): CodedHttpError {
  return new CodedHttpError(409, "COURSE_ARCHIVED", "This course is archived. Restore it before generating new content.");
}

/**
 * R5.FIX (approved English-only decision). Generation for a course STORED in another language is refused for both the quote and the acceptance (this guard runs inside
 * assertGenericCreationValid, under the Course lock, before any reservation). Stored data is never converted. A missing / non-string value is not treated as a
 * non-English language (legacy fixtures and rows without the column are unaffected); only an explicit non-English value blocks.
 */
export function assertCourseLanguageSupported(course: { language?: unknown }): void {
  if (typeof course.language === "string" && !isEnglishCourseLanguage(course.language)) {
    throw new CodedHttpError(409, COURSE_LANGUAGE_UNSUPPORTED_CODE, "This course is not in English. English is the only supported course language right now, so generation is unavailable for it.");
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// G-C: outline_module / outline_lesson target editability
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Completion refuses (COMPLETION_TARGET_PROTECTED) any targeted regeneration whose outline version is not an IN_REVIEW draft, AFTER the provider was paid for. A new quote or job
 * for such a target is therefore known-incompatible at acceptance time and is refused up front. The quote's recorded outlineVersionId is the target; a missing id fails closed.
 * Accepted jobs are not re-checked here (their completion-time contract is unchanged).
 */
export async function assertOutlineTargetEditable(
  db: Pick<Prisma.TransactionClient, "outlineVersion">,
  courseId: string,
  stage: string,
  stageInput: Record<string, unknown> | null | undefined,
): Promise<void> {
  if (stage !== "outline_module" && stage !== "outline_lesson") return;
  const outlineVersionId = typeof stageInput?.outlineVersionId === "string" ? stageInput.outlineVersionId : null;
  if (!outlineVersionId) throw basisSuperseded();
  const version = await db.outlineVersion.findUnique({ where: { id: outlineVersionId } });
  if (!version || version.courseId !== courseId) throw basisSuperseded();
  if (version.status !== "IN_REVIEW") {
    throw new CodedHttpError(409, "OUTLINE_NOT_EDITABLE", "This outline version is no longer an editable draft, so it cannot be regenerated. Create a new outline draft first.");
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// D6 / F10 / F25: source freshness against the quote's frozen EFFECTIVE inputs
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * EFFECTIVE-INPUT CONTRACT (verified end to end against the real execution path; nothing here is assumed):
 *
 *  - Source of truth: SourceMaterial rows with status READY (`findMany({ where: { courseId, status: "READY" } })`, NO orderBy: the order a fresh read returns is unspecified).
 *  - The builders freeze a COPY into the quote (costDriversJson.stageInput), the job copies the quote verbatim (inputSnapshot), and the worker/provider read ONLY that snapshot.
 *    No execution-time code rereads SourceMaterial (the only readers are the two snapshot builders and the sources service), and no uploaded file content is ever read, so an
 *    accepted job's inputs are immutable by construction; later source edits can only affect UNCONSUMED quotes.
 *  - brief_analysis: the provider prompt is `JSON.stringify(stageInput.sourceMaterials)` - each element { kind, title, url, noteText } serialised VERBATIM (no trim, no Unicode
 *    normalisation, null is `null` and "" is `""`, i.e. different text). `sourceMaterialIds` is NOT sent to the provider but is frozen provenance evidence (which sources this
 *    analysis covered), so identity matters too. => compare per id, each of the four fields with STRICT equality. The order of the frozen array is what the provider receives and
 *    is immutable; the order of a fresh unordered read carries no information, so order is NOT a staleness signal.
 *  - script: the prompt receives `sourceMaterialKeys[].label` only, joined verbatim with ", " after dropping labels that are the EMPTY string (a falsy filter); label = title ?? id.
 *    The provider-facing string is therefore an ORDERED sequence: the frozen array order IS the order the model receives, and it is immutable for an accepted job. A multiset of
 *    labels is NOT equivalent to that string (A.4B.3-Fix2 / F26): it cannot see labels exchanged between ids, a source replaced by another with the same label, or any membership
 *    change with an identical label multiset. The quote also freezes each label under its SOURCE ID, so the frozen entries are the source SET (identity + effective label) the
 *    quote was priced and built from. => the current evidence is RECONSTRUCTED from the frozen identity and frozen order: for every frozen id, in frozen order, take that source's
 *    CURRENT label; the current READY set must contain exactly the frozen ids (no frozen id missing or no longer READY, no additional READY source). The reconstructed ordered label
 *    sequence must equal the frozen one with strict string equality. The order of the fresh unordered read is NEVER consulted (it is not a signal); kind, url, noteText and file
 *    content are not sent to the model and never invalidate. Ids are not provider text, but they are the frozen source identity, so a membership change refuses even when the
 *    provider text would happen to be identical (conservative direction: the caller only has to request a new quote).
 *  - Unsupported (therefore NOT applied) equivalences: trimming, Unicode normalisation and null-vs-empty equivalence. They were assumed in A.4B.3 and are contradicted by the code.
 *  - Every other generic stage freezes no source evidence: there is nothing to compare for them (reported as a gap; nothing is fabricated).
 * Missing, malformed or duplicate frozen evidence for a stage that requires it FAILS CLOSED (QUOTE_BASIS_SUPERSEDED).
 */
interface CurrentSource { id: string; kind: string; title: string | null; url: string | null; noteText: string | null }

const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
const SUMMARY_KEYS = ["kind", "title", "url", "noteText"] as const;

/** Exactly what the brief_analysis prompt serialises for one source (verbatim values, fixed key order for comparison only). */
export const briefEffectiveSummary = (s: { kind: string | null; title: string | null; url: string | null; noteText: string | null }): string =>
  JSON.stringify([s.kind, s.title, s.url, s.noteText]);

/** id -> effective summary, or null when the frozen evidence is missing / malformed / duplicated (fail closed). */
export function frozenBriefEvidence(stageInput: Record<string, unknown> | null): Map<string, string> | null {
  const ids = stageInput?.sourceMaterialIds;
  const summaries = stageInput?.sourceMaterials;
  if (!Array.isArray(ids) || !Array.isArray(summaries) || ids.length !== summaries.length) return null;
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const s = summaries[i] as Record<string, unknown> | null;
    if (typeof id !== "string" || id.length === 0 || out.has(id) || !s || typeof s !== "object" || Array.isArray(s)) return null;
    if (!SUMMARY_KEYS.every((k) => k in s && isStringOrNull(s[k]))) return null;
    out.set(id, briefEffectiveSummary(s as { kind: string | null; title: string | null; url: string | null; noteText: string | null }));
  }
  return out;
}

export interface FrozenScriptSource { id: string; label: string }

/** The frozen script source entries in FROZEN ORDER (the order the provider receives), or null when the evidence is missing / malformed / has duplicate ids (fail closed). */
export function frozenScriptSources(stageInput: Record<string, unknown> | null): FrozenScriptSource[] | null {
  const keys = stageInput?.sourceMaterialKeys;
  if (!Array.isArray(keys)) return null;
  const seen = new Set<string>();
  const out: FrozenScriptSource[] = [];
  for (const k of keys) {
    const key = k as { id?: unknown; label?: unknown } | null;
    if (!key || typeof key.id !== "string" || key.id.length === 0 || seen.has(key.id) || typeof key.label !== "string") return null;
    seen.add(key.id);
    out.push({ id: key.id, label: key.label });
  }
  return out;
}

/** What the script prompt renders from an ordered label sequence (empty-string labels are dropped exactly as the prompt does; whitespace-only labels are kept). */
export const scriptProviderText = (labels: readonly string[]): string => labels.filter((l) => l !== "").join(", ");

/**
 * Reconstructs the CURRENT labels in FROZEN order from the frozen identities, or null when the current READY set is not exactly the frozen id set. `current` maps READY source id
 * to its current label (title ?? id); its iteration order is irrelevant by construction.
 */
export function reconstructScriptLabels(frozen: readonly FrozenScriptSource[], current: ReadonlyMap<string, string>): string[] | null {
  if (current.size !== frozen.length) return null;
  const out: string[] = [];
  for (const f of frozen) {
    const label = current.get(f.id);
    if (label === undefined) return null;
    out.push(label);
  }
  return out;
}

export const SOURCE_FROZEN_STAGES: ReadonlySet<string> = new Set(["brief_analysis", "script"]);

/** Pure comparisons (exported for tests). */
export function briefEvidenceEqual(frozen: Map<string, string>, current: Map<string, string>): boolean {
  if (frozen.size !== current.size) return false;
  for (const [id, summary] of frozen) if (current.get(id) !== summary) return false;
  return true;
}
export function scriptEvidenceEqual(frozen: readonly FrozenScriptSource[], current: ReadonlyMap<string, string>): boolean {
  const reconstructed = reconstructScriptLabels(frozen, current);
  return reconstructed !== null && reconstructed.every((label, i) => label === frozen[i]!.label);
}

/**
 * Called under the Course lock. The current READY set is read AFTER the lock, and every SourceMaterial writer takes that same lock first (A.4B.2), so the set cannot change
 * between this read and the job commit. A meaningful change refuses with 409 QUOTE_SOURCES_CHANGED ("invalidates" the unconsumed quote: no quote row is rewritten - there is no
 * status column to write without a migration - it simply can never be consumed). Changes to fields the stage never sends do not refuse.
 */
export async function assertSourcesFresh(
  tx: Pick<Prisma.TransactionClient, "sourceMaterial">,
  courseId: string,
  quote: { stage: string; costDriversJson: Prisma.JsonValue | null },
): Promise<void> {
  if (!SOURCE_FROZEN_STAGES.has(quote.stage)) return;
  const changed = () => new CodedHttpError(409, "QUOTE_SOURCES_CHANGED", "The course sources changed since this quote was created. Request a new quote and try again.");
  const stageInput = stageInputOf(quote);
  if (quote.stage === "brief_analysis") {
    const frozen = frozenBriefEvidence(stageInput);
    if (!frozen) throw basisSuperseded(); // required evidence missing or malformed: fail closed, nothing is invented
    const rows = (await tx.sourceMaterial.findMany({ where: { courseId, status: "READY" } })) as CurrentSource[];
    const current = new Map<string, string>();
    for (const r of rows) current.set(r.id, briefEffectiveSummary({ kind: r.kind, title: r.title ?? null, url: r.url ?? null, noteText: r.noteText ?? null }));
    if (!briefEvidenceEqual(frozen, current)) throw changed();
    return;
  }
  const frozen = frozenScriptSources(stageInput);
  if (!frozen) throw basisSuperseded();
  const rows = (await tx.sourceMaterial.findMany({ where: { courseId, status: "READY" } })) as CurrentSource[];
  const current = new Map<string, string>();
  for (const r of rows) current.set(r.id, r.title ?? r.id);
  if (!scriptEvidenceEqual(frozen, current)) throw changed();
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// D4: script (the one downstream stage whose whole frozen chain is protected by the Course lock)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * A script quote freezes { lessonId, moduleId, outlineVersionId, canonicalBriefVersionId }. Course.approvedOutlineVersionId and the current canonical brief are written by
 * Course-locked writers, and Module/Lesson structure by Course-locked outline writers, so the whole chain can be verified authoritatively here. Anything missing, mismatched or
 * no longer current is refused with the existing QUOTE_BASIS_SUPERSEDED; frozen ids are never replaced by current ones.
 */
export async function assertScriptBasisCurrent(
  tx: Tx,
  course: Pick<Course, "id" | "approvedOutlineVersionId">,
  quote: { stage: string; costDriversJson: Prisma.JsonValue | null },
): Promise<void> {
  if (quote.stage !== "script") return;
  const s = stageInputOf(quote);
  const lessonId = s?.lessonId;
  const moduleId = s?.moduleId;
  const outlineVersionId = s?.outlineVersionId;
  const canonicalId = s?.canonicalBriefVersionId;
  if (typeof lessonId !== "string" || typeof moduleId !== "string" || typeof outlineVersionId !== "string" || typeof canonicalId !== "string") throw basisSuperseded();
  if (course.approvedOutlineVersionId !== outlineVersionId) throw basisSuperseded();
  const mod = await tx.module.findUnique({ where: { id: moduleId } });
  if (!mod || mod.courseId !== course.id || mod.outlineVersionId !== outlineVersionId) throw basisSuperseded();
  const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== course.id || lesson.moduleId !== moduleId) throw basisSuperseded();
  const current = await readCurrentCanonicalBrief(tx, course.id);
  if (!current || current.id !== canonicalId) throw basisSuperseded();
}
