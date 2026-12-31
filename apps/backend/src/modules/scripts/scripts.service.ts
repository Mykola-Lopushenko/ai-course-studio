import { randomUUID } from "node:crypto";
import type { ScriptVersion as PrismaScriptVersion, GenerationJob as PrismaGenerationJob, Prisma } from "@prisma/client";
import {
  scriptAiOutputSchema,
  isScriptContentMeaningfullyEquivalent,
  deriveManualEditSections,
  richDocToPlainText,
  canonicalizeRichTextDoc,
  resolveEffectiveRichTextDoc,
  scriptEditRequestInputSchema,
  extractRichTextSelection,
  richTextBlockAddressText,
  scriptEditAiOutputSchema,
  scriptEditProposalSchema,
} from "@ai-course-builder/shared";
import type {
  EditScriptInput,
  ScriptSection,
  ScriptSourceReference,
  ScriptVersion,
  ScriptRestorableContent,
  RichTextDoc,
  ScriptEditProposal,
  ScriptEditSelection,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { lockAndReadOwnedCourse, withIntakeTransaction } from "../courses/courses.intakeLock";
import { findScriptEditApplicationViolation, findStrategyBasisViolation } from "../lifecycle/dependencyValidators";
import { findScriptDeletionBlocker, isDependentScriptFkViolation } from "../lifecycle/scriptVersionDeletionGuard";
import { isScriptGenerationReady } from "../outline/outline.service";
import { staleDependentsForScriptVersions } from "../lifecycle/downstreamStaleness";
import { fencedApprove, moveLessonPointer, readLessonPointer, runCourseFirstApprovalTransaction } from "../lifecycle/approvalFence";
import { GenerationValidationError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";

type Tx = Prisma.TransactionClient;

/**
 * Task 5 section 12: a simple, documented default speaking-rate assumption
 * used only because no richer model exists yet - "use a simple documented
 * configurable/default speaking-rate assumption if none exists." 150 words
 * per minute is a commonly cited average spoken-narration rate. Duration is
 * always derived from this plus the deterministic word count; it is never
 * requested from (or trusted from) the AI provider - see
 * scriptAiOutputSchema's doc comment in packages/shared.
 */
const WORDS_PER_MINUTE = 150;

interface ScriptContentShape {
  lessonTitle: string;
  objectives: string[];
  content: string;
  sections: ScriptSection[];
  sourceReferences: ScriptSourceReference[];
  // TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT":
  // optional, additive - absent/null on every ScriptVersion written before
  // this task (and on any AI-generated version, which never writes this -
  // see handleScriptSuccess below) with no migration involved, since
  // `contentJson` is already a schema-less Prisma `Json?` column.
  richText: RichTextDoc | null;
}

function wordCountOf(content: string): number {
  const trimmed = content.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).length;
}

function durationSecondsOf(words: number): number {
  return Math.round((words / WORDS_PER_MINUTE) * 60);
}

/**
 * Task 6 addition: assigns a stable `section-<n>` id to any script section
 * that doesn't already have one, so every section can be targeted by a
 * slide-to-script mapping (see packages/shared's scriptSectionSchema `id`
 * field doc comment). Applied wherever a ScriptContentShape.sections array
 * is constructed or replaced (generation, manual edit) - a restored version
 * copies a prior version's contentJson verbatim, so its sections already
 * carry ids from whichever of those two paths produced them originally.
 * Idempotent: a section that already has an id keeps it, so re-running this
 * never renumbers (and so never silently invalidates) an existing mapping.
 */
function assignSectionIds(sections: ScriptSection[]): ScriptSection[] {
  return sections.map((section, index) => ({
    ...section,
    id: section.id ?? `section-${index + 1}`,
  }));
}

function toWireScriptVersion(row: PrismaScriptVersion): ScriptVersion {
  const content = (row.contentJson ?? {}) as Partial<ScriptContentShape>;
  return {
    id: row.id,
    lessonId: row.lessonId,
    courseId: row.courseId,
    outlineVersionId: row.outlineVersionId,
    generationJobId: row.generationJobId,
    version: row.version,
    lessonTitle: content.lessonTitle ?? "",
    objectives: content.objectives ?? [],
    content: content.content ?? "",
    sections: content.sections ?? [],
    sourceReferences: content.sourceReferences ?? [],
    richText: content.richText ?? null,
    instructions: row.instructions,
    status: row.status.toLowerCase() as ScriptVersion["status"],
    wordCount: row.wordCount,
    durationSeconds: row.durationSeconds,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Resolves the owning course, the Lesson, and its parent Module, and
 * confirms the lesson actually belongs to the course (404, not 403 - same
 * "don't confirm existence to the wrong caller" convention as every other
 * module's getOwned* helper).
 */
async function getOwnedLesson(workspaceId: string, courseId: string, lessonId: string) {
  await getOwnedCourse(workspaceId, courseId);
  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }
  return lesson;
}

/**
 * The highest internal `version` number that currently exists for this
 * lesson, irrespective of which version (if any) is *current*.
 *
 * TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT EVER
 * REUSING VERSION NUMBERS": this is NO LONGER the basis for allocating the
 * next version number - see `Lesson.lastScriptVersionNumber`'s doc comment
 * in schema.prisma for why `MAX(existing rows)` stopped being safe for that
 * once the highest-numbered row can legitimately be deleted. Every
 * version-creation path (editScriptVersion/handleScriptSuccess) now
 * allocates from that persistent counter instead. This function survives
 * only as the defensive fallback inside getCurrentScriptVersionRow below,
 * for a lesson whose current-pointer is unexpectedly null while
 * ScriptVersion rows already exist for it.
 */
async function getMaxScriptVersion(lessonId: string): Promise<PrismaScriptVersion | null> {
  return prisma.scriptVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
}

/**
 * Resolves the lesson's CURRENT ScriptVersion via the explicit
 * `Lesson.currentScriptVersionId` pointer - TASK "REDESIGN SCRIPT RESTORE -
 * SWITCH CURRENT VERSION INSTEAD OF COPYING IT". Before this pointer
 * existed, "current" was always INFERRED as the highest-version row
 * (see getMaxScriptVersion above); that inference is no longer correct once
 * Restore can make an older, lower-numbered version current without
 * creating a new row.
 *
 * The fallback to the highest-version row below is a defensive measure
 * only, for a lesson whose pointer is unexpectedly null while ScriptVersion
 * rows already exist for it (e.g. data from before this task's migration
 * backfill, or any gap the migration's backfill didn't anticipate). It is
 * never used to silently reconstruct "current" instead of trusting the
 * pointer in the ordinary case - every version-creation path below
 * (editScriptVersion/restoreScriptVersion/handleScriptSuccess) explicitly
 * sets this pointer whenever a lesson's current version changes, so once a
 * lesson has gone through any of those paths under this task, its pointer
 * is always authoritative and this fallback is simply never reached for it.
 */
async function getCurrentScriptVersionRow(lesson: {
  id: string;
  currentScriptVersionId: string | null;
}): Promise<PrismaScriptVersion | null> {
  if (lesson.currentScriptVersionId) {
    const current = await prisma.scriptVersion.findUnique({ where: { id: lesson.currentScriptVersionId } });
    if (current) {
      return current;
    }
  }
  return getMaxScriptVersion(lesson.id);
}

export async function listScriptVersions(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<{ versions: ScriptVersion[]; approvedVersionId: string | null }> {
  const lesson = await getOwnedLesson(workspaceId, courseId, lessonId);
  const versions = await prisma.scriptVersion.findMany({ where: { lessonId }, orderBy: { version: "desc" } });
  return { versions: versions.map(toWireScriptVersion), approvedVersionId: lesson.approvedScriptVersionId };
}

export async function getScriptVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<ScriptVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.scriptVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Script version not found");
  }
  return toWireScriptVersion(version);
}

/**
 * The "current" script is the ScriptVersion the explicit
 * `Lesson.currentScriptVersionId` pointer identifies (TASK "REDESIGN SCRIPT
 * RESTORE") - independent of which version (if any) is *approved*, exactly
 * like getCurrentOutlineVersion vs. Course.approvedOutlineVersionId.
 * Current is no longer necessarily the highest-version row - see
 * getCurrentScriptVersionRow's doc comment. Returns null (not a 404) when
 * the lesson has no script yet.
 */
export async function getCurrentScript(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<ScriptVersion | null> {
  const lesson = await getOwnedLesson(workspaceId, courseId, lessonId);
  const current = await getCurrentScriptVersionRow(lesson);
  return current ? toWireScriptVersion(current) : null;
}

/**
 * Task 5 section 5-6: resolves the Task 5 readiness gate and every piece of
 * authoritative context a script-generation job should be built from,
 * exactly once, at quote-creation time (same role as
 * buildOutlineInputSnapshot - see generation.service.ts's
 * estimateCreditsForStage). The client supplies only `lessonId` and
 * optional `instructions`; everything else (which outline version, which
 * module/lesson content, which brief/strategy/research) is resolved here,
 * server-side - section 6 is explicit that the client is never trusted for
 * outline/brief content.
 */
export async function buildScriptInputSnapshot(
  courseId: string,
  stageInput: { lessonId?: string; instructions?: string } | undefined,
): Promise<Record<string, unknown>> {
  const lessonId = stageInput?.lessonId;
  if (!lessonId) {
    throw new HttpError(400, "lessonId is required to generate a lesson script");
  }

  const ready = await isScriptGenerationReady(courseId);
  if (!ready) {
    throw new HttpError(
      400,
      "This course does not have an approved (or waived) outline yet; approve or waive an outline version before generating a lesson script",
    );
  }

  const course = await prisma.course.findUnique({ where: { id: courseId } });
  const outlineVersionId = course?.approvedOutlineVersionId ?? null;
  if (!outlineVersionId) {
    // Defensive - isScriptGenerationReady() already implies this is set.
    throw new HttpError(400, "This course does not have an approved outline version to build a script from");
  }

  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }
  const module = await prisma.module.findUnique({ where: { id: lesson.moduleId } });
  if (!module || module.outlineVersionId !== outlineVersionId) {
    // Section 2: reject a lesson that isn't part of the *current approved*
    // outline version - e.g. it belonged to an older, now-superseded
    // outline, or an outline that was never approved.
    throw new HttpError(400, "This lesson is not part of the currently approved outline version");
  }

  const canonical = await prisma.canonicalBriefVersion.findFirst({
    where: { courseId, status: { in: ["APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });
  if (!canonical) {
    throw new HttpError(400, "This course has no confirmed canonical brief to build a script from");
  }

  const outlineVersion = await prisma.outlineVersion.findUnique({ where: { id: outlineVersionId } });
  const strategyVersionId = course?.approvedStrategyVersionId ?? null;
  const researchRun = await prisma.researchRun.findFirst({
    where: { courseId, status: { in: ["IN_REVIEW", "APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });
  const sourceMaterials = await prisma.sourceMaterial.findMany({
    where: { courseId, status: "READY" },
  });

  // Task 10 (Outline Workspace), decision 3: "Scripts must continue to
  // receive the appropriate approved outline context, now including
  // lesson topics" - a minimal, explicitly-allowed Script service change
  // (decision 18's carve-out), not a Script workspace/UI change. Ordered,
  // plain titles only - the same MVP Topic shape persisted by
  // outline.service.ts.
  const lessonTopics = await prisma.topic.findMany({ where: { lessonId }, orderBy: { order: "asc" } });

  // TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS":
  // the Script prompt (prompts/script.ts) has always told Claude to
  // "respect the lesson's expected duration where one is given," but this
  // snapshot never actually included it - a genuine prompt/context
  // mismatch found by the prior audit, and a plausible contributor to an
  // unconstrained (and possibly truncated) response. `lesson.duration` is
  // the SAME authoritative, already-persisted field outline.service.ts's
  // own schema defines (outlineLessonSchema.duration, minutes, nullable) -
  // no new field/source is invented here. `lessonTargetWordCount` is
  // derived from it via the exact same 150-words/minute rule
  // durationSecondsOf() below already uses for deterministic duration
  // math, so the word-count target shown to Claude and the duration
  // computed from its actual output are always consistent with each
  // other. Null when the lesson has no duration set - the prompt (and
  // claudeProvider.ts's resolveMaxOutputTokensForStage) both handle a null
  // target gracefully rather than assuming one.
  const lessonDurationMinutes = lesson.duration ?? null;
  const lessonTargetWordCount =
    lessonDurationMinutes != null ? Math.round(lessonDurationMinutes * WORDS_PER_MINUTE) : null;

  return {
    lessonId,
    lessonTitle: lesson.title,
    lessonObjective: lesson.objective,
    lessonTopics: lessonTopics.map((t) => t.title),
    lessonDurationMinutes,
    lessonTargetWordCount,
    moduleId: module.id,
    moduleTitle: module.title,
    outlineVersionId,
    outlineTitle: outlineVersion?.title ?? null,
    canonicalBriefVersionId: canonical.id,
    canonicalBriefContent: canonical.contentJson,
    strategyVersionId,
    researchRunId: researchRun?.id ?? null,
    sourceMaterialKeys: sourceMaterials.map((s) => ({ id: s.id, label: s.title ?? s.id })),
    instructions: stageInput?.instructions ?? null,
  };
}

const SCRIPT_EDIT_BLOCK_CONTEXT_CHAR_LIMIT = 800;
const SCRIPT_EDIT_SIBLING_CONTEXT_CHAR_LIMIT = 300;

/**
 * Bounds a context string to `limit` characters, keeping a head and tail
 * slice with an ellipsis between them rather than a hard cutoff - "keep
 * surrounding context bounded, do not send the entire course unnecessarily"
 * (TASK "AI-ASSISTED SCRIPT EDITING") applied as a plain character cap on
 * each piece of context individually, not a token-accurate budget (the
 * pieces this bounds are deliberately small - one block's own text plus
 * its immediate siblings - so a simple character cap is sufficient here,
 * unlike `estimateInputTokensForPrompt` in generation.service.ts, which
 * does need a real token approximation for the billing ceiling).
 */
function truncateForContext(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const head = Math.ceil(limit / 2);
  const tail = limit - head;
  return `${trimmed.slice(0, head)}…${trimmed.slice(trimmed.length - tail)}`;
}

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": resolves the minimum server-side input
 * for a targeted "script_edit" generation - the sibling of
 * `buildScriptInputSnapshot` above for the new `script_edit` stage, not a
 * change to it or to whole-script generation.
 *
 * `stageInput` is the FULL raw client payload for this stage (`lessonId`,
 * `baseScriptVersionId`, the current working `RichTextDoc` - including any
 * unsaved manual edits, the selection, the command, and an optional custom
 * instruction) - validated here, in full, against the shared
 * `scriptEditRequestInputSchema` (richer than every other stage's ad hoc
 * field-by-field narrowing above, because this stage's input genuinely is
 * richer, and because that schema's own refinement already re-checks the
 * selection against the submitted document - one definition of "is this
 * selection valid", reused rather than duplicated).
 *
 * The selected text is deterministically extracted from THIS submitted
 * `workingDoc` - deliberately never from the lesson's persisted current
 * ScriptVersion, which `buildScriptInputSnapshot` and every other
 * resolver in this file otherwise always treats as authoritative. That
 * is because the Script editor may hold unsaved manual changes the
 * persisted version does not yet reflect; reading from persisted storage
 * here would silently operate on stale text whenever that's the case. Every
 * OTHER piece of context (lesson/module/outline/brief) is still resolved
 * authoritatively from IDs exactly as `buildScriptInputSnapshot` does -
 * the client is never trusted for THAT content, only for which passage of
 * its own already-submitted working document it wants revised.
 *
 * Deliberately lean compared to `buildScriptInputSnapshot`: no research/
 * strategy/source-material resolution - a short, selection-scoped revision
 * does not need it, and `prompts/scriptEdit.ts`'s prompt builder (unlike
 * `prompts/script.ts`) never reads any of it.
 *
 * The resolved `workingDoc` itself is deliberately NOT carried forward into
 * the returned snapshot (which becomes `GenerationQuote.costDriversJson`
 * and, verbatim, `GenerationJob.inputSnapshot`) - only the already-
 * extracted, already-bounded selected text and a small amount of
 * surrounding block context are. This is what keeps a potentially large
 * working document (the whole script) out of an audit/cost-driver JSON
 * blob.
 */
export async function buildScriptEditInputSnapshot(
  courseId: string,
  stageInput: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> {
  const parsed = scriptEditRequestInputSchema.safeParse(stageInput);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues.map((issue) => issue.message).join("; "));
  }
  const { lessonId, baseScriptVersionId, workingDoc, selection, command, instructions } = parsed.data;

  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }
  if (!lesson.currentScriptVersionId) {
    // There is nothing yet for a targeted edit to be scoped against - the
    // same precondition editScriptVersion itself already enforces for a
    // plain manual edit.
    throw new HttpError(400, "This lesson has no script yet to edit");
  }

  const module = await prisma.module.findUnique({ where: { id: lesson.moduleId } });
  const outlineVersion = module
    ? await prisma.outlineVersion.findUnique({ where: { id: module.outlineVersionId } })
    : null;
  const canonical = await prisma.canonicalBriefVersion.findFirst({
    where: { courseId, status: { in: ["APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });

  // Already validated by `scriptEditRequestInputSchema`'s own refinement
  // above (via this exact function) - calling it again here just forwards
  // the already-guaranteed-valid extracted text, not a second validation
  // pass.
  const extracted = extractRichTextSelection(workingDoc, selection);
  const selectedText = extracted.ok ? extracted.text : "";

  // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS": `selection`
  // now carries a `start.blockIndex`/`end.blockIndex` span rather than one
  // `blockIndex` - "the passage's own block" context given to the prompt
  // becomes the already-extracted `selectedText` itself (which already
  // joins every spanned block's text with "\n" - see
  // `extractRichTextSelection`), and the sibling context looks immediately
  // OUTSIDE the whole span, not just outside a single block.
  const blockText = truncateForContext(selectedText, SCRIPT_EDIT_BLOCK_CONTEXT_CHAR_LIMIT);
  const previousBlock = workingDoc.blocks[selection.start.blockIndex - 1];
  const nextBlock = workingDoc.blocks[selection.end.blockIndex + 1];
  const previousBlockText = previousBlock
    ? truncateForContext(richTextBlockAddressText(previousBlock), SCRIPT_EDIT_SIBLING_CONTEXT_CHAR_LIMIT)
    : null;
  const nextBlockText = nextBlock
    ? truncateForContext(richTextBlockAddressText(nextBlock), SCRIPT_EDIT_SIBLING_CONTEXT_CHAR_LIMIT)
    : null;

  return {
    lessonId,
    baseScriptVersionId,
    selection,
    command,
    instructions: instructions ?? null,
    selectedText,
    surroundingContext: { previousBlockText, blockText, nextBlockText },
    lessonTitle: lesson.title,
    lessonObjective: lesson.objective,
    moduleTitle: module?.title ?? null,
    outlineTitle: outlineVersion?.title ?? null,
    canonicalBriefContent: canonical?.contentJson ?? null,
  };
}

/**
 * UX-3C.5A.4B.5.6 (F44 / D68). The authoritative, under-the-Course-lock base check of a MANUAL script edit (the AI-proposal path keeps its own, older refusal message). Reuses the existing
 * validators (findScriptEditApplicationViolation = pointer + status + outline existence + strategy basis; findStrategyBasisViolation for the legacy unset-pointer fallback) and adds no
 * approved-script requirement: an IN_REVIEW current script remains editable.
 */
async function assertManualEditBaseCurrent(
  tx: Prisma.TransactionClient,
  course: Parameters<typeof findScriptEditApplicationViolation>[1],
  lessonId: string,
  expectedBaseId: string,
): Promise<void> {
  const refused = () =>
    new CodedHttpError(
      409,
      "SCRIPT_BASIS_SUPERSEDED",
      "This script can no longer be edited because what it was built on has changed (the outline or strategy was updated, or the script is out of date). Your text was not saved; copy it if you need it, then regenerate the script for the current outline.",
    );
  const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== course.id) throw new HttpError(404, "This lesson has no script yet to edit");
  const pointed = lesson.currentScriptVersionId ? await tx.scriptVersion.findUnique({ where: { id: lesson.currentScriptVersionId } }) : null;
  const liveBase = pointed ?? (await tx.scriptVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } }));
  if (!liveBase || liveBase.id !== expectedBaseId) throw refused(); // the current script moved (restore / another edit) after the content to copy was read
  if (pointed) {
    if ((await findScriptEditApplicationViolation(tx, course, { lessonId, baseScriptVersionId: liveBase.id })) !== null) throw refused();
    return;
  }
  // Legacy fallback (no current pointer set): the highest version is the base; the pointer equality of the shared validator cannot apply, so apply its remaining checks.
  if (liveBase.status === "STALE") throw refused();
  if ((await findStrategyBasisViolation(tx, course, liveBase.id)) !== null) throw refused();
}

/**
 * Manually edits the lesson's current script (Task 5 section 8). Always
 * forks a NEW ScriptVersion from the current one rather than mutating
 * content in place - the only way to simultaneously satisfy "preserve
 * version history", "never silently overwrite an approved historical
 * version", and "consistent with the existing artifact version model"
 * (every other stage in this codebase treats new content as a new version,
 * never an in-place content mutation). Consumes no AI credits - this never
 * touches the generation/quote/job pipeline at all. `editScriptInputSchema`
 * (packages/shared) already rejects empty content before this is called.
 *
 * TASK "PREVENT NO-OP MANUAL SCRIPT EDITS FROM CREATING NEW VERSIONS": before
 * this fork, the submitted content was unconditionally persisted as a brand
 * new ScriptVersion even when it was meaningfully identical to the lesson's
 * current version (e.g. the user clicked Edit, changed nothing, and saved).
 * This mirrors restoreScriptVersion's existing no-op guard below - same
 * shared `isScriptContentMeaningfullyEquivalent` comparison, same "return
 * the existing current version, create nothing" outcome - rather than a
 * second, independent equality implementation.
 */
export async function editScriptVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  input: EditScriptInput,
): Promise<ScriptVersion> {
  const lesson = await getOwnedLesson(workspaceId, courseId, lessonId);
  const current = await getCurrentScriptVersionRow(lesson);
  if (!current) {
    throw new HttpError(404, "This lesson has no script yet to edit");
  }

  // TASK "AI-ASSISTED SCRIPT EDITING": `baseVersionId` is only ever sent by
  // the "Apply AI proposal" flow (LessonScriptPanel/ScriptEditForm) -
  // editScriptInputSchema keeps it optional precisely so every existing
  // plain manual-edit caller, which never sends it, is completely
  // unaffected. When present, it must still match the lesson's actual
  // current version - this is the Apply-time half of the persisted-version
  // concurrency guard (the quote/generation step never checks this, since
  // generation never reads the persisted version's content at all - see
  // `buildScriptEditInputSnapshot`). A mismatch means the script has
  // changed (another tab/device saved a real edit, or a different AI
  // proposal was already applied) since this proposal was generated -
  // reject rather than silently overwrite that newer version.
  if (input.baseVersionId && input.baseVersionId !== current.id) {
    throw new HttpError(
      409,
      "This script has changed since this edit was generated. Discard this proposal and try again.",
    );
  }

  const previousContent = (current.contentJson ?? {}) as Partial<ScriptContentShape>;
  // TASK "KEEP MANUAL SCRIPT EDITS CONSISTENT WITH CANONICAL SCRIPT
  // CONTENT": the current Edit Script UI/API (editScriptInputSchema) never
  // actually sends `sections` - only `content` (plus optionally
  // `lessonTitle`/`objectives`). The previous behavior unconditionally
  // carried the PREVIOUS version's `sections` forward regardless of
  // whether the narration itself changed, which could silently produce
  // `content` = the user's newly edited narration while `sections` still
  // described the OLD narration - exactly the structured/flattened
  // mismatch Task "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE"
  // was about to begin with, just reintroduced from the manual-edit side.
  //
  // Rule: `sections` are carried forward ONLY when the narration text is
  // unchanged (a deterministic, exact string comparison against the
  // previous version's own `content` - no trimming/normalization beyond
  // whatever was already stored, and no fuzzy matching) - e.g. the user
  // only changed the lesson title or objectives. The moment the narration
  // text itself changes, the old sections no longer reliably describe it,
  // so they are cleared to `[]` rather than heuristically re-split or
  // regenerated - the edited `content` alone becomes this version's
  // authoritative narration, exactly as `scriptSectionSchema`'s own
  // "sections" being optional on the persisted shape already allows for.
  // An explicit `input.sections` (the schema already supports one, even
  // though today's UI never sends it) always wins outright - a caller
  // that DOES supply sections directly is making an explicit claim about
  // this version's structure that should not be second-guessed here.
  //
  // TASK "DISABLE SCRIPT SAVE UNTIL THERE ARE MEANINGFUL EDITS": this
  // carry-forward-or-clear decision is now the shared `deriveManualEditSections`
  // helper (packages/shared) rather than an inline ternary - same exact
  // rule, extracted once so the frontend's Save-button dirty check can
  // reuse it verbatim instead of re-deriving (and risking drifting from)
  // this same logic.
  const previousNarration = typeof previousContent.content === "string" ? previousContent.content : "";

  // TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT": the
  // persisted `content` is DERIVED from the submitted structured document
  // when one is given - never trusted from a separately-submitted
  // `input.content` string that could in principle diverge from it (the
  // explicit "derive... rather than trusting a separately submitted
  // rich-text/plain-text pair" requirement). `input.content` is still used
  // as-is when no `richText` is submitted at all (e.g. an older/non-UI
  // caller), so this stays fully backward compatible with every existing
  // manual-edit call site and test.
  const effectiveContent = input.richText ? richDocToPlainText(input.richText) : input.content;

  // `sections` carry-forward/invalidation is completely UNCHANGED - it
  // still compares the derived narration text against the previous
  // version's own `content`, byte-for-byte (deriveManualEditSections). A
  // formatting-only edit leaves this derived text identical (headings never
  // contribute to it - see richDocToPlainText's doc comment), so sections
  // correctly carry forward unchanged in that case; any real narration-text
  // change still clears them exactly as before. Rich text and `sections`
  // remain deliberately separate concerns - this never redefines sections
  // as formatting storage.
  const sections =
    input.sections !== undefined
      ? assignSectionIds(input.sections)
      : deriveManualEditSections(previousNarration, previousContent.sections ?? [], effectiveContent);

  const content: ScriptContentShape = {
    lessonTitle: input.lessonTitle ?? previousContent.lessonTitle ?? "",
    objectives: input.objectives ?? previousContent.objectives ?? [],
    content: effectiveContent,
    sections,
    sourceReferences: previousContent.sourceReferences ?? [],
    // No carry-forward from the previous version here, by design - mirrors
    // `sections`' own "the moment narration changes, stale structure must
    // not persist" rule. A caller that submits no `richText` at all (every
    // test/caller that predates this task) simply produces a version with
    // no stored rich text, exactly like any other plain manual edit always
    // has - read mode then falls back to its existing sections/plain-content
    // rendering (see resolveEffectiveRichTextDoc's own doc comment).
    richText: input.richText ? canonicalizeRichTextDoc(input.richText) : null,
  };

  // TASK "PREVENT NO-OP MANUAL SCRIPT EDITS FROM CREATING NEW VERSIONS":
  // compare the CANDIDATE content exactly as it would be persisted above -
  // after the sections-carry-forward rule has already been applied - against
  // the current version's own restorable content, using the identical shared
  // helper no-op Restore uses. Doing this AFTER `content` is built (rather
  // than diffing raw `input` fields against `previousContent` directly) is
  // deliberate: `input.sections` is always undefined from today's UI, so a
  // raw-field comparison would wrongly treat an unchanged edit as "sections
  // changed" the moment the current version happens to have non-empty
  // sections (an AI-generated current version, for example). Comparing the
  // already-normalized candidate instead means a truly unchanged save - even
  // one that only re-submits the same narration while the current version
  // carries structured sections - compares equal, exactly as it should.
  const candidateRestorable: ScriptRestorableContent = {
    lessonTitle: content.lessonTitle,
    objectives: content.objectives,
    content: content.content,
    sections: content.sections,
    sourceReferences: content.sourceReferences,
    // TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT": the
    // EFFECTIVE document, resolved the identical way the frontend resolved
    // it to seed the editor (richText if submitted, else derived from THIS
    // candidate's sections, else derived from its content) - see
    // resolveEffectiveRichTextDoc's own doc comment for why this is what
    // makes a formatting-only edit compare as "changed" while a genuine
    // no-op (including one against a version that never had sections or
    // richText at all) still compares as "unchanged".
    richText: resolveEffectiveRichTextDoc(content),
  };
  if (isScriptContentMeaningfullyEquivalent(toRestorableContent(current.contentJson), candidateRestorable)) {
    // No new ScriptVersion, no version-number increment, no
    // approvedScriptVersionId/Approval/status change, and no write to the
    // current row at all (not even to touch `updatedAt`) - Save succeeds
    // from the caller's perspective, but version history is untouched.
    return toWireScriptVersion(current);
  }

  const words = wordCountOf(content.content);

  // TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT EVER
  // REUSING VERSION NUMBERS": the next version number is allocated from the
  // lesson's persistent `lastScriptVersionNumber` counter, NOT from
  // `MAX(existing ScriptVersion rows)` (the previous approach, under TASK
  // "REDESIGN SCRIPT RESTORE") - `MAX(existing rows)` stops being a safe
  // source the moment the highest-numbered row can be deleted (see that
  // field's doc comment in schema.prisma).
  //
  // AUDIT FINDING #2 ("Apply concurrency race"): the `baseVersionId` check
  // above (line ~513) is only a fast-path - it rejects the common,
  // non-racing case early, before any of the content-shape/no-op work this
  // function already does above, but on its own it leaves exactly the
  // TOCTOU window the audit flagged. `current` was read before any of that
  // work ran; two near-simultaneous Apply requests both based on the same
  // ScriptVersion A can both read A as current and both pass that early
  // check before either has written anything - whichever's OLD unconditional
  // `tx.lesson.update({ currentScriptVersionId: row.id })` committed last
  // would silently win, with no 409 for the loser.
  //
  // The fix: fold the staleness re-check and the pointer move into ONE
  // atomic conditional update (`updateMany` with `currentScriptVersionId`
  // in the WHERE), the same "atomic compare-and-swap" pattern this codebase
  // already uses for exactly this class of problem (billing.service.ts's
  // reserveCredits, generation.worker.ts's claimNextJob) - a single UPDATE
  // statement's WHERE+SET are evaluated together by Postgres, so of two
  // concurrent Applies racing on the same baseVersionId, only the first to
  // be evaluated can still find `currentScriptVersionId = baseVersionId`
  // and move it; the second, evaluated after the first commits, finds the
  // pointer already moved and matches zero rows (`count: 0`) - the exact
  // TOCTOU window closed, with no new error shape (still the same 409
  // "...has changed since this edit was generated..." the fast-path above
  // already returns for the non-racing case). `currentScriptVersionId` is
  // included in the WHERE only when `input.baseVersionId` was actually
  // submitted - a plain manual edit (no AI-edit proposal, no baseVersionId
  // at all) keeps its existing unconditional, last-write-wins behavior
  // exactly as before (a bare `{ id: lessonId }` WHERE always matches).
  //
  // This same atomic statement also allocates the next version number
  // (still via the `{ increment: 1 }` shape, still serialized by Postgres'
  // row lock on the Lesson row exactly as before - that half was never the
  // buggy part). Folding both into one statement means a request that
  // LOSES the race increments nothing and creates nothing: the conditional
  // update is attempted BEFORE any ScriptVersion row exists, so a rejected
  // Apply never leaves behind an orphaned, never-current version or a gap
  // in the version-number sequence.
  //
  // The new ScriptVersion's id is still generated here (rather than left
  // to Prisma's `@default(cuid())`), but ONLY for use by the
  // `scriptVersion.create` below - it is no longer written into
  // `currentScriptVersionId` by the same statement that allocates the
  // version number (see "FK-ORDERING BUGFIX" below for why).
  //
  // FK-ORDERING BUGFIX (P2003 on every Save/Apply, discovered during Task
  // 15A manual smoke testing): the atomic compare-and-swap above was
  // previously ONE statement that set BOTH `lastScriptVersionNumber:
  // {increment:1}` AND `currentScriptVersionId: newVersionId` together.
  // That second field is a `@unique` FK to ScriptVersion.id
  // (Lesson_currentScriptVersionId_fkey), and Postgres enforces a
  // non-deferred FK at the end of the statement that writes it - not at
  // COMMIT - so pointing it at `newVersionId` before any ScriptVersion row
  // with that id exists always raised Prisma error P2003, on every single
  // script edit (manual Save or AI-Apply), regardless of whether any
  // dependent AudioVersion/SlideDeckVersion existed. The in-memory fake
  // Prisma used by this test suite performs no FK-integrity check at all,
  // which is why this went undetected until a real-Postgres manual smoke
  // test. This was a pre-existing bug (introduced by the original
  // "AUDIT FINDING #2" race fix below, predating Task 15A), not something
  // Task 15A's own schema/migration changes touched or caused.
  //
  // The fix keeps the exact same compare-and-swap GUARD and version-number
  // ALLOCATION in one atomic statement (the race-safety property "AUDIT
  // FINDING #2" below established), but defers writing
  // `currentScriptVersionId` to a separate statement that runs AFTER the
  // ScriptVersion row it points at has been created - restoring FK-safe
  // ordering (child row exists before the parent FK references it) while
  // never reopening the TOCTOU window the race fix closed: all four
  // statements below still run inside this SAME `$transaction`, so the row
  // lock Postgres takes for the first `updateMany` is held for the whole
  // transaction - no concurrent Apply can pass that same CAS check until
  // this transaction commits or rolls back, exactly as before.
  const newVersionId = randomUUID();
  // B5.3 (F42 / F41 writer synchronization): the script edit / proposal application is a Course-locked writer of Lesson.currentScriptVersionId, so a script_edit quote or job accepted under the Course
  // lock can no longer race the pointer it validated. Lock order: Course -> Lesson (CAS) -> ScriptVersion insert. Short and database-only.
  const created = await withIntakeTransaction(prisma, async (tx) => {
    const lockedCourse = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    if (input.baseVersionId !== undefined) {
      // A proposal may only be applied on a base that is still current, not STALE AND whose strategy basis is not superseded (F42 / D22): a stale proposal never creates a new live script version.
      const violation = await findScriptEditApplicationViolation(tx, lockedCourse, { lessonId, baseScriptVersionId: input.baseVersionId });
      if (violation !== null) {
        throw new HttpError(409, "This script has changed since this edit was generated. Discard this proposal and try again.");
      }
    } else {
      // B5.6 (F44 / D68): a MANUAL edit gets the same dependency protection as a proposal. The base is RE-READ under the Course lock (the pre-lock read above only chose the content to
      // copy): it must still be the lesson's current script, must not be STALE, and its outline / strategy basis must not be superseded. Refused with a coded 409 - never a born-STALE row.
      await assertManualEditBaseCurrent(tx, lockedCourse, lessonId, current.id);
    }
    // Unchanged CAS guard + version-number allocation - just no longer
    // also carrying `currentScriptVersionId` (see bugfix note above). A
    // losing/stale Apply (`count === 0`) still fails HERE, before any
    // ScriptVersion row is created and before the pointer moves - no
    // orphaned version, no gap in the version-number sequence, identical
    // to the original race fix's guarantee.
    const moved = await tx.lesson.updateMany({
      where: {
        id: lessonId,
        ...(input.baseVersionId !== undefined ? { currentScriptVersionId: input.baseVersionId } : {}),
      },
      data: { lastScriptVersionNumber: { increment: 1 } },
    });
    if (moved.count === 0) {
      throw new HttpError(
        409,
        "This script has changed since this edit was generated. Discard this proposal and try again.",
      );
    }
    // Safe to read back now: this transaction has already won the
    // compare-and-swap above, so nothing else can be "in between" for
    // this lesson's version-number slot.
    const lessonAfterMove = await tx.lesson.findUnique({ where: { id: lessonId } });
    if (!lessonAfterMove) {
      throw new HttpError(404, "This lesson has no script yet to edit");
    }
    const createdVersion = await tx.scriptVersion.create({
      data: {
        id: newVersionId,
        lessonId,
        courseId,
        outlineVersionId: current.outlineVersionId,
        version: lessonAfterMove.lastScriptVersionNumber,
        contentJson: content as unknown as Prisma.InputJsonValue,
        instructions: null,
        status: "IN_REVIEW",
        wordCount: words,
        durationSeconds: durationSecondsOf(words),
      },
    });
    // FK-safe: the ScriptVersion row above now exists, so pointing
    // Lesson.currentScriptVersionId at it no longer violates
    // Lesson_currentScriptVersionId_fkey. This never touches any other
    // Lesson field (in particular never approvedScriptVersionId, and never
    // any AudioVersion/SlideDeckVersion row) - a historical AudioVersion or
    // SlideDeckVersion stays pinned to whichever ScriptVersion it was
    // actually generated from, exactly as before.
    await tx.lesson.update({ where: { id: lessonId }, data: { currentScriptVersionId: newVersionId } });
    return createdVersion;
  });
  return toWireScriptVersion(created);
}

/**
 * Approves one specific ScriptVersion (Task 5 section 9) - mirrors
 * approveOutlineVersion/approveStrategyVersion exactly, scoped to a single
 * Lesson instead of the whole Course: sets this version's own status to
 * APPROVED and points Lesson.approvedScriptVersionId at it. Approving one
 * lesson's script never touches any other lesson's approval state.
 */
export async function approveScriptVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<ScriptVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.scriptVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Script version not found");
  }
  if (version.status === "STALE") {
    throw new HttpError(409, "This script version is stale and cannot be approved");
  }

  // A.4B.2-Fix1 (F11/F12): status fence, in-transaction pointer read, dependent invalidation BEFORE the Lesson pointer, then a Lesson compare-and-set - see
  // lifecycle/approvalFence.ts for the protocol and the lock order (Script -> Deck -> Audio -> Video -> Lesson). A stale version can no longer be re-approved by a
  // race, and a rejected approval moves no pointer and runs no cascade. Task 6 / Task 14 semantics are unchanged: a *different* previously approved script's
  // decks, audio (and, A.4B.2, their videos) go stale; never on a first approval or a re-approval of the same version.
  // B5.3 (F41 approval side): Course lock FIRST, then the unchanged protocol (see approvalFence.runCourseFirstApprovalTransaction).
  const updated = await runCourseFirstApprovalTransaction(prisma, { workspaceId, courseId }, async (tx) => {
    await fencedApprove(tx, "script", { id: versionId, lessonId, courseId });
    const previousApprovedId = await readLessonPointer(tx, lessonId, "approvedScriptVersionId");
    if (previousApprovedId && previousApprovedId !== versionId) {
      await staleDependentsForScriptVersions(tx, courseId, [previousApprovedId]);
    }
    await moveLessonPointer(tx, lessonId, "approvedScriptVersionId", previousApprovedId, versionId);
    const approved = await tx.scriptVersion.findUnique({ where: { id: versionId } });
    if (!approved) throw new HttpError(404, "Script version not found");
    return approved;
  });
  return toWireScriptVersion(updated);
}

/**
 * Extracts exactly the fields `isScriptContentMeaningfullyEquivalent`
 * compares (see that function's doc comment in packages/shared) from a raw
 * `contentJson`, with the same defaulting `toWireScriptVersion` already uses
 * for every other reader of this column - so "no sections key at all" (an
 * older, pre-Task-6 row) and "sections: []" (a manually-edited row) both
 * normalize the same way a missing field always has elsewhere in this file.
 */
function toRestorableContent(contentJson: Prisma.JsonValue | null): ScriptRestorableContent {
  const content = (contentJson ?? {}) as Partial<ScriptContentShape>;
  const normalized = {
    lessonTitle: content.lessonTitle ?? "",
    objectives: content.objectives ?? [],
    content: content.content ?? "",
    sections: content.sections ?? [],
    sourceReferences: content.sourceReferences ?? [],
  };
  return {
    ...normalized,
    // See candidateRestorable's own comment in editScriptVersion above -
    // the same resolution, applied to the PREVIOUS version's own stored
    // shape, so "never had richText/sections" and "has sections but no
    // richText" both resolve to the correct effective document rather than
    // comparing a raw, possibly-absent field.
    richText: resolveEffectiveRichTextDoc({
      richText: content.richText ?? null,
      sections: normalized.sections,
      content: normalized.content,
    }),
  };
}

/**
 * TASK "REDESIGN SCRIPT RESTORE - SWITCH CURRENT VERSION INSTEAD OF COPYING
 * IT": Restore no longer forks a new ScriptVersion. "Restore" now means
 * exactly "make this existing historical version the lesson's current
 * working version" - it:
 *   - NEVER creates a ScriptVersion row;
 *   - NEVER copies content from one row into another;
 *   - NEVER increments or reuses any internal `version` number;
 *   - NEVER mutates the content of the restored version, the former
 *     current version, or any other ScriptVersion row;
 *   - ONLY moves `Lesson.currentScriptVersionId` to point at the target
 *     version, and returns that target as the current script.
 *
 * If the target is already the lesson's current version, this is a
 * successful no-op: no database write happens at all (not even to touch
 * `updatedAt`), and the existing current version is returned unchanged.
 * Repeated Restore of the same version therefore stays idempotent, exactly
 * as the previous content-equivalence no-op guard was - but the check here
 * is a plain id comparison against the pointer, not a content comparison,
 * because "already current" is now a precise, cheap fact rather than
 * something that has to be inferred from content equality. (The old
 * content-equivalence helper, `isScriptContentMeaningfullyEquivalent`, is
 * NOT removed - editScriptVersion above still uses it for its own, separate
 * no-op-manual-edit guard, and toRestorableContent/this helper remain
 * available for any future "Same as current" UI affordance over legacy
 * duplicate rows - see this task's final report, section 11.)
 *
 * Approval is completely untouched by Restore: `approvedScriptVersionId`
 * is a separate concept (see approveScriptVersion above) and this function
 * never reads or writes it, whether or not the restored version happens to
 * be the approved one.
 */
export async function restoreScriptVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<ScriptVersion> {
  const lesson = await getOwnedLesson(workspaceId, courseId, lessonId);
  const source = await prisma.scriptVersion.findUnique({ where: { id: versionId } });
  if (!source || source.lessonId !== lessonId) {
    throw new HttpError(404, "Script version not found");
  }

  if (lesson.currentScriptVersionId === source.id) {
    // Already current - no-op, no write, no row created.
    return toWireScriptVersion(source);
  }

  // B5.3: the current-script pointer is read by the script_edit validator under the Course lock, so its writer takes the same lock first. Same single update, same result.
  await withIntakeTransaction(prisma, async (tx) => {
    await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    await tx.lesson.update({ where: { id: lessonId }, data: { currentScriptVersionId: source.id } });
  });
  return toWireScriptVersion(source);
}

/**
 * TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 8/9/13: permanently
 * deletes one historical, eligible, draft ScriptVersion. Every rule below is
 * enforced server-side (never trust frontend hiding/disabling alone - the
 * task's explicit "frontend hiding/disabling is convenience only"
 * instruction) and is a hard rejection (HttpError, existing API error
 * convention), never a silent no-op or a cascading/compensating write:
 *
 *   1. ownership (getOwnedLesson - 404 if the course/lesson pairing is
 *      wrong, matching every other accessor in this file);
 *   2. the target version must exist and belong to this lesson (404);
 *   3. the target must be HISTORICAL - not the lesson's current ScriptVersion
 *      (409), as identified by the explicit `Lesson.currentScriptVersionId`
 *      pointer (TASK "REDESIGN SCRIPT RESTORE") rather than by "highest
 *      version number" - since Restore, current is not necessarily the
 *      highest-numbered row - current is still displayed/edited/
 *      regenerated from and must always exist;
 *   4. the target must not be APPROVED or WAIVED (409) - approved/waived
 *      history is immutable (task section 9) and this is never worked
 *      around by deleting an Approval record or moving the pointer (this
 *      module creates no Approval rows for scripts at all - see
 *      approveScriptVersion's comment - so there is nothing to delete there
 *      even in principle);
 *   5. the target must not be the lesson's approvedScriptVersionId target
 *      even if (hypothetically) its own `status` were something else -
 *      checked independently of #4 as a defense-in-depth, single-source-of-
 *      truth-respecting check, exactly as section 9 lists it as its own
 *      bullet;
 *   6. the target must not be referenced by ANY downstream row - a
 *      SlideDeckVersion or AudioVersion whose `scriptVersionId` points at
 *      it, approved or not, current or historical itself. A SlideDeckVersion
 *      can be built from a ScriptVersion that was approved at generation
 *      time and has since been superseded (staled, but never deleted - see
 *      staleSlideDecksForScriptVersions) and remains a real downstream
 *      dependency (schema.prisma: `SlideDeckVersion.scriptVersionId` is a
 *      required, non-optional relation) that this must never dangle or
 *      violate.
 *
 * Deleting the one eligible row leaves every other ScriptVersion completely
 * untouched - this is a plain row delete, nothing is renumbered.
 *
 * TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT EVER
 * REUSING VERSION NUMBERS": the lesson's highest-numbered ScriptVersion is
 * deletable under exactly the same rules as any other historical row -
 * there is deliberately no rule #3b forbidding deletion of "the max version
 * number" (an earlier revision of this task added one; it has been
 * removed as a rejected implementation detail, not a reinstated gap - see
 * this task's final report). That is now safe because future version
 * numbers no longer come from `MAX(existing rows)` at all: every
 * version-creating path (editScriptVersion/handleScriptSuccess;
 * restoreScriptVersion creates no row at all) allocates from the lesson's
 * persistent `lastScriptVersionNumber` counter (see that field's doc
 * comment in schema.prisma), which only ever increases and is completely
 * unaffected by any ScriptVersion row being deleted - including the
 * highest-numbered one. Deleting a row never decrements or resets that
 * counter, so a number can never be reissued once allocated, regardless of
 * which rows still exist afterward.
 */
export async function deleteScriptVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<{ deletedVersionId: string }> {
  // UX-3C.5A.4B.5.6 (F49 / D70): ATOMIC deletion. Every check below now runs INSIDE one Course-first transaction (Course FOR NO KEY UPDATE first, the lock every approval, restore, edit, quote
  // acceptance and dependent completion also takes), so the pointers and status it reads cannot change before the guarded delete. Lesson.currentScriptVersionId / approvedScriptVersionId are
  // `ON DELETE SET NULL` foreign keys: an unlocked check-then-delete used to be able to delete a version that a concurrent approve / restore had just made current or approved and silently
  // NULL the pointer. The Lesson row is only READ (never row-locked), so the delete still does not wait for an unrelated Lesson row lock (a4b2 regression). The slide-plan publication takes
  // only Course KEY SHARE (compatible with NO KEY UPDATE), so it is serialised with this delete by the ScriptVersion ROW lock / foreign key instead: see the FK mapping below.
  try {
    return await withIntakeTransaction(prisma, async (tx) => {
      await lockAndReadOwnedCourse(tx, workspaceId, courseId); // 404 "Course not found"; sets the transaction-local lock_timeout (a timeout stays 503 INTAKE_BUSY)
      const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
      if (!lesson || lesson.courseId !== courseId) {
        throw new HttpError(404, "Lesson not found");
      }
      const target = await tx.scriptVersion.findUnique({ where: { id: versionId } });
      if (!target || target.lessonId !== lessonId) {
        throw new HttpError(404, "Script version not found");
      }

      // TASK "REDESIGN SCRIPT RESTORE" section 8: protect the explicit current pointer (with the existing fallback to the highest version when the pointer is unset or dangling),
      // not "whichever row has the highest version number".
      const pointed = lesson.currentScriptVersionId ? await tx.scriptVersion.findUnique({ where: { id: lesson.currentScriptVersionId } }) : null;
      const current = pointed ?? (await tx.scriptVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } }));
      if (current && current.id === target.id) {
        throw new HttpError(409, "The current script version cannot be deleted");
      }
      // Deliberately NOT checked here: "is this the lesson's highest-numbered version" (see this function's doc comment: version numbers come from the persistent counter).
      if (target.status === "APPROVED") {
        throw new HttpError(409, "An approved script version cannot be deleted");
      }
      if (target.status === "WAIVED") {
        throw new HttpError(409, "A waived script version cannot be deleted");
      }
      if (lesson.approvedScriptVersionId === target.id) {
        throw new HttpError(409, "This script version is the lesson's approved script and cannot be deleted");
      }

      const blocker = await findScriptDeletionBlocker(tx, courseId, target.id);
      if (blocker === "DOWNSTREAM_DECK_OR_AUDIO") {
        throw new HttpError(409, "This script version has downstream work (a slide deck or audio) built from it and cannot be deleted");
      }
      if (blocker === "DOWNSTREAM_SLIDE_PLAN") {
        throw new HttpError(409, "This script version has downstream work (a slide plan) built from it and cannot be deleted");
      }
      if (blocker === "ACTIVE_JOB") {
        throw new HttpError(409, "A generation job that was accepted for this script version has not finished yet, so it cannot be deleted");
      }

      // Guarded delete: the same eligibility, verified by its affected-row count.
      const removed = await tx.scriptVersion.deleteMany({ where: { id: target.id, lessonId, status: { notIn: ["APPROVED", "WAIVED"] } } });
      if (removed.count !== 1) {
        throw new HttpError(409, "This script version changed while it was being deleted. Reload and try again.");
      }
      return { deletedVersionId: target.id };
    });
  } catch (err) {
    // Only a violation of one of the four dependent-model foreign keys (a dependent row committed between the count and the delete, e.g. a concurrent slide-plan publication) is a dependency
    // conflict. Any other P2003 / P2002 / database error propagates unchanged.
    if (isDependentScriptFkViolation(err)) {
      throw new HttpError(409, "This script version has downstream work built from it and cannot be deleted");
    }
    throw err;
  }
}

/**
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE": deterministic
 * derivation of the persisted, flattened `ScriptVersion.content` string from
 * the AI's now-canonical `sections` array - sections are joined, in the
 * order the AI returned them, with a blank line between each one (the same
 * "natural paragraph break" separator a human author would use between
 * sections of a plain-text script, and the same separator
 * mockProvider.ts's own buildScriptOutput already used when it still built
 * a redundant flat `content` by hand). Headings are deliberately NOT
 * injected into this derived text - nothing in the existing UI/downstream
 * consumers (LessonScriptPanel.tsx's read view, slides.service.ts's
 * scriptContent) expects heading text inline in `content`; `sections[].heading`
 * is already available as its own structured field for anything that wants
 * it, so duplicating it into `content` would just reintroduce a smaller
 * version of the exact duplication problem this task removes elsewhere.
 * scriptAiOutputSchema already guarantees `sections` is non-empty and every
 * section's `content` is a non-empty string before this ever runs.
 */
function deriveContentFromSections(sections: { content: string }[]): string {
  return sections.map((section) => section.content.trim()).join("\n\n");
}

/**
 * Worker stage-success handler for "script" - see generation.worker.ts's
 * transactional completion boundary. Validates the provider's structured
 * output against the shared Zod schema (Task 5 section 4) before writing
 * anything; a parse failure throws GenerationValidationError, which rolls
 * back this whole transaction (no partial/invalid ScriptVersion is ever
 * persisted) and leaves whatever the lesson's previous current version was
 * completely untouched - exactly section 18's "failed regeneration leaves
 * previous valid version untouched."
 *
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE": the AI output
 * (scriptAiOutputSchema) no longer has a `content` field at all - `sections`
 * is the sole narration source Claude generates. The persisted
 * ScriptVersion/API contract is UNCHANGED (still has both `content` and
 * `sections` - see ScriptContentShape/scriptVersionSchema) for backward
 * compatibility with the manual-edit flow (editScriptVersion still accepts
 * a flat `content`), the frontend read/edit views, and every historical
 * ScriptVersion row written under the old AI contract. `content` is simply
 * no longer taken verbatim from the AI - it's derived, deterministically,
 * from the validated `sections` right here, at this one success boundary,
 * before anything is persisted.
 *
 * Word count and duration are computed deterministically from that derived
 * content server-side (section 12) - never read from the provider's own
 * output, even if it happened to include such fields.
 */
export async function handleScriptSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
  // B5.4: true when the Course-first completion found the accepted basis superseded: the result is kept, BORN STALE, and must not become the lesson's current script.
  context?: { staleOnArrival: boolean },
): Promise<{ targetType: string; targetId: string }> {
  const snapshot =
    (job.inputSnapshot as
      | { stageInput?: { lessonId?: string; outlineVersionId?: string; instructions?: string | null } }
      | null
    )?.stageInput ?? {};
  const lessonId = snapshot.lessonId;
  const outlineVersionId = snapshot.outlineVersionId;
  if (!lessonId || !outlineVersionId) {
    throw new Error("script job is missing lessonId/outlineVersionId in its input snapshot");
  }

  const parsed = scriptAiOutputSchema.safeParse(result.output);
  if (!parsed.success) {
    throw new GenerationValidationError(
      `script provider output failed validation: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  }
  const output = parsed.data;
  const sectionsWithIds = assignSectionIds(output.sections);
  // The canonical narration - derived once, here, from the AI's sections -
  // not a separate AI-supplied field. Word count/duration below are always
  // computed from THIS derived string, never anything else.
  const derivedContent = deriveContentFromSections(sectionsWithIds);
  const words = wordCountOf(derivedContent);

  // TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT
  // EVER REUSING VERSION NUMBERS": allocate the next version number from
  // the lesson's persistent `lastScriptVersionNumber` counter, not from
  // `MAX(existing ScriptVersion rows)` - see that field's doc comment in
  // schema.prisma for why reading the max of still-existing rows is no
  // longer safe once the highest-numbered row can be deleted. This
  // increment is already inside the worker's own transactional success
  // boundary (the `tx` this whole function runs in), so it shares the same
  // atomicity and concurrency safety as editScriptVersion's identical
  // increment: two concurrent successful generations for the same lesson
  // can never allocate the same number.
  const updatedLesson = await tx.lesson.update({
    where: { id: lessonId },
    data: { lastScriptVersionNumber: { increment: 1 } },
  });
  const nextVersion = updatedLesson.lastScriptVersionNumber;

  const content: ScriptContentShape = {
    lessonTitle: output.lessonTitle,
    objectives: output.objectives,
    content: derivedContent,
    sections: sectionsWithIds,
    sourceReferences: output.sourceReferences ?? [],
    // AI generation never writes rich text - see the "IMPORTANT REFINEMENT
    // TO THE AUDIT PLAN" instruction: the editor derives an INITIAL rich
    // document from `sections` on the fly (resolveEffectiveRichTextDoc),
    // rather than this success handler persisting one. A freshly generated
    // version's headings remain recognizable in Edit mode via that
    // derivation, with zero change to AI generation itself.
    richText: null,
  };

  const created = await tx.scriptVersion.create({
    data: {
      lessonId,
      courseId: job.courseId,
      outlineVersionId,
      generationJobId: job.id,
      version: nextVersion,
      contentJson: content as unknown as Prisma.InputJsonValue,
      instructions: snapshot.instructions ?? null,
      status: context?.staleOnArrival ? "STALE" : "IN_REVIEW",
      wordCount: words,
      durationSeconds: durationSecondsOf(words),
    },
  });

  // TASK "REDESIGN SCRIPT RESTORE" section 5: a successful (re)generation
  // always makes its newly-created version the lesson's new current
  // version - same "new version becomes current" rule editScriptVersion
  // follows for a real manual edit. This update happens inside the same
  // transaction as the ScriptVersion create (this whole function already
  // runs inside the worker's transactional success boundary - see this
  // function's own doc comment above), so a rolled-back generation can
  // never leave the pointer referencing a version that didn't persist.
  // B5.4: a BORN-STALE script never replaces the current pointer (a newer current script is preserved). The version number was already allocated above from lastScriptVersionNumber, so
  // numbering stays gap-free and consistent whether or not the pointer moves.
  if (!context?.staleOnArrival) {
    await tx.lesson.update({ where: { id: lessonId }, data: { currentScriptVersionId: created.id } });
  }

  return { targetType: "ScriptVersion", targetId: created.id };
}

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": worker RESULT-PAYLOAD builder for the
 * "script_edit" stage - the sibling of `handleScriptSuccess` above, but
 * deliberately NOT a `stageSuccessHandlers` entry (generation.worker.ts /
 * generation.stageHandlers.ts). That table exists specifically for a stage
 * whose success creates and returns a persisted domain row
 * (`{targetType, targetId}`); a successful "script_edit" job creates no
 * domain row at all - no ScriptVersion, no change to
 * `currentScriptVersionId`/`approvedScriptVersionId` - only a small,
 * validated PROPOSAL the user may later choose to Apply (which reuses
 * `editScriptVersion` above exactly, as an ordinary manual edit). So this
 * function is registered instead in `stageResultPayloadBuilders`
 * (generation.stageHandlers.ts), a separate, parallel, optional table the
 * worker also consults: a stage listed there has its return value written
 * onto the job's own `resultPayloadJson` column (never a domain table);
 * every other stage today has no entry there and that column stays `null`,
 * exactly as before this task.
 *
 * Validates the provider's structured output against the narrow
 * `scriptEditAiOutputSchema` (`replacementText` only) - a parse failure
 * throws `GenerationValidationError`, which rolls back the worker's whole
 * success transaction (same failure semantics as `handleScriptSuccess`
 * above): the job is marked failed, reserved credits are released through
 * the existing reconciliation path, and nothing is ever persisted. The
 * assembled `{baseScriptVersionId, selection, replacementText}` proposal is
 * then re-validated as a whole against `scriptEditProposalSchema` before
 * being returned - defense in depth against a malformed input snapshot,
 * not something a client request can trigger on its own (the snapshot's
 * `baseScriptVersionId`/`selection` were already validated once, at quote
 * time, by `scriptEditRequestInputSchema` inside `buildScriptEditInputSnapshot`
 * above).
 */
export function buildScriptEditResultPayload(
  job: PrismaGenerationJob,
  result: GenerationResult,
): Record<string, unknown> {
  const parsed = scriptEditAiOutputSchema.safeParse(result.output);
  if (!parsed.success) {
    throw new GenerationValidationError(
      `script_edit provider output failed validation: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  }

  const snapshot =
    (job.inputSnapshot as
      | { stageInput?: { baseScriptVersionId?: string; selection?: ScriptEditSelection } }
      | null
    )?.stageInput ?? {};
  const baseScriptVersionId = snapshot.baseScriptVersionId;
  const selection = snapshot.selection;
  if (!baseScriptVersionId || !selection) {
    throw new Error("script_edit job is missing baseScriptVersionId/selection in its input snapshot");
  }

  const proposal: ScriptEditProposal = {
    baseScriptVersionId,
    selection,
    replacementText: parsed.data.replacementText,
  };
  return scriptEditProposalSchema.parse(proposal);
}
