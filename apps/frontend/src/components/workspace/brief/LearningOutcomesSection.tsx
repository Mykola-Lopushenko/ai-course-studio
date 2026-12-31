import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CanonicalBriefVersion } from "@ai-course-builder/shared";
import { LEARNING_OUTCOMES_MAX_COUNT, LEARNING_OUTCOME_MAX_LENGTH, readCanonicalOutcomes } from "@ai-course-builder/shared";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { IconChevronDown, IconChevronUp, IconPlus, IconTrash } from "@/components/icons";
import { ApiError } from "@/lib/api-client";
import { useUnsavedChangesGuard } from "@/lib/navigationGuard";
import { canonicalBriefKey, useResolveOutcomesConflict, useSaveLearningOutcomes } from "@/hooks/useCanonicalBrief";
import { LearningOutcomesAiPanel } from "./LearningOutcomesAiPanel";
import { useKeepFocusClear } from "@/lib/useKeepFocusClear";
import { describeIssue, isDirty, moveItem, newOutcomeKey, ordinal, splitActionPhrase, textsOf, toItems, validateItems, type OutcomeItem } from "./outcomesModel";

type SaveState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "failed"; message: string }
  | { kind: "revision_conflict" }
  | { kind: "blocked"; message: string };

const BLOCKED_CODES: Record<string, string> = {
  CANONICAL_DRAFT_EXISTS: "A draft of this brief already exists. Open the draft to edit it.",
  OUTCOMES_CONFLICT_UNRESOLVED: "Resolve the Setup / Brief outcomes conflict first.",
  CANONICAL_BASE_NOT_EDITABLE: "A newer version of this brief exists. Reload to edit the latest one.",
  CANONICAL_VERSION_STALE: "This version is out of date. Reload to edit the latest one.",
  CANONICAL_VERSION_SUPERSEDED: "A newer version of this brief exists. Reload to edit the latest one.",
  CANONICAL_BASIS_OUTDATED: "Your Setup changed after this brief was analysed. Re-run the analysis before editing.",
  INTAKE_RECONCILIATION_REQUIRED: "Your Setup has unsaved-to-brief changes. Reconcile it before editing.",
};

export interface LearningOutcomesSectionProps {
  courseId: string;
  brief: CanonicalBriefVersion;
  /** The caller decides everything that makes this version read-only (archived course, history, another draft exists, a running operation). */
  readOnly: { reason: string | null };
  /** From the versions read: whether AI suggestions can run at all right now. */
  aiAvailable: boolean;
  /** True while another Brief operation (confirm, re-run, decision save) is running: editing starts only when none is. */
  busy: boolean;
  /** Reports whether there are unsaved outcome edits (so the caller can protect them when the user switches versions). */
  onDirtyChange?: (dirty: boolean) => void;
  /** Called after THIS tab's own awaited write succeeded (save / resolve), so the caller can acknowledge the revision it produced. */
  onOwnWrite?: () => void;
  /** Called BEFORE this section sends a write; returns the function to call when that write has settled (after onOwnWrite). Lets the page hold its external-change check while our own bump lands. */
  onOwnWriteStart?: () => () => void;
  /** The page already shows its own "changed somewhere else" notice: the editor then shows only its short pause hint, not a second banner. */
  externalChange?: boolean;
}

/**
 * UX-3C.5C/5D. The first-class Learning Outcomes section of the Brief: numbered, editable (add / edit / remove / reorder with a keyboard alternative), explicit conflict
 * resolution, and AI suggestions. Saving is a NON-paid draft write; it never confirms the Brief and never changes downstream content.
 */
export function LearningOutcomesSection({ courseId, brief, readOnly, aiAvailable, busy, onDirtyChange, onOwnWrite, onOwnWriteStart, externalChange = false }: LearningOutcomesSectionProps) {
  const savedOutcomes = readCanonicalOutcomes(brief.contentJson) ?? [];
  const confirmed = brief.status === "approved" || brief.status === "waived";
  const save = useSaveLearningOutcomes(courseId);
  const resolve = useResolveOutcomesConflict(courseId);
  const queryClient = useQueryClient();

  const [editing, setEditing] = useState(false);
  const [items, setItems] = useState<OutcomeItem[]>(() => toItems(savedOutcomes));
  // The version + revision the local edit started from. Sent as the concurrency token: if the draft moved meanwhile the server refuses (never overwrites).
  const editBase = useRef<{ id: string; revision: number } | null>(null);
  const [state, setState] = useState<SaveState>({ kind: "idle" });
  const [announcement, setAnnouncement] = useState("");
  const [showIssues, setShowIssues] = useState(false);
  const focusKey = useRef<string | null>(null);
  const saveBarRef = useRef<HTMLDivElement | null>(null);
  useKeepFocusClear(saveBarRef); // the sticky save bar must never cover the focused outcome field (not only a CSS scroll margin)
  const fieldRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());

  const dirty = editing && isDirty(items, savedOutcomes);
  useUnsavedChangesGuard(dirty, () => {
    setEditing(false);
    setItems(toItems(savedOutcomes));
  });

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  // Not while our own save is in flight: the refetch it triggers renders BEFORE the save settles, and that is our own bump, not another tab's change.
  const serverMoved = editing && state.kind !== "saving" && editBase.current !== null && (editBase.current.id !== brief.id || editBase.current.revision !== brief.revision);

  // Not editing: the list always mirrors the server. Editing: local edits are NEVER replaced by a refetch (a change elsewhere is reported instead).
  useEffect(() => {
    if (!editing) setItems(toItems(readCanonicalOutcomes(brief.contentJson) ?? []));
  }, [brief.id, brief.revision, brief.contentJson, editing]);

  useEffect(() => {
    if (focusKey.current === null) return;
    const el = fieldRefs.current.get(focusKey.current);
    focusKey.current = null;
    el?.focus();
  });

  const issues = validateItems(items);
  const canEdit = readOnly.reason === null && !busy;
  const conflict = brief.seedProvenance?.outcomes.conflict ?? null;
  const resolution = brief.seedProvenance?.outcomes.resolution ?? null;
  const unresolved = conflict !== null && resolution === null && !confirmed;

  /** Reload the latest version from the server; the stale local edits are dropped only by this explicit action. */
  function reloadLatest() {
    setEditing(false);
    setState({ kind: "idle" });
    void queryClient.invalidateQueries({ queryKey: canonicalBriefKey(courseId) });
  }

  function startEditing() {
    editBase.current = { id: brief.id, revision: brief.revision };
    setItems(toItems(savedOutcomes));
    setState({ kind: "idle" });
    setShowIssues(false);
    setEditing(true);
  }
  function cancelEditing() {
    setEditing(false);
    setItems(toItems(savedOutcomes));
    setState({ kind: "idle" });
    setAnnouncement("Changes cancelled.");
  }
  function update(key: string, text: string) {
    setItems((prev) => prev.map((i) => (i.key === key ? { ...i, text } : i)));
    if (state.kind === "saved" || state.kind === "failed") setState({ kind: "idle" });
  }
  function add() {
    const key = newOutcomeKey();
    setItems((prev) => [...prev, { key, text: "" }]);
    focusKey.current = key;
    setAnnouncement(`Outcome ${items.length + 1} added.`); // spoken as a plain number; the padded "02" is only the visual label
  }
  function remove(key: string) {
    const index = items.findIndex((i) => i.key === key);
    setItems((prev) => prev.filter((i) => i.key !== key));
    setAnnouncement(`Outcome ${index + 1} removed.`);
  }
  function move(key: string, delta: -1 | 1) {
    const from = items.findIndex((i) => i.key === key);
    const to = from + delta;
    if (to < 0 || to >= items.length) return;
    setItems((prev) => moveItem(prev, from, to));
    focusKey.current = key;
    setAnnouncement(`Outcome moved to position ${to + 1} of ${items.length}.`);
  }

  /** Refetches the current brief and reports whether its saved outcomes are exactly the local edits. A failed refetch is "not verified". */
  async function persistedOutcomesMatch(): Promise<boolean> {
    try {
      await queryClient.refetchQueries({ queryKey: canonicalBriefKey(courseId), exact: true });
      const latest = queryClient.getQueryData<{ canonicalBrief: CanonicalBriefVersion | null }>(canonicalBriefKey(courseId))?.canonicalBrief;
      const persisted = latest ? readCanonicalOutcomes(latest.contentJson) : null;
      const wanted = textsOf(items);
      return persisted !== null && persisted.length === wanted.length && persisted.every((t, i) => t === wanted[i]) && latest?.status === "in_review";
    } catch {
      return false;
    }
  }

  async function handleSave() {
    if (state.kind === "saving") return;
    setShowIssues(true);
    if (issues.length > 0 || editBase.current === null) return;
    setState({ kind: "saving" });
    const endOwnWrite = onOwnWriteStart?.();
    try {
      await save.mutateAsync({ baseVersionId: editBase.current.id, expectedRevision: editBase.current.revision, outcomes: textsOf(items) });
      onOwnWrite?.();
      // Saved ONLY after the server confirmed it (the response, not the click).
      setEditing(false);
      setState({ kind: "saved" });
      setAnnouncement(confirmed ? "Draft saved. The confirmed brief is unchanged until you confirm the draft." : "Draft saved.");
    } catch (err) {
      if (err instanceof ApiError && (err.code === "CANONICAL_REVISION_CONFLICT" || err.code === "CANONICAL_DRAFT_EXISTS" || err.status === null || (err.status ?? 0) >= 500)) {
        // F3: the server never claims a replay. After a conflict OR an ambiguous response the client verifies against the persisted state: only when the latest saved draft
        // already holds exactly these outcomes is the save reported as done (the end state is what the user asked for); anything else stays a conflict / failure.
        const verified = await persistedOutcomesMatch();
        if (verified) {
          setEditing(false);
          setState({ kind: "saved" });
          setAnnouncement("Draft saved.");
        } else if (err.code === "CANONICAL_REVISION_CONFLICT" || err.code === "CANONICAL_DRAFT_EXISTS") setState({ kind: "revision_conflict" });
        else setState({ kind: "failed", message: "We couldn't confirm that your outcomes were saved. Reload the Brief to check; your edits are still here." });
      } else if (err instanceof ApiError && err.code === "CANONICAL_REVISION_CONFLICT") setState({ kind: "revision_conflict" });
      else if (err instanceof ApiError && err.code && BLOCKED_CODES[err.code]) setState({ kind: "blocked", message: BLOCKED_CODES[err.code]! });
      else setState({ kind: "failed", message: "We couldn't save your outcomes. Your edits are still here - please try again." });
    } finally {
      endOwnWrite?.();
    }
  }

  async function handleResolve(choice: "use_setup" | "preserve_brief" | "manual") {
    if (!conflict) return;
    if (choice === "manual") {
      // Manual resolution = edit first, then Save with the explicit choice: start from the Setup value, the user rewrites it.
      editBase.current = { id: brief.id, revision: brief.revision };
      setItems(toItems(conflict.setupOutcomes));
      setEditing(true);
      return;
    }
    const endOwnWrite = onOwnWriteStart?.();
    try {
      await resolve.mutateAsync({ versionId: brief.id, expectedRevision: brief.revision, choice });
      onOwnWrite?.();
      setAnnouncement("Conflict resolved.");
    } catch (err) {
      setState(err instanceof ApiError && err.code === "CANONICAL_REVISION_CONFLICT" ? { kind: "revision_conflict" } : { kind: "failed", message: "We couldn't resolve the conflict. Nothing was changed." });
    } finally {
      endOwnWrite?.();
    }
  }

  async function saveManualResolution() {
    if (!conflict || editBase.current === null) return;
    setShowIssues(true);
    if (issues.length > 0) return;
    setState({ kind: "saving" });
    const endOwnWrite = onOwnWriteStart?.();
    try {
      await resolve.mutateAsync({ versionId: editBase.current.id, expectedRevision: editBase.current.revision, choice: "manual", outcomes: textsOf(items) });
      onOwnWrite?.();
      setEditing(false);
      setState({ kind: "saved" });
      setAnnouncement("Conflict resolved with your outcomes.");
    } catch (err) {
      setState(err instanceof ApiError && err.code === "CANONICAL_REVISION_CONFLICT" ? { kind: "revision_conflict" } : { kind: "failed", message: "We couldn't save your resolution. Your edits are still here." });
    } finally {
      endOwnWrite?.();
    }
  }

  return (
    <section aria-labelledby="brief-outcomes-title" className="flex min-w-0 flex-col gap-5" data-testid="learning-outcomes-section">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-[0.14em] text-foreground-secondary">What learners will achieve</p>
          <h2 id="brief-outcomes-title" className="text-2xl font-semibold tracking-tight">
            Learning <span className="text-foreground-secondary">outcomes</span>
          </h2>
        </div>
        {!editing && canEdit && !unresolved && (
          <Button variant="outline" size="sm" onClick={startEditing}>
            {savedOutcomes.length === 0 ? "Add outcomes" : "Edit outcomes"}
          </Button>
        )}
      </header>

      <p className="max-w-prose text-sm text-foreground-secondary">
        These are the outcomes this brief carries into research, strategy and the outline. They can differ from what you wrote in Setup; editing them here never changes
        Setup.
        {confirmed && canEdit && " Saving creates a draft - this confirmed brief stays in effect until you confirm the draft."}
      </p>

      {readOnly.reason !== null && (
        <p className="text-sm text-foreground-secondary" data-testid="outcomes-readonly-reason">
          {readOnly.reason}
        </p>
      )}

      {unresolved && conflict && (
        <div role="group" aria-labelledby="outcomes-conflict-title" className="flex flex-col gap-4 rounded-lg border border-warning/50 bg-warning/10 p-4">
          <div>
            <h3 id="outcomes-conflict-title" className="text-base font-semibold">
              Your Setup and your earlier Brief outcomes differ
            </h3>
            <p className="text-sm text-foreground-secondary">
              {conflict.reason === "BOTH_CHANGED"
                ? "Both were changed since the last analysis. Choose which to keep - nothing is chosen for you, and this brief can't be confirmed until you do."
                : "We couldn't tell which version of your outcomes is newer, so we need you to choose. This brief can't be confirmed until you do."}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <OutcomeColumn title="Updated Setup" outcomes={conflict.setupOutcomes} />
            <OutcomeColumn title="Earlier Brief" outcomes={conflict.briefOutcomes} />
          </div>
          {readOnly.reason === null && !busy && !editing && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={resolve.isPending} onClick={() => void handleResolve("use_setup")}>
                Use updated Setup outcomes
              </Button>
              <Button size="sm" variant="outline" disabled={resolve.isPending} onClick={() => void handleResolve("preserve_brief")}>
                Keep earlier Brief outcomes
              </Button>
              <Button size="sm" variant="outline" disabled={resolve.isPending} onClick={() => void handleResolve("manual")}>
                Write my own
              </Button>
            </div>
          )}
        </div>
      )}

      {conflict && resolution && (
        <p className="text-sm text-foreground-secondary">
          Conflict resolved: {resolution.choice === "use_setup" ? "updated Setup outcomes" : resolution.choice === "preserve_brief" ? "earlier Brief outcomes" : "your own outcomes"}.
        </p>
      )}

      {editing ? (
        <div className="flex flex-col gap-4">
          {/* One message per situation: the page shows its own notice while the change is unreviewed (externalChange), and a refused save explains itself below
              (revision_conflict). This banner covers the remaining case - the change was reviewed, your edits are still here - and names the one explicit way forward. */}
          {serverMoved && !externalChange && state.kind !== "revision_conflict" && (
            <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
              <p className="min-w-0 flex-1">This draft changed elsewhere while you were editing. Your edits are kept here and can't be saved on top of the newer version.</p>
              <Button type="button" size="sm" variant="outline" onClick={reloadLatest}>
                Discard my edits and load the latest
              </Button>
            </div>
          )}
          <ol className="flex flex-col gap-3" aria-label="Learning outcomes being edited">
            {items.map((item, index) => {
              const issue = showIssues ? issues.find((i) => "index" in i && i.index === index) : undefined;
              const errId = `outcome-err-${item.key}`;
              return (
                <li key={item.key} className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 rounded-lg border border-border bg-surface p-3 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
                  <span aria-hidden className="mt-1 inline-flex h-8 min-w-8 items-center justify-center rounded-full bg-muted px-2 font-mono text-sm font-medium tabular-nums text-foreground-secondary">
                    {ordinal(index)}
                  </span>
                  <div className="min-w-0">
                    <label htmlFor={`outcome-${item.key}`} className="sr-only">
                      Learning outcome {index + 1}
                    </label>
                    <Textarea
                      id={`outcome-${item.key}`}
                      ref={(el) => {
                        if (el) fieldRefs.current.set(item.key, el);
                        else fieldRefs.current.delete(item.key);
                      }}
                      rows={3}
                      value={item.text}
                      aria-invalid={issue ? true : undefined}
                      aria-describedby={issue ? errId : undefined}
                      className="scroll-mb-28 min-h-20 resize-y text-base leading-relaxed"
                      onChange={(e) => update(item.key, e.target.value)}
                    />
                    <div className="mt-1 flex flex-wrap items-start justify-between gap-x-3">
                      {issue ? (
                        <p id={errId} className="text-sm text-danger">
                          {describeIssue(issue)}
                        </p>
                      ) : (
                        <span />
                      )}
                      {item.text.length > LEARNING_OUTCOME_MAX_LENGTH * 0.8 && (
                        <span className={`text-xs tabular-nums ${item.text.length > LEARNING_OUTCOME_MAX_LENGTH ? "font-medium text-danger" : "text-foreground-secondary"}`}>
                          {item.text.length} / {LEARNING_OUTCOME_MAX_LENGTH}
                        </span>
                      )}
                    </div>
                  </div>
                  <div role="group" aria-label={`Actions for outcome ${index + 1}`} className="col-span-2 flex items-center justify-end gap-1 sm:col-span-1 sm:flex-col sm:items-stretch sm:justify-start">
                    <Button type="button" variant="ghost" size="icon-xs" className="h-11 w-11 sm:h-8 sm:w-8" aria-label={`Move outcome ${index + 1} up`} disabled={index === 0} onClick={() => move(item.key, -1)}>
                      <IconChevronUp className="h-4 w-4" />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-xs" className="h-11 w-11 sm:h-8 sm:w-8" aria-label={`Move outcome ${index + 1} down`} disabled={index === items.length - 1} onClick={() => move(item.key, 1)}>
                      <IconChevronDown className="h-4 w-4" />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-xs" className="h-11 w-11 text-danger sm:h-8 sm:w-8" aria-label={`Remove outcome ${index + 1}`} onClick={() => remove(item.key)}>
                      <IconTrash className="h-4 w-4" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
          {showIssues && issues.some((i) => i.kind === "none" || i.kind === "too_many") && (
            <p role="alert" className="text-sm text-danger">
              {describeIssue(issues.find((i) => i.kind === "none" || i.kind === "too_many")!)}
            </p>
          )}
          <div>
            <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-9" onClick={add}>
              <IconPlus className="h-4 w-4" /> Add outcome
            </Button>
            <span className="ml-3 text-sm text-foreground-secondary">
              {items.length} of {LEARNING_OUTCOMES_MAX_COUNT}
            </span>
          </div>
          <div ref={saveBarRef} data-testid="outcomes-save-bar" className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center gap-3 border-t border-border bg-background/95 px-1 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur">
            <Button onClick={() => void (unresolved ? saveManualResolution() : handleSave())} disabled={state.kind === "saving" || serverMoved || externalChange}>
              {state.kind === "saving" ? "Saving…" : unresolved ? "Save my outcomes" : confirmed ? "Save as draft" : "Save draft"}
            </Button>
            <Button variant="outline" onClick={cancelEditing} disabled={state.kind === "saving"}>
              Cancel
            </Button>
            <span role="status" aria-label="Editing status" className={`inline-flex items-center gap-2 text-sm ${dirty ? "font-medium text-foreground" : "text-foreground-secondary"}`}>
              {dirty && !serverMoved && !externalChange && <span aria-hidden className="h-2 w-2 rounded-full bg-warning" />}
              {serverMoved || externalChange ? "Saving is paused until you review the latest changes" : dirty ? "Unsaved changes" : "No changes"}
            </span>
          </div>
        </div>
      ) : (
        <OutcomesList outcomes={savedOutcomes} />
      )}

      <StateNotice state={state} onReload={reloadLatest} />

      <LearningOutcomesAiPanel
        courseId={courseId}
        brief={brief}
        aiAvailable={aiAvailable}
        dirty={dirty}
        controlsHidden={editing || !canEdit || unresolved}
        onAccepted={(proposed) => {
          editBase.current = { id: brief.id, revision: brief.revision };
          setItems(toItems(proposed));
          setEditing(true);
        }}
      />

      <p role="status" aria-label="Outcome list announcements" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </section>
  );
}

/** The editorial, read-only list of outcomes - ONE presentation for the live brief, the confirmed brief and every historical or discarded version. */
function OutcomesList({ outcomes }: { outcomes: readonly string[] }) {
  return (
    <ol className="flex flex-col gap-4" aria-label="Learning outcomes">
      {outcomes.length === 0 && <li className="text-sm text-foreground-secondary">No learning outcomes yet.</li>}
      {outcomes.map((text, index) => (
        <li key={index} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4">
          <span aria-hidden className="font-mono text-sm tabular-nums text-foreground-secondary">
            {ordinal(index)}
          </span>
          <p className="max-w-prose whitespace-pre-wrap break-words text-lg leading-snug [overflow-wrap:anywhere]">
            <OutcomeText text={text} />
          </p>
        </li>
      ))}
    </ol>
  );
}

/** A historical, discarded or otherwise read-only version's outcomes, with the same heading and list as the live section but no controls at all. */
export function ReadOnlyLearningOutcomes({ outcomes }: { outcomes: readonly string[] }) {
  return (
    <section aria-labelledby="brief-outcomes-readonly-title" className="flex min-w-0 flex-col gap-5" data-testid="learning-outcomes-readonly">
      <header className="min-w-0">
        <p className="text-xs font-medium uppercase tracking-[0.14em] text-foreground-secondary">What learners will achieve</p>
        <h2 id="brief-outcomes-readonly-title" className="text-2xl font-semibold tracking-tight">
          Learning <span className="text-foreground-secondary">outcomes</span>
        </h2>
      </header>
      <OutcomesList outcomes={outcomes} />
    </section>
  );
}

function OutcomeColumn({ title, outcomes }: { title: string; outcomes: readonly string[] }) {
  return (
    <div className="min-w-0 rounded-md border border-border bg-surface p-3">
      <h4 className="mb-2 text-xs font-medium uppercase tracking-[0.12em] text-foreground-secondary">{title}</h4>
      {outcomes.length === 0 ? (
        <p className="text-sm text-foreground-secondary">No outcomes.</p>
      ) : (
        <ol className="flex flex-col gap-2 text-sm">
          {outcomes.map((o, i) => (
            <li key={i} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
              <span aria-hidden className="font-mono tabular-nums text-foreground-secondary">
                {ordinal(i)}
              </span>
              <span className="break-words [overflow-wrap:anywhere]">{o}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** The stored text, with its leading action phrase emphasised (render-only; `lead + rest` is exactly the stored text). */
function OutcomeText({ text }: { text: string }) {
  const { lead, rest } = splitActionPhrase(text);
  return lead === "" ? <>{text}</> : (
    <>
      <strong className="font-semibold text-foreground">{lead}</strong>
      <span className="text-foreground-secondary">{rest}</span>
    </>
  );
}

function StateNotice({ state, onReload }: { state: SaveState; onReload: () => void }) {
  if (state.kind === "saved") return <p role="status" className="text-sm text-success">Saved to the draft. Confirm the brief when you're ready.</p>;
  if (state.kind === "failed") return <p role="alert" className="text-sm text-danger">{state.message}</p>;
  if (state.kind === "blocked") return <p role="alert" className="text-sm text-danger">{state.message}</p>;
  if (state.kind === "revision_conflict")
    return (
      <p role="alert" className="text-sm text-danger">
        This draft was changed somewhere else, so your save was refused and nothing was overwritten. Reload the latest version (this discards your unsaved edits), then re-apply them.{" "}
        <button type="button" className="underline" onClick={onReload}>
          Reload
        </button>
      </p>
    );
  return null;
}
