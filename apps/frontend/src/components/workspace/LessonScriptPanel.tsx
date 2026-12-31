import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertDialog } from "@/components/ui/alert-dialog";
import {
  IconCheckCircle,
  IconEdit,
  IconAlertTriangle,
  IconRefresh,
  IconChevronUp,
  IconChevronDown,
  IconTrash,
} from "@/components/icons";
import { useStartGeneration } from "@/hooks/useGeneration";
import { useWorkspaceBalance } from "@/hooks/useBilling";
import { ApiError } from "@/lib/api-client";
import { GenerationJobStatus } from "@/components/workspace/GenerationJobStatus";
import { LexicalScriptEditor } from "@/components/workspace/richTextEditor/LexicalScriptEditor";
import type { AiEditRequestPayload } from "@/components/workspace/richTextEditor/Toolbar";
import { useUnsavedChangesGuard } from "@/lib/navigationGuard";
import {
  useCurrentScript,
  useScriptVersions,
  currentScriptKey,
  useEditScript,
  useApproveScriptVersion,
  useRestoreScriptVersion,
  useDeleteScriptVersion,
} from "@/hooks/useScripts";
import {
  isScriptContentMeaningfullyEquivalent,
  deriveManualEditSections,
  richDocToPlainText,
  resolveEffectiveRichTextDoc,
  richDocHasVisibleText,
  richTextDocsEquivalent,
  extractRichTextSelection,
  replaceRichTextSelection,
  type GenerationQuote,
  type ScriptVersion,
  type ScriptRestorableContent,
  type RichTextDoc,
  type RichTextRun,
  type ScriptEditCommand,
} from "@ai-course-builder/shared";

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": display-only labels for the AI Edit
 * flow's own small preview header ("AI Edit · Make simpler", etc.) -
 * deliberately a SEPARATE copy from Toolbar.tsx's own
 * `PREDEFINED_AI_EDIT_ACTIONS` (not exported, and this component has no
 * Lexical context to import from that module anyway): that map drives which
 * actions the picker offers and what command string it dispatches - a
 * business decision; this one is purely cosmetic string formatting for
 * whatever command/instructions already arrived in an `AiEditRequestPayload`.
 * Keeping them separate means a change to one can never accidentally change
 * the other's behavior.
 */
const AI_EDIT_COMMAND_LABELS: Record<Exclude<ScriptEditCommand, "custom">, string> = {
  make_simpler: "Make simpler",
  make_more_detailed: "Make more detailed",
  add_example: "Add example",
  shorten: "Shorten",
};

function aiEditRequestLabel(command: ScriptEditCommand, instructions: string | undefined): string {
  if (command === "custom") return `Custom instruction: "${instructions ?? ""}"`;
  return AI_EDIT_COMMAND_LABELS[command];
}

/**
 * TASK "AI EDIT CONTEXTUAL SIDE PANEL": renders a newline-separated text -
 * exactly the shape `extractRichTextSelection` already returns for a
 * cross-block selection, and the shape a multi-paragraph AI
 * `replacementText` already uses (see richText.ts's own join/split
 * conventions) - as one block per line, instead of as a single flattened
 * paragraph. This is a RENDERING-ONLY split on a string that already
 * exists; it reads no new data, sends nothing anywhere, and does not touch
 * `RichTextDoc`/the AI provider contract. Text with no embedded newline
 * (the single-block case) still renders as exactly one block, identical to
 * the previous markup.
 */
function MultilineTextPreview({ text }: { text: string }) {
  const lines = text.split("\n").filter((line) => line.length > 0);
  return (
    <div className="flex flex-col gap-1.5">
      {lines.map((line, index) => (
        <p key={index}>{line}</p>
      ))}
    </div>
  );
}

// Debounce for re-quoting while the user is still typing guidance text, so
// requestQuote() (a real POST .../quotes call) doesn't fire on every
// keystroke (Task spec section 3). A deliberate pause in typing - not a
// price-affecting edit detector - triggers the refresh; the backend quote
// value itself is never computed on the frontend.
const QUOTE_DEBOUNCE_MS = 500;

/** Same semantic mapping as ScriptsPanel's scriptBadgeVariant, duplicated
 * here per that file's own precedent (each workspace panel keeps its own
 * copy rather than sharing a cross-cutting util for a four-branch map). */
function scriptBadgeVariant(status: ScriptVersion["status"]): "success" | "warning" | "default" | "muted" {
  if (status === "approved" || status === "waived") return "success";
  if (status === "stale") return "warning";
  if (status === "in_review") return "default";
  return "muted";
}

/**
 * TASK "IMPROVE THE VERSION/STATUS HIERARCHY..." requirement 4: the wire
 * status is the raw backend enum value (snake_case, e.g. "in_review") -
 * never shown to the user verbatim anywhere in this panel. This is a
 * display-only mapping; it never feeds back into any status comparison
 * (those all still compare against the raw `ScriptVersion["status"]`
 * values, e.g. `scriptBadgeVariant` above, `isProtected`, `isStale`).
 */
function humanizeScriptStatus(status: ScriptVersion["status"]): string {
  switch (status) {
    case "in_review":
      return "In review";
    case "approved":
      return "Approved";
    case "waived":
      return "Waived";
    case "stale":
      return "Stale";
    default:
      return status;
  }
}

function formatDuration(seconds: number | null): string {
  if (seconds == null) return "-";
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return minutes > 0 ? `${minutes}m ${remaining}s` : `${remaining}s`;
}

/**
 * TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT": renders
 * one run's text, wrapped in <strong>/<em> as needed - plain React elements
 * built from already-validated structured data, never `dangerouslySetInnerHTML`
 * and never any markup string.
 *
 * Deliberately does NOT wrap a run in an extra `<span>` just to carry a
 * `.map()` key - that extra element would put the run's text one DOM level
 * below its block (<p>/<li>) rather than directly inside it, which breaks
 * how @testing-library/dom's `getByText` resolves a match: it matches a node
 * by its own DIRECT child text nodes only (not full recursive
 * `textContent`), so an unmarked run's text must be a direct child of the
 * block element itself for `getByText(...).tagName` to resolve to that
 * block, not to an incidental wrapper. A single run (the common case - this
 * editor always produces exactly one run per line) is returned directly,
 * with no array/key needed at all; multiple runs use `Fragment` (which adds
 * no DOM node of its own) purely to carry the required `.map()` key.
 */
function renderRun(run: RichTextRun): ReactNode {
  let node: ReactNode = run.text;
  if (run.italic) node = <em>{node}</em>;
  if (run.bold) node = <strong>{node}</strong>;
  return node;
}

function renderRichTextRuns(runs: RichTextRun[]): ReactNode {
  if (runs.length === 1) return renderRun(runs[0]);
  return runs.map((run, idx) => <Fragment key={idx}>{renderRun(run)}</Fragment>);
}

/**
 * Read-mode body: renders the structured rich-text document when a
 * ScriptVersion has one; otherwise preserves the exact backward-compatible
 * rendering this panel always used (sections-with-bold-headings when
 * sections exist, a single flat paragraph otherwise). Shared by both the
 * current-script view and the historical ScriptVersionPreview so the two
 * can never render a given ScriptVersion's body differently.
 */
function ScriptBody({ script }: { script: Pick<ScriptVersion, "content" | "sections" | "richText"> }) {
  if (script.richText) {
    return (
      <div className="flex flex-col gap-3">
        {script.richText.blocks.map((block, idx) => {
          if (block.type === "heading") {
            return (
              <p key={idx} className="text-sm font-semibold text-foreground">
                {renderRichTextRuns(block.runs)}
              </p>
            );
          }
          if (block.type === "paragraph") {
            return (
              <p key={idx} className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                {renderRichTextRuns(block.runs)}
              </p>
            );
          }
          const ListTag = block.type === "bulletedList" ? "ul" : "ol";
          return (
            <ListTag
              key={idx}
              className={cn(
                "flex flex-col gap-0.5 pl-5 text-sm leading-relaxed text-foreground",
                block.type === "bulletedList" ? "list-disc" : "list-decimal",
              )}
            >
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>{renderRichTextRuns(item.runs)}</li>
              ))}
            </ListTag>
          );
        })}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {script.sections.length > 0 ? (
        script.sections.map((section, idx) => (
          <div key={section.id ?? idx} className="flex flex-col gap-1.5">
            <p className="text-sm font-semibold text-foreground">{section.heading}</p>
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">{section.content}</p>
          </div>
        ))
      ) : (
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">{script.content}</p>
      )}
    </div>
  );
}

/**
 * TASK "FIX USER-FACING SCRIPT VERSION NUMBERING AFTER DELETIONS": the
 * internal `ScriptVersion.version` field is immutable and monotonic at the
 * database level (by design - see scripts.service.ts), but it is NOT
 * gap-free from the user's perspective once historical drafts are deleted
 * (e.g. internal [1, 2, 10] after deleting several drafts in between).
 * Showing "Version 10" to a user who only ever sees 3 existing versions is
 * confusing, even though it's technically correct internally.
 *
 * This maps every CURRENTLY EXISTING ScriptVersion for a lesson - current
 * and historical together, as one sequence (section 5 of the task) - to a
 * chronological, gap-free, 1..N display number. The mapping is built once
 * per render from the one reliable, already-guaranteed-monotonic ordering
 * signal that exists (`version`, ascending) purely to SORT the existing
 * rows chronologically - the resulting display number itself is the row's
 * position in that sorted list (`index + 1`), never the raw `version`
 * value itself (the task's explicit "do NOT derive the display number from
 * the raw internal version value"). Deleting a historical draft and
 * refetching automatically compacts every remaining display number, with
 * no backend renumbering of any kind.
 */
function buildScriptVersionDisplayNumbers(allVersions: ScriptVersion[]): Map<string, number> {
  const chronological = [...allVersions].sort((a, b) => a.version - b.version);
  const displayNumbers = new Map<string, number>();
  chronological.forEach((version, index) => {
    displayNumbers.set(version.id, index + 1);
  });
  return displayNumbers;
}

/**
 * Looks up one ScriptVersion's display number in the map built by
 * `buildScriptVersionDisplayNumbers` above - the ONE mapping every visible
 * version label in this panel goes through (current-script header,
 * history rows, the View preview, the Delete confirmation title, and any
 * "Same as current" row), so the same ScriptVersion can never show as
 * "Version 10" in one place and "Version 3" in another. Actions (View,
 * Restore, Delete) never use this number - they continue to operate on
 * `version.id` exactly as before; this function is presentation-only.
 */
function scriptVersionDisplayNumber(displayNumbers: Map<string, number>, version: ScriptVersion): number {
  // Every version ever passed here comes from the same `allVersions` set
  // the map was built from (see LessonScriptPanel's `displayNumbers`
  // construction below), so this is always present in practice - the
  // fallback exists only to satisfy Map.get's type and is never expected
  // to fire.
  return displayNumbers.get(version.id) ?? version.version;
}

/**
 * Inline "Estimated cost: ~N credits · Balance: M credits" line (Task spec
 * section 3). Reused for both the pre-generation and the regeneration
 * disclosure contexts. Never calculates a price itself - `quote` is always
 * the backend-returned GenerationQuote from requestQuote().
 */
function GenerationEstimate({
  quote,
  isQuoting,
  availableCredits,
  insufficient,
}: {
  quote: GenerationQuote | null;
  isQuoting: boolean;
  availableCredits: number | undefined;
  insufficient: boolean;
}) {
  if (!quote) {
    return (
      <p className="text-xs text-muted-foreground">
        {isQuoting ? "Estimating cost..." : "Cost estimate unavailable."}
      </p>
    );
  }
  return (
    <p className={cn("text-xs", insufficient ? "font-medium text-danger" : "text-muted-foreground")}>
      Estimated cost: ~{quote.estimatedCredits} credits
      {availableCredits != null && <> · Balance: {availableCredits} credits</>}
      {insufficient && " · Not enough credits to generate"}
    </p>
  );
}

/**
 * TASK "DISABLE SCRIPT SAVE UNTIL THERE ARE MEANINGFUL EDITS": the exact
 * submission payload the Save button sends - i.e. the same
 * trim/split/filter transformation the button's onClick has always
 * applied, extracted so the dirty check below can evaluate it from the
 * form's raw state WITHOUT the user clicking anything (and so Save itself
 * and the dirty check can never compute two different payloads for the
 * same form state).
 */
/**
 * TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT": the
 * Script content field is now the rich-text editor's structured document,
 * not a flat string - `content` for submission is always DERIVED from it
 * (richDocToPlainText), never typed separately, so the two can never
 * diverge. `richText` is `richDoc` AS-IS - the Lexical adapter's own export
 * (`$exportRichTextDoc`, via `LexicalScriptEditor`'s `onChange`) already
 * produces the accepted canonical shape (adjacent-equivalent runs merged,
 * empty runs dropped, `bold`/`italic` OMITTED rather than written as
 * `false`) - sent alongside `content` so the backend can derive the same
 * `content` independently (and does - see editScriptVersion in
 * scripts.service.ts) rather than trusting this derivation alone.
 *
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL" fix: this
 * used to submit `canonicalizeRichTextDoc(richDoc)` instead of `richDoc`
 * itself. `canonicalizeRichTextDoc` is explicitly documented (richText.ts)
 * as being for EQUALITY COMPARISON ONLY - it deliberately writes explicit
 * `bold: false`/`italic: false` so two semantically-equal docs compare
 * equal regardless of whether the key is present - and was never meant to
 * be persisted. Using it here leaked those explicit `false` marks into the
 * actual Save payload, violating the accepted canonical representation.
 * `isManualEditFormMeaningfullyChanged` below (via
 * `isScriptContentMeaningfullyEquivalent` -> `richTextDocsEquivalent`)
 * already re-canonicalizes both sides internally before comparing, so
 * submitting the adapter's own already-canonical `richDoc` directly loses
 * nothing for that comparison while fixing the leaked payload.
 */
function computeManualEditSubmission(
  script: ScriptVersion,
  lessonTitle: string,
  objectivesText: string,
  richDoc: RichTextDoc,
): { lessonTitle: string; objectives: string[]; content: string; richText: RichTextDoc } {
  return {
    lessonTitle: lessonTitle.trim() || script.lessonTitle,
    objectives: objectivesText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
    content: richDocToPlainText(richDoc),
    richText: richDoc,
  };
}

/**
 * Whether submitting the Edit form's CURRENT values would produce a
 * meaningful manual edit - i.e. NOT a no-op per the backend's own no-op
 * guard (editScriptVersion in scripts.service.ts). This mirrors that
 * backend logic exactly, rather than inventing a second, possibly
 * inconsistent dirty-checking definition:
 *
 *   - this form never edits `sections`/`sourceReferences` directly, so the
 *     submitted candidate's sections are derived with the exact same
 *     shared `deriveManualEditSections` rule the backend itself uses
 *     (carried forward unchanged if the narration text is unchanged,
 *     cleared otherwise) - never compared against the form directly, which
 *     would wrongly flag an untouched AI-generated script (real, non-empty
 *     sections) as "dirty" merely because the form has no sections field
 *     at all;
 *   - sourceReferences are never edited by this form either, so they are
 *     always carried forward unchanged, exactly like the backend;
 *   - the final comparison reuses the identical shared
 *     `isScriptContentMeaningfullyEquivalent` helper no-op Restore and the
 *     backend's no-op Save guard both already use - never a second,
 *     parallel equality implementation.
 *
 * No request is ever sent to compute this - purely derived from the
 * current script (already in memory) and the form's own local state.
 */
function isManualEditFormMeaningfullyChanged(
  script: ScriptVersion,
  submission: { lessonTitle: string; objectives: string[]; content: string; richText: RichTextDoc },
): boolean {
  const current: ScriptRestorableContent = {
    lessonTitle: script.lessonTitle,
    objectives: script.objectives,
    content: script.content,
    sections: script.sections,
    sourceReferences: script.sourceReferences,
    // Same resolution the backend's own no-op guard uses (see
    // scripts.service.ts's toRestorableContent) - the version's stored
    // richText if any, else derived from its sections, else from its
    // content - so this never drifts into a second, inconsistent
    // definition of "this version's current formatting".
    richText: resolveEffectiveRichTextDoc({
      richText: script.richText,
      sections: script.sections,
      content: script.content,
    }),
  };
  const candidateSections = deriveManualEditSections(script.content, script.sections, submission.content);
  const candidate: ScriptRestorableContent = {
    lessonTitle: submission.lessonTitle,
    objectives: submission.objectives,
    content: submission.content,
    sections: candidateSections,
    sourceReferences: script.sourceReferences,
    richText: resolveEffectiveRichTextDoc({
      richText: submission.richText,
      sections: candidateSections,
      content: submission.content,
    }),
  };
  return !isScriptContentMeaningfullyEquivalent(current, candidate);
}

/**
 * Converts a wire `ScriptVersion` into the `ScriptRestorableContent` shape
 * `isScriptContentMeaningfullyEquivalent` compares - resolving `richText`
 * (nullable on the wire) to its always-concrete EFFECTIVE document via the
 * same shared `resolveEffectiveRichTextDoc` used everywhere else in this
 * file/the backend. Used wherever two full ScriptVersions (rather than a
 * form submission) are compared directly, e.g. the "Same as current" /
 * disabled-Restore hint below.
 */
function toEffectiveRestorableContent(version: ScriptVersion): ScriptRestorableContent {
  return {
    lessonTitle: version.lessonTitle,
    objectives: version.objectives,
    content: version.content,
    sections: version.sections,
    sourceReferences: version.sourceReferences,
    richText: resolveEffectiveRichTextDoc({
      richText: version.richText,
      sections: version.sections,
      content: version.content,
    }),
  };
}

function ScriptEditForm({
  script,
  courseId,
  lessonId,
  onCancel,
  onSave,
  onApply,
  isSaving,
}: {
  script: ScriptVersion;
  courseId: string;
  lessonId: string;
  onCancel: () => void;
  onSave: (input: { lessonTitle: string; objectives: string[]; content: string; richText: RichTextDoc }) => void;
  /**
   * TASK "AI-ASSISTED SCRIPT EDITING": parallel to `onSave` above, but for
   * the "Apply AI proposal" path - carries the extra `baseVersionId` the
   * backend's own `editScriptInputSchema`/`editScriptVersion` staleness
   * check needs (see script.ts), and - unlike `onSave`, which swallows its
   * own errors into the parent's `actionError` state (never rendered while
   * `editing === true`) - REJECTS on failure, so this form's own local
   * `applyError` state can surface a 409 "stale baseScriptVersionId"
   * message (or any other failure) right next to the proposal that caused
   * it, rather than in a banner the user can't see.
   */
  onApply: (input: {
    lessonTitle: string;
    objectives: string[];
    content: string;
    richText: RichTextDoc;
    baseVersionId: string;
  }) => Promise<void>;
  isSaving: boolean;
}) {
  const [lessonTitle, setLessonTitle] = useState(script.lessonTitle);
  const [objectivesText, setObjectivesText] = useState(script.objectives.join("\n"));
  // TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT": the
  // editor is seeded ONCE (useMemo over `script.id` - this form always
  // remounts fresh whenever "Edit script" is opened, exactly like the old
  // `useState(script.content)` it replaces) using the exact 3-tier
  // priority the task requires: this version's own stored `richText` if
  // any, else derived from its `sections` (so AI-generated headings are
  // immediately recognizable as headings, not flattened into
  // indistinguishable paragraph text), else derived from its plain
  // `content`.
  const initialRichDoc = useMemo(
    () => resolveEffectiveRichTextDoc({ richText: script.richText, sections: script.sections, content: script.content }),
    [script.id],
  );
  const [richDoc, setRichDoc] = useState<RichTextDoc>(initialRichDoc);

  // Recomputed on every render (cheap - plain string/array comparisons on a
  // small document) rather than memoized, so it always reflects the latest
  // edit with no extra effect/dependency bookkeeping.
  const submission = computeManualEditSubmission(script, lessonTitle, objectivesText, richDoc);
  const hasMeaningfulChange = isManualEditFormMeaningfullyChanged(script, submission);
  // UX-3C.5A.5A: leaving this page (or switching lesson) with unsaved manual edits asks first, and closing, reloading or
  // leaving the document with them shows the browser's own warning (the guard arms it while this form is dirty and
  // disarms it when the form unmounts: after a successful save, Cancel, or a discarded navigation). Nothing is saved or
  // generated by the guard; an AI proposal is not part of this draft and is dropped with the form as before.
  useUnsavedChangesGuard(hasMeaningfulChange);

  // -------------------------------------------------------------------------
  // TASK "AI-ASSISTED SCRIPT EDITING": the AI Edit flow's own state - see
  // this task's spec for the full architecture. Everything below operates
  // on `richDoc` above (the CURRENT, possibly-unsaved working draft) and
  // never autosaves it; AI generation only ever produces a proposal
  // (`aiGeneration.job?.scriptEditProposal`), never a ScriptVersion.
  // -------------------------------------------------------------------------

  /** The frozen selection/workingDoc/command captured the moment the user
   * picked an action in the toolbar - `null` whenever no AI edit is in
   * flight (no request yet, or the previous one was applied/cancelled/
   * invalidated). */
  const [aiEditRequest, setAiEditRequest] = useState<AiEditRequestPayload | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  /** Set (briefly, until the next AI Edit invocation) when the concurrency
   * guard below discards a pending request/proposal because `richDoc`
   * diverged from the snapshot it was requested against. */
  const [draftInvalidatedNotice, setDraftInvalidatedNotice] = useState(false);

  const aiGeneration = useStartGeneration(courseId, "script_edit");
  const aiJobActive = aiGeneration.isStarting || aiGeneration.isPolling;
  const aiBalance = useWorkspaceBalance(Boolean(aiEditRequest));
  const aiAvailableCredits = aiBalance.data?.balance?.availableCredits;
  const aiInsufficientCredits =
    aiGeneration.quote != null && aiAvailableCredits != null && aiAvailableCredits < aiGeneration.quote.estimatedCredits;
  const proposal = aiGeneration.job?.status === "succeeded" ? aiGeneration.job.scriptEditProposal ?? null : null;

  function handleAiEditRequested(payload: AiEditRequestPayload) {
    // A fresh invocation always wins over whatever the previous one was
    // doing (quoting, generating, or showing a now-abandoned proposal) -
    // `reset()` drops the old job/quote/error entirely before the request
    // effect below starts a new quote for this new payload.
    aiGeneration.reset();
    setApplyError(null);
    setDraftInvalidatedNotice(false);
    setAiEditRequest(payload);
  }

  // Requests a quote exactly once per distinct `aiEditRequest` - mirrors
  // OutlineRegenerateDialog.tsx's own "request a quote once, on open"
  // pattern. Deliberately depends only on `aiEditRequest` (not on
  // `aiGeneration.*`, which changes as a side effect of this same request)
  // so confirmQuote() clearing `quote` to start the job never re-triggers
  // a second quote for the same request.
  useEffect(() => {
    if (!aiEditRequest) return;
    if (aiGeneration.quote || aiGeneration.isQuoting || aiGeneration.job) return;
    const stageInput: Record<string, unknown> = {
      lessonId,
      baseScriptVersionId: script.id,
      workingDoc: aiEditRequest.workingDoc,
      selection: aiEditRequest.selection,
      command: aiEditRequest.command,
    };
    if (aiEditRequest.instructions) stageInput.instructions = aiEditRequest.instructions;
    void aiGeneration.requestQuote(stageInput);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiEditRequest]);

  // TASK "AI-ASSISTED SCRIPT EDITING" concurrency protection - the
  // "smallest deterministic mechanism" the spec asks for: a plain
  // Semantic (not raw JSON-string) equality check between the live working
  // draft and the exact snapshot an in-flight request/proposal was captured
  // against - `richTextDocsEquivalent` (same helper the backend's own
  // no-op-edit guard uses for this exact RichTextDoc comparison problem)
  // rather than `JSON.stringify`, so two exports of an UNCHANGED document
  // are never mistaken for a real edit merely from editor-internal
  // serialization differences (e.g. node-merge/bold-false-key bookkeeping)
  // that carry no visible-text or formatting change. A genuine edit -
  // typing, Lexical undo/redo - still diverges under this comparison and is
  // still caught. Fires at every phase (quoting, generating, or a proposal
  // already shown) - no auto-merge, no offset re-resolution, just an
  // unconditional discard per the explicit requirement, requiring the user
  // to select text and try again.
  useEffect(() => {
    if (!aiEditRequest) return;
    if (richTextDocsEquivalent(richDoc, aiEditRequest.workingDoc)) return;
    if (aiGeneration.isPolling) aiGeneration.cancel();
    aiGeneration.reset();
    setAiEditRequest(null);
    setApplyError(null);
    setDraftInvalidatedNotice(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [richDoc]);

  // A cancelled job (via handleCancelAiEdit's own aiGeneration.cancel() call,
  // or - defensively - any other path that lands the job there) leaves
  // nothing left to show: isPolling/isQuoting/error/proposal are all false
  // by then, so without this the AI-edit block would otherwise fall through
  // to the quote/confirm branch with a stale, already-discarded quote. This
  // guarantees the whole block closes once the job actually reaches that
  // terminal state.
  useEffect(() => {
    if (aiGeneration.job?.status !== "cancelled") return;
    setAiEditRequest(null);
    setApplyError(null);
    aiGeneration.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiGeneration.job?.status]);

  function handleConfirmAiEdit() {
    void aiGeneration.confirmQuote();
  }

  function handleCancelAiEdit() {
    // Cancel must only discard the proposal/pending request - never touch
    // `richDoc` (the working draft) in any way.
    if (aiGeneration.isPolling) aiGeneration.cancel();
    aiGeneration.reset();
    setAiEditRequest(null);
    setApplyError(null);
    setDraftInvalidatedNotice(false);
  }

  async function handleApplyAiEdit() {
    if (!aiEditRequest || !proposal) return;
    // Defensive re-check: the effect above already discards `aiEditRequest`
    // the moment `richDoc` diverges, but re-asserting it here directly
    // keeps Apply's own correctness independent of effect scheduling. Uses
    // the same semantic `richTextDocsEquivalent` comparison as the watcher
    // effect above (see its comment) rather than raw JSON.stringify, for
    // the identical reason - avoids rejecting a happy-path Apply (no
    // intervening user edits) purely on editor-internal serialization
    // noise, while still catching any real edit.
    if (!richTextDocsEquivalent(richDoc, aiEditRequest.workingDoc)) {
      setApplyError("Your edits changed the document since this AI edit was requested. Select text and try again.");
      return;
    }
    const replaced = replaceRichTextSelection(aiEditRequest.workingDoc, aiEditRequest.selection, proposal.replacementText);
    if (!replaced.ok) {
      setApplyError(replaced.reason);
      return;
    }
    setApplyError(null);
    const applySubmission = computeManualEditSubmission(script, lessonTitle, objectivesText, replaced.doc);
    try {
      await onApply({ ...applySubmission, baseVersionId: script.id });
      setAiEditRequest(null);
      aiGeneration.reset();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setApplyError("This script has changed since the AI edit was generated. Reload the script and try again.");
      } else {
        setApplyError(err instanceof Error ? err.message : "Could not apply this AI edit.");
      }
    }
  }

  // The original selected text, re-extracted from the frozen snapshot (not
  // from the live `richDoc`, which may have moved on) - exactly what the
  // proposal preview must show as "being replaced".
  const originalSelectedText =
    aiEditRequest && extractRichTextSelection(aiEditRequest.workingDoc, aiEditRequest.selection);

  return (
    // TASK "AI EDIT CONTEXTUAL SIDE PANEL": AI Edit is a TEMPORARY contextual
    // tool, not a permanent split-screen - this grid only switches to two
    // columns (script ~60%, AI panel ~40%, `lg:` and up) WHILE `aiEditRequest`
    // is non-null; the moment it clears (Cancel, Apply, or invalidation),
    // this reverts to the plain single-column flex layout below, and the
    // script editor is full-width again. Below `lg`, it is ALWAYS the
    // single-column layout (task spec section 7's required narrow-screen
    // fallback) - the AI panel then renders inline, in its original stacked
    // position beneath the editor, exactly as it always has.
    <div
      className={
        aiEditRequest
          ? "flex flex-col gap-4 lg:grid lg:grid-cols-[3fr_2fr] lg:items-start lg:gap-6"
          : "flex flex-col gap-4"
      }
    >
      {/* Task spec section 9: preserve the same fields/actions, but integrate
          visually - no separate heavy-bordered "form card" distinct from the
          rest of the workspace; the same uppercase-micro-label convention used
          for "Generation guidance"/"Regeneration guidance" elsewhere in this
          panel, inside the panel's own flow rather than a nested box. */}
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Editing script
          </span>
          <Badge variant="muted">Manual edit - no credits used</Badge>
        </div>
        <div className="flex flex-col gap-1.5">
          {/* ACCESSIBILITY FIX: this <label> had no `htmlFor`, so it was never
              programmatically associated with the input below it - visually
              adjacent, but not connected for assistive tech or for
              `getByLabelText`-style lookups. `htmlFor`/`id` is the smallest,
              semantically correct fix (no change to layout, styling, or
              behavior). ScriptEditForm only ever has one mounted instance at
              a time (it remounts fresh, keyed on `script.id`, whenever "Edit
              script" is reopened - see `initialRichDoc`'s own `useMemo`
              above), so a static id is safe and never collides. */}
          <label htmlFor="script-edit-lesson-title" className="text-xs font-medium text-foreground">
            Lesson title
          </label>
          <Input id="script-edit-lesson-title" value={lessonTitle} onChange={(e) => setLessonTitle(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1.5">
          {/* Same fix as "Lesson title" above - same unassociated-label pattern. */}
          <label htmlFor="script-edit-objectives" className="text-xs font-medium text-foreground">
            Objectives (one per line)
          </label>
          <Textarea
            id="script-edit-objectives"
            value={objectivesText}
            onChange={(e) => setObjectivesText(e.target.value)}
            rows={4}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          {/* Not the same pattern as above: this <label> is purely decorative
              text - the actual accessible name for the editable surface below
              comes from LexicalScriptEditor's own ContentEditable carrying
              `aria-label="Script content"` directly (see
              richTextEditor/LexicalScriptEditor.tsx), which already exactly
              matches this visible label's text. That already satisfies
              WCAG 2.5.3 (the accessible name contains the visible label) and
              is what every existing `getByLabelText("Script content")` test
              relies on - nothing to change here without touching the
              editor's own markup/behavior, which is out of scope. */}
          <label className="text-xs font-medium text-foreground">Script content</label>
          <LexicalScriptEditor
            initialDoc={initialRichDoc}
            onChange={setRichDoc}
            aiEditEnabled
            onAiEditRequested={handleAiEditRequested}
          />
        </div>

        {draftInvalidatedNotice && !aiEditRequest && (
          <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
            <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Your edits changed the document, so the pending AI edit was discarded. Select text and try again.</span>
          </div>
        )}

        <div className="flex gap-2 border-t border-border pt-4">
          <Button
            size="sm"
            // Empty-script guard: judged on whether the rich document has ANY
            // visible text (headings included), NOT on whether the derived
            // narration `submission.content` is non-empty - those differ on
            // purpose for a document that is entirely heading block(s) (see
            // `richDocHasVisibleText`'s doc comment in richText.ts), and that
            // must stay saveable.
            disabled={isSaving || !richDocHasVisibleText(richDoc) || !hasMeaningfulChange}
            onClick={() => onSave(submission)}
          >
            {isSaving ? "Saving..." : "Save changes"}
          </Button>
          <Button size="sm" variant="outline" onClick={onCancel} disabled={isSaving}>
            Cancel
          </Button>
        </div>
      </div>

      {aiEditRequest && (
        // TASK "AI EDIT CONTEXTUAL SIDE PANEL": on `lg`+ (desktop/wide
        // layouts), this is the grid's second column - `sticky`/`self-start`
        // so the quote/proposal controls stay visible while a long script
        // scrolls beneath, pinned against the real page scroll (this page
        // has no intermediate `overflow` container - see
        // LexicalScriptEditor.tsx's own doc comment on its Toolbar's
        // `sticky top-16` for why that is - so `top-20` here (below the sticky application header) resolves against
        // the actual viewport, exactly like the editor's toolbar already
        // does). Below `lg`, none of the sticky/grid classes apply - this
        // renders inline, full-width, in the normal document flow right
        // where it always has (task spec section 7's narrow-screen
        // fallback).
        <div
          data-testid="ai-edit-panel"
          className="flex flex-col gap-3 rounded-md border border-primary/30 bg-primary/5 p-3 lg:sticky lg:top-20 lg:self-start"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-primary">
              AI Edit · {aiEditRequestLabel(aiEditRequest.command, aiEditRequest.instructions)}
            </span>
            {/* TASK "FIX MISLEADING PRE-GENERATION PROPOSAL LABEL": this
                badge asserts that an AI-generated replacement exists and
                is not yet saved - true only once `proposal` is populated
                (post-generation). Before generation runs (the quote/
                confirmation state) and while it is in flight, there is no
                proposal yet - showing this badge then wrongly implied the
                selected SOURCE text being previewed above was already an
                AI-generated proposal. Gated on `proposal` so it appears
                exactly when the "Proposed" preview below it does. */}
            {proposal && <Badge variant="muted">Proposal · not saved</Badge>}
          </div>

          {originalSelectedText && originalSelectedText.ok && (
            <div className="flex flex-col gap-1 text-sm">
              <span className="text-xs font-medium text-muted-foreground">
                {proposal ? "Original" : "Selected text"}
              </span>
              <div className="max-h-64 overflow-y-auto rounded-md border border-border bg-background px-2.5 py-1.5 text-foreground">
                <MultilineTextPreview text={originalSelectedText.text} />
              </div>
            </div>
          )}

          {proposal ? (
            <>
              <div className="flex flex-col gap-1 text-sm">
                <span className="text-xs font-medium text-muted-foreground">Proposed</span>
                <div className="max-h-64 overflow-y-auto rounded-md border border-success/30 bg-success/10 px-2.5 py-1.5 text-foreground">
                  <MultilineTextPreview text={proposal.replacementText} />
                </div>
              </div>
              {applyError && <p className="text-sm text-danger">{applyError}</p>}
              <div className="flex gap-2">
                <Button size="sm" onClick={() => void handleApplyAiEdit()}>
                  Apply
                </Button>
                <Button size="sm" variant="outline" onClick={handleCancelAiEdit}>
                  Cancel
                </Button>
              </div>
            </>
          ) : aiJobActive || aiGeneration.job?.status === "cancel_requested" || aiGeneration.error ? (
            <>
              <GenerationJobStatus generation={aiGeneration} />
              {!aiJobActive && aiGeneration.job?.status !== "cancel_requested" && (
                <Button size="sm" variant="outline" onClick={handleCancelAiEdit}>
                  Cancel
                </Button>
              )}
            </>
          ) : (
            <>
              <GenerationEstimate
                quote={aiGeneration.quote}
                isQuoting={aiGeneration.isQuoting}
                availableCredits={aiAvailableCredits}
                insufficient={aiInsufficientCredits}
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  onClick={handleConfirmAiEdit}
                  disabled={!aiGeneration.quote || aiGeneration.isQuoting || aiInsufficientCredits}
                >
                  Confirm and generate
                </Button>
                <Button size="sm" variant="outline" onClick={handleCancelAiEdit}>
                  Cancel
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Read-only rendering of one historical ScriptVersion's own stored data -
 * TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 6/7: lesson title,
 * objectives, narration (sections if present, else the flattened `content`
 * fallback - same rule the current-script view above already uses),
 * word count, and estimated duration. Deliberately reads ONLY the `version`
 * prop passed to it - never the lesson's current script - so a historical
 * preview can never be contaminated with current-version state (section 7's
 * explicit "be careful not to mix current-version state into the preview").
 *
 * TASK "IMPROVE THE VERSION/STATUS HIERARCHY..." requirement 3: a version
 * opened through View must make its CURRENT/historical state just as
 * explicit as the main current-script header does above - the user should
 * never have to guess whether what they're reading is the live version or
 * an old draft. `isCurrent` is passed in rather than inferred here from
 * `displayNumber`/`version.version` (requirement/important-semantics: "the
 * highest internal ScriptVersion.version is NOT necessarily current" -
 * this must only ever be an id comparison against the lesson's actual
 * `currentScriptVersionId`-identified script, done once by the caller - see
 * LessonScriptPanel's own render below).
 */
function ScriptVersionPreview({
  version,
  displayNumber,
  isCurrent,
}: {
  version: ScriptVersion;
  displayNumber: number;
  isCurrent: boolean;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-md border border-border bg-muted/15 p-3">
      <div className="flex flex-col gap-1">
        {/* Visual refinement pass: the workflow status ("In review" /
            "Approved" / etc.) is already shown right above this preview, in
            the collapsed history row's own badge (ScriptHistoryRow below) -
            repeating it here would be redundant, so this heading instead
            carries the Current/Historical badge, same restrained "muted"
            styling as the current-version header above uses for its own
            "Current" badge. */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base font-semibold text-foreground">Version {displayNumber}</span>
          {/* TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT":
              display-only terminology change confirmed zero-semantic-impact
              by the preceding audit - "Previous" reads more naturally than
              "Historical" for a non-current version. Purely a label; the
              underlying id-based isCurrent check, and every backend
              status/enum, are completely unchanged. */}
          <Badge variant="muted">{isCurrent ? "Current" : "Previous"}</Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          {version.wordCount != null && <>{version.wordCount.toLocaleString()} words</>}
          {version.durationSeconds != null && <> · ~{formatDuration(version.durationSeconds)}</>}
        </p>
        <p className="text-sm font-medium text-foreground">{version.lessonTitle}</p>
      </div>
      {version.objectives.length > 0 && (
        <ul className="flex list-disc flex-col gap-0.5 pl-4 text-sm text-foreground">
          {version.objectives.map((objective, idx) => (
            <li key={idx}>{objective}</li>
          ))}
        </ul>
      )}
      <ScriptBody script={version} />
    </div>
  );
}

/**
 * One row of the version-history list - TASK "COMPLETE SCRIPT VERSION
 * HISTORY UX": View (read-only inline preview, section 6/7), Delete
 * (eligible drafts only, with confirmation, section 8-11), and Restore
 * (section 3/12 - disabled with a "Same as current" hint when this
 * version's meaningful content already equals the current script's, rather
 * than letting the user fire a Restore that the backend will correctly but
 * silently turn into a no-op).
 *
 * Section 12's frontend no-op detection deliberately reuses
 * `isScriptContentMeaningfullyEquivalent` from packages/shared - the exact
 * same function scripts.service.ts's backend no-op-Restore protection
 * calls - rather than a second, independent frontend comparison. If that
 * shared function were ever unavailable, the fallback is to leave Restore
 * enabled and let the backend's own idempotency handle it (section 12's
 * explicit instruction) - not to invent a separate approximation here.
 *
 * Eligibility shown for Delete is convenience only (section 8: "Frontend
 * hiding/disabling is convenience only") - the backend independently
 * enforces every rule (deleteScriptVersion) and returns a clean error for
 * anything this frontend check missed (e.g. a SlideDeckVersion built from
 * this exact historical draft, which this panel has no visibility into).
 */
function ScriptHistoryRow({
  version,
  displayNumber,
  current,
  approvedVersionId,
  viewing,
  onToggleView,
  onRestore,
  isRestoring,
  onDelete,
  isDeleting,
}: {
  version: ScriptVersion;
  displayNumber: number;
  current: ScriptVersion | null;
  approvedVersionId: string | null;
  viewing: boolean;
  onToggleView: () => void;
  onRestore: () => void;
  isRestoring: boolean;
  onDelete: () => void;
  isDeleting: boolean;
}) {
  const isProtected =
    version.status === "approved" || version.status === "waived" || version.id === approvedVersionId;
  const isSameAsCurrent =
    Boolean(current) &&
    isScriptContentMeaningfullyEquivalent(
      toEffectiveRestorableContent(current as ScriptVersion),
      toEffectiveRestorableContent(version),
    );

  return (
    <li className="flex flex-col gap-2 rounded-md border border-border p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          {/* Visual refinement pass: slightly larger/bolder than before,
              while staying clearly subordinate to the current-version
              header's text-lg font-bold heading above - and without
              growing this row's height (p-2.5 padding already
              accommodates text-base comfortably). */}
          <span className="text-base font-semibold text-foreground">Version {displayNumber}</span>
          <Badge variant={version.status === "approved" || version.status === "waived" ? "success" : "muted"}>
            {humanizeScriptStatus(version.status)}
          </Badge>
          {isSameAsCurrent && <span className="text-xs text-muted-foreground">Same as current</span>}
        </span>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" aria-expanded={viewing} onClick={onToggleView}>
            {viewing ? (
              <>
                <IconChevronUp className="h-3.5 w-3.5" /> Hide
              </>
            ) : (
              <>
                <IconChevronDown className="h-3.5 w-3.5" /> View
              </>
            )}
          </Button>
          {!isProtected && (
            <Button
              size="sm"
              variant="ghost"
              className="text-danger hover:text-danger"
              disabled={isDeleting}
              onClick={onDelete}
            >
              <IconTrash className="h-3.5 w-3.5" /> Delete
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={isRestoring || isSameAsCurrent}
            onClick={onRestore}
          >
            Restore
          </Button>
        </div>
      </div>
      {viewing && (
        <ScriptVersionPreview
          version={version}
          displayNumber={displayNumber}
          // TASK "IMPROVE THE VERSION/STATUS HIERARCHY...": an id
          // comparison against the lesson's actual current script, never
          // against `displayNumber`/`version.version` - `current` is
          // always historical in practice here (this row only ever renders
          // for `olderVersions`, which already excludes the current
          // script's own id - see LessonScriptPanel's render below), but
          // this stays an explicit id check rather than a hardcoded
          // `false` so it can never silently go wrong if that invariant
          // ever changes.
          isCurrent={Boolean(current) && version.id === current!.id}
        />
      )}
    </li>
  );
}

/**
 * Self-sufficient panel (matches StrategyPanel/ResearchPanel's convention):
 * given only courseId/lessonId, fetches its own current script and drives
 * generation/edit/approve/restore entirely through useScripts.ts's hooks.
 * Readiness for script generation (outline approved/waived) is checked by
 * the parent LessonWorkspacePage, which only renders this panel once that
 * prerequisite holds - this panel assumes it is safe to offer generation.
 *
 * Task: Lesson Script Workspace UX + Visual Alignment - redesigned from the
 * original MVP form/card into a production workspace where, before a
 * script exists, generating one is the primary task (guidance textarea +
 * quote/balance + Generate script), and once a script exists, the script
 * content itself becomes the dominant element and the guidance textarea
 * moves into a Regenerate-triggered disclosure rather than sitting
 * permanently at the top. Generation/version/approval backend semantics,
 * and polling behavior, are unchanged - see useGeneration.ts/useScripts.ts.
 */
export function LessonScriptPanel({ courseId, lessonId }: { courseId: string; lessonId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, isFetching } = useCurrentScript(courseId, lessonId);
  const { data: historyData } = useScriptVersions(courseId, lessonId);
  const editScript = useEditScript(courseId, lessonId);
  const approveVersion = useApproveScriptVersion(courseId, lessonId);
  const restoreVersion = useRestoreScriptVersion(courseId, lessonId);
  const deleteVersion = useDeleteScriptVersion(courseId, lessonId);

  const [instructions, setInstructions] = useState("");
  const [editing, setEditing] = useState(false);
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 6/20: which historical
  // version (if any) has its read-only preview expanded, and which one a
  // Delete confirmation dialog is currently open for. Both are plain local
  // UI state - View never touches the server, and Delete's confirmation is
  // closed/cleared on both Cancel and a successful delete (section 20: "if
  // the deleted version is currently open in View, close that preview
  // cleanly").
  const [viewingVersionId, setViewingVersionId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScriptVersion | null>(null);

  const generation = useStartGeneration(courseId, "script", {
    onSucceeded: () => {
      queryClient.invalidateQueries({ queryKey: currentScriptKey(courseId, lessonId) });
      setRegenerateOpen(false);
    },
  });

  const script = data?.script ?? null;
  const isFinalizing = generation.job?.status === "succeeded" && (!script || isFetching);
  const jobActive = generation.isStarting || generation.isPolling;
  // Quote/balance are only meaningful while an actual Generate/Regenerate
  // action is reachable: before any script exists, or while the
  // Regenerate disclosure is open. Gating on this (rather than requesting
  // a quote unconditionally on mount) keeps an idle, already-approved
  // script from firing quote/balance requests it will never use.
  const quoteRelevant = !jobActive && (!script || regenerateOpen);

  // Pre-generation / regeneration quote, debounced on instruction changes
  // (Task spec section 3: "be careful not to request a quote on every
  // keystroke"). Fires once on mount of a quote-relevant state (empty
  // instructions) and again, after the debounce window, each time the
  // guidance text actually changes.
  useEffect(() => {
    if (!quoteRelevant) return;
    const handle = setTimeout(() => {
      const stageInput: Record<string, unknown> = { lessonId };
      if (instructions.trim()) stageInput.instructions = instructions.trim();
      void generation.requestQuote(stageInput);
    }, QUOTE_DEBOUNCE_MS);
    return () => clearTimeout(handle);
    // generation.requestQuote is stable (useCallback keyed on courseId/stage).
  }, [quoteRelevant, instructions, lessonId, generation.requestQuote]);

  const balanceQuery = useWorkspaceBalance(quoteRelevant);
  const availableCredits = balanceQuery.data?.balance?.availableCredits;
  const insufficientCredits =
    generation.quote != null && availableCredits != null && availableCredits < generation.quote.estimatedCredits;
  const generateDisabled = jobActive || insufficientCredits;

  if (isLoading) {
    return <Skeleton className="h-32 w-full" />;
  }
  if (isError) {
    return <p className="text-sm text-danger">Could not load this lesson's script.</p>;
  }

  const isStale = script?.status === "stale";
  const isApprovedOrWaived = script?.status === "approved" || script?.status === "waived";
  const versions = historyData?.versions ?? [];
  const olderVersions = script ? versions.filter((v) => v.id !== script.id) : [];
  // TASK "FIX USER-FACING SCRIPT VERSION NUMBERING AFTER DELETIONS" section
  // 5: the display-number mapping must span the current version AND every
  // historical version together, as ONE sequence - never computed
  // separately for "current" vs. "history". `versions` (from
  // useScriptVersions) already includes the current version in practice,
  // but the union with `script` below is kept as a defensive guarantee -
  // so the current version's own display number is never undefined even
  // if the two queries (useCurrentScript / useScriptVersions) are
  // momentarily out of sync with each other.
  const allExistingVersions = script && !versions.some((v) => v.id === script.id) ? [...versions, script] : versions;
  const displayNumbers = buildScriptVersionDisplayNumbers(allExistingVersions);

  // Clicking Generate/Regenerate script is itself the authorization (Task
  // spec section 3) - no separate confirm step. When a quote has already
  // been fetched for the current instructions, confirm it directly
  // (createJobFromQuote, reusing that exact already-shown estimate rather
  // than quoting a second time); if none is ready yet (e.g. the debounce
  // hasn't resolved), start() falls back to its own atomic quote+job call.
  function handleConfirmGenerate() {
    if (generation.quote) {
      void generation.confirmQuote();
    } else {
      const stageInput: Record<string, unknown> = { lessonId };
      if (instructions.trim()) stageInput.instructions = instructions.trim();
      void generation.start(stageInput);
    }
  }

  function handleCancelRegenerate() {
    setRegenerateOpen(false);
    generation.clearQuote();
  }

  async function handleApprove() {
    if (!script) return;
    setActionError(null);
    try {
      await approveVersion.mutateAsync(script.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not approve this script.");
    }
  }

  async function handleRestore(versionId: string) {
    setActionError(null);
    try {
      // A no-op Restore (section 3) resolves successfully here exactly like
      // a real one - the backend returns the existing current version
      // rather than an error, so there is nothing special to branch on; the
      // UI simply stays as it is (section 12's "the UI should simply remain
      // unchanged" fallback), since there is no new version to reflect.
      await restoreVersion.mutateAsync(versionId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not restore that version.");
    }
  }

  function handleToggleView(versionId: string) {
    setViewingVersionId((current) => (current === versionId ? null : versionId));
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setActionError(null);
    try {
      await deleteVersion.mutateAsync(deleteTarget.id);
      // Section 20: close a preview of the version we just deleted, so no
      // stale historical content is left visible.
      setViewingVersionId((current) => (current === deleteTarget.id ? null : current));
      setDeleteTarget(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not delete that version.");
      setDeleteTarget(null);
    }
  }

  // showJobStatus covers queued/running/starting AND a start/quote error -
  // GenerationJobStatus itself renders null outside those states, so this
  // is also how we know when to show the quote/Generate row instead.
  // Fix2C: a job held for review (operator_hold) is neither active nor an error, but its panel must stay visible instead of silently offering a fresh generation (which would be refused with a 409).
  const showJobStatus = jobActive || Boolean(generation.error) || generation.job?.status === "operator_hold";

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Script
          </CardTitle>
          {script ? (
            <Badge variant={scriptBadgeVariant(script.status)}>{humanizeScriptStatus(script.status)}</Badge>
          ) : (
            <Badge variant="muted">Not generated</Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {!script && !isFinalizing && (
          <>
            <p className="text-sm text-muted-foreground">
              Create the narration script for this lesson. Review and approve it before moving on to slides.
            </p>

            <div className="flex flex-col gap-1.5 border-t border-border pt-4">
              <div className="flex items-baseline justify-between gap-3">
                <label className="text-xs font-medium text-foreground">Generation guidance</label>
                <span className="text-xs text-muted-foreground">Optional</span>
              </div>
              <p className="text-xs text-muted-foreground">
                Tell AI anything you want it to emphasize, adjust, or include.
              </p>
              <Textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="e.g. Add more beginner-friendly examples"
                rows={2}
                className="text-sm"
                disabled={jobActive}
              />
            </div>

            {showJobStatus ? (
              <div className="border-t border-border pt-4">
                <GenerationJobStatus generation={generation} />
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
                <GenerationEstimate
                  quote={generation.quote}
                  isQuoting={generation.isQuoting}
                  availableCredits={availableCredits}
                  insufficient={insufficientCredits}
                />
                <Button onClick={handleConfirmGenerate} disabled={generateDisabled}>
                  Generate script
                </Button>
              </div>
            )}
          </>
        )}

        {isFinalizing && <p className="text-sm text-muted-foreground">Finalizing your script...</p>}

        {script && (
          <>
            {editing ? (
              <>
              <ScriptEditForm
                script={script}
                courseId={courseId}
                lessonId={lessonId}
                isSaving={editScript.isPending}
                onCancel={() => setEditing(false)}
                onSave={async (input) => {
                  setActionError(null);
                  try {
                    await editScript.mutateAsync(input);
                    setEditing(false);
                  } catch (err) {
                    setActionError(err instanceof Error ? err.message : "Could not save this script edit.");
                  }
                }}
                // TASK "AI-ASSISTED SCRIPT EDITING": parallel to onSave above,
                // but REJECTS on failure instead of swallowing into
                // actionError (never rendered while editing === true) - see
                // ScriptEditForm's own onApply doc comment for why.
                onApply={async (input) => {
                  await editScript.mutateAsync(input);
                  setEditing(false);
                }}
              />
              {/* B5.6 (F44): a refused save (e.g. 409 SCRIPT_BASIS_SUPERSEDED) keeps the editor and the unsaved text open and says why. */}
              {actionError && (
                <p role="alert" className="text-sm text-danger">
                  {actionError}
                </p>
              )}
              </>
            ) : (
              <>
                {/* TASK "IMPROVE THE VERSION/STATUS HIERARCHY..." (visual
                    refinement pass) - "Version N" is now sized/weighted to
                    read as the heading for the script content below it
                    (requirement: "noticeably" larger, stronger weight than
                    before), with a small, neutral "Current" badge next to
                    it rather than a "Current version" phrase folded into
                    the metadata sentence - restrained (Badge's "muted"
                    variant, the same neutral styling already used
                    elsewhere in this panel, e.g. "Same as current" context)
                    so it never visually competes with the workflow-status
                    badge in the CardHeader far to the right ("In review" /
                    "Approved" / etc.). This block is only ever reached when
                    `script` holds the lesson's CURRENT script (straight
                    from useCurrentScript/`/scripts/current`, the same
                    `currentScriptVersionId`-backed endpoint - see this
                    task's important-semantics note), so the "Current"
                    badge is unconditional here - never inferred from
                    `script.version` being the highest number (see
                    ScriptVersionPreview below for the historical
                    counterpart, used when a DIFFERENT, non-current version
                    is opened via View from history). Word count is
                    formatted with toLocaleString() ("1,426 words", not
                    "1426 words"). */}
                <div className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-lg font-bold text-foreground">
                      Version {scriptVersionDisplayNumber(displayNumbers, script)}
                    </p>
                    <Badge variant="muted">Current</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {script.wordCount != null && <>{script.wordCount.toLocaleString()} words</>}
                    {script.durationSeconds != null && <> · ~{formatDuration(script.durationSeconds)}</>}
                  </p>
                </div>

                {isStale && (
                  <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
                    <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <p>
                      The outline for this lesson changed after this script was approved, so it is no longer
                      slide-ready. Regenerate the script for a fresh version, or restore an earlier version from the
                      history below.
                    </p>
                  </div>
                )}

                {actionError && <p className="text-sm text-danger">{actionError}</p>}

                {/* The script itself, as the dominant, readable content -
                    sections separated by spacing rather than nested Cards,
                    whitespace preserved, headings restrained but distinct
                    from body copy. */}
                <ScriptBody script={script} />

                {regenerateOpen && (
                  <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/15 p-4">
                    <div className="flex items-baseline justify-between gap-3">
                      <label className="text-xs font-medium text-foreground">Regeneration guidance</label>
                      <span className="text-xs text-muted-foreground">Optional</span>
                    </div>
                    <p className="text-xs text-muted-foreground">What should AI change in the next version?</p>
                    <Textarea
                      value={instructions}
                      onChange={(e) => setInstructions(e.target.value)}
                      placeholder="e.g. Add more beginner-friendly examples"
                      rows={2}
                      className="text-sm"
                      disabled={jobActive}
                    />

                    {showJobStatus ? (
                      <GenerationJobStatus generation={generation} />
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <GenerationEstimate
                          quote={generation.quote}
                          isQuoting={generation.isQuoting}
                          availableCredits={availableCredits}
                          insufficient={insufficientCredits}
                        />
                        <div className="flex gap-2">
                          <Button variant="outline" size="sm" onClick={handleCancelRegenerate} disabled={jobActive}>
                            Cancel
                          </Button>
                          <Button size="sm" onClick={handleConfirmGenerate} disabled={generateDisabled}>
                            Regenerate script
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Secondary actions (left) vs. the primary review action
                    (right) - Task spec section 5's "secondary actions /
                    primary review action" row. */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                      <IconEdit className="h-3.5 w-3.5" /> Edit script
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setRegenerateOpen((v) => !v)}
                      disabled={jobActive}
                    >
                      <IconRefresh className="h-3.5 w-3.5" /> Regenerate
                    </Button>
                    {olderVersions.length > 0 && (
                      <Button size="sm" variant="ghost" onClick={() => setShowHistory((v) => !v)}>
                        {showHistory ? "Hide" : "Show"} previous versions ({olderVersions.length})
                      </Button>
                    )}
                  </div>
                  {!isApprovedOrWaived && !isStale && (
                    <Button size="sm" disabled={approveVersion.isPending} onClick={handleApprove}>
                      <IconCheckCircle className="h-3.5 w-3.5" />{" "}
                      {approveVersion.isPending ? "Approving..." : "Approve script"}
                    </Button>
                  )}
                </div>

                {showHistory && olderVersions.length > 0 && (
                  <ul className="flex flex-col gap-2 border-t border-border pt-3">
                    {olderVersions.map((v) => (
                      <ScriptHistoryRow
                        key={v.id}
                        version={v}
                        displayNumber={scriptVersionDisplayNumber(displayNumbers, v)}
                        current={script}
                        approvedVersionId={historyData?.approvedVersionId ?? null}
                        viewing={viewingVersionId === v.id}
                        onToggleView={() => handleToggleView(v.id)}
                        onRestore={() => handleRestore(v.id)}
                        isRestoring={restoreVersion.isPending}
                        onDelete={() => setDeleteTarget(v)}
                        isDeleting={deleteVersion.isPending}
                      />
                    ))}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </CardContent>

      {/* TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 10: explicit
          confirmation before a permanent, unrecoverable delete, using the
          app's existing AlertDialog pattern (built on Dialog) rather than
          window.confirm - same convention as OutlineVersionPanel's
          module/lesson/topic delete confirmations. Destructive styling on
          the confirm action itself comes from AlertDialog's own
          `destructive` prop. */}
      <AlertDialog
        open={deleteTarget != null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={deleteTarget ? `Delete Version ${scriptVersionDisplayNumber(displayNumbers, deleteTarget)}?` : ""}
        description="This permanently removes this draft version and cannot be undone."
        confirmLabel="Delete version"
        destructive
        isConfirming={deleteVersion.isPending}
        onConfirm={handleConfirmDelete}
      />
    </Card>
  );
}
