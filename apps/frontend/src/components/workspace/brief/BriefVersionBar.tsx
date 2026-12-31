import { useEffect, useMemo, useRef, useState } from "react";
import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api-client";
import { BriefVersionSwitcher, ROLE_LABEL, type VersionSummary } from "./BriefVersionSwitcher";
import { versionStatusLabel } from "./briefModel";
import { RemoveFromHistoryDialog } from "./RemoveFromHistoryDialog";
import { validateOlderPage } from "./historyPaging";
import type { RemovalOutcome } from "./removalOutcome";
import { getTopOpenDialog } from "@/components/ui/dialog-stack";

type Summary = VersionSummary;

export function describeVersion(v: Summary): string {
  const waived = v.status === "waived" ? " (waived)" : "";
  // The USER-FACING number (the server's `displayNumber`); the persisted `version` is never shown.
  return `Version ${v.displayNumber} - ${ROLE_LABEL[v.role]}${waived}`;
}

/** Outcome of a removal request: removed / refused (definitive) / unresolved. See `removalOutcome.ts`. */
export type RemoveFromHistoryResult = RemovalOutcome;

export interface BriefVersionBarProps {
  courseId: string;
  history: CanonicalBriefVersionsResponse;
  /** The version currently shown. */
  displayedId: string;
  onSelect: (versionId: string) => void;
  /** Discard is offered only for the displayed ACTIVE draft, when a confirmed version exists to return to, and never while another operation runs or the course is archived. */
  canDiscard: boolean;
  discardPending: boolean;
  discardError: string | null;
  onDiscard: () => void;
  /** R5.FIX5.B. False for archived courses and while another Brief operation runs: no removal control is rendered at all. */
  canRemove?: boolean;
  /** R5.FIX5.B. Performs (and, when the response is ambiguous, reconciles) the removal of the version with this IMMUTABLE id. */
  onRemove?: (versionId: string) => Promise<RemoveFromHistoryResult>;
  /** R5.FIX5.D. "Check again" for an unresolved removal: an authoritative read of the version by id, never a second removal request. */
  onCheckRemoval?: (versionId: string) => Promise<RemoveFromHistoryResult>;
  /** R5.FIX5.D. Versions whose removal this tab has already confirmed while the refreshed history is not available yet: no removal control is offered for them. */
  removedIds?: readonly string[];
  /** R5.FIX5.D. True only while a HISTORICAL version is being viewed: only then may older pages be searched for the displayed version (the current brief is never searched for). */
  recoverDisplayed?: boolean;
  /** R5.FIX5.D. An older page did not belong to the same history snapshot as the first page: the panel refreshes the authoritative history. */
  onHistoryInconsistent?: () => void;
  /** R5.FIX5.B. The displayed version could not be found in the complete visible history (it was removed from history elsewhere): the panel moves to a visible version. */
  onDisplayedMissing?: () => void;
}

/**
 * UX-3C.5C/5D. Version selector + the confirmed / draft distinction. The confirmed version stays authoritative while a draft exists; this bar says so in words, never by color
 * alone, and keeps both one click apart.
 */
export function BriefVersionBar({ courseId, history, displayedId, onSelect, canDiscard, discardPending, discardError, onDiscard, canRemove = false, onRemove, onCheckRemoval, removedIds = [], recoverDisplayed = false, onHistoryInconsistent, onDisplayedMissing }: BriefVersionBarProps) {
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // FIX1 (section 11): the first page always carries the confirmed version and the active draft; OLDER history (which may hold paid, previously confirmed content) is paged in on
  // request by a version cursor. Nothing is deleted.
  //
  // R5.FIX5.B. Display numbers are computed by the server over the COMPLETE visible history, so a page loaded earlier is only valid for the history it was loaded against. Every older
  // page is therefore tagged with a `basis` (a signature of the first page: ids, display numbers, roles, cursor). When the history changes (a version was removed in this or another
  // tab) the tag no longer matches and those pages are ignored - never merged with the newer first page - and a response that arrives for an OLD basis is discarded.
  const basis = useMemo(() => `${history.historyToken}|${history.nextDraftDisplayNumber}|${history.nextBefore ?? "-"}|${history.versions.map((v) => `${v.id}:${v.displayNumber}:${v.role}`).join(",")}`, [history]);
  const basisRef = useRef(basis);
  basisRef.current = basis;
  const [olderState, setOlderState] = useState<{ basis: string; items: Summary[]; cursor: number | null | undefined }>({ basis, items: [], cursor: undefined });
  const olderValid = olderState.basis === basis;
  const older = olderValid ? olderState.items : [];
  const cursor = olderValid ? olderState.cursor : undefined; // undefined = still the first page's cursor
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingRef = useRef(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  // Consecutive pages rejected as inconsistent: one refresh is automatic, a second consecutive one stops (no unbounded refresh loop) and asks the user to retry.
  const inconsistentRuns = useRef(0);
  const nextBefore = cursor === undefined ? history.nextBefore : cursor;
  // Deduplicated by id (a supplemental pinned row appears on the first page AND, later, at its natural position) and ALWAYS in descending persisted-version order, so the merged list is
  // deterministic however the pages arrived.
  const shown = [...history.versions, ...older.filter((o) => !history.versions.some((v) => v.id === o.id))].sort((a, b) => b.version - a.version);
  /**
   * `explicit` = the user pressed "Load older versions". The inconsistency budget (one automatic refresh per episode) is spent by a rejected page and restored by (a) a verified
   * successful merge or (b) an explicit user retry AFTER the budget ran out (the error is showing): that is a new episode. Automatic recovery never restores it, so there is no loop.
   */
  async function loadOlder(explicit = false) {
    if (typeof nextBefore !== "number" || loadingRef.current) return;
    if (explicit && olderError !== null) inconsistentRuns.current = 0;
    const requestBasis = basis;
    const requestCursor = nextBefore;
    const known = shown;
    loadingRef.current = true;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const res = await apiFetch<{ history: CanonicalBriefVersionsResponse }>(`/api/courses/${courseId}/canonical-brief/versions?before=${nextBefore}`);
      // The history changed while this page was loading: its numbers belong to the old history. Discard it; the tag mismatch makes the next click start from the new first page.
      if (basisRef.current !== requestBasis) return;
      const verdict = validateOlderPage({ first: history, known, cursor: requestCursor, page: res.history });
      if (!verdict.ok) {
        // The page belongs to a different history snapshot (or is malformed): it is NEVER merged. Refresh the authoritative history once; a repeat stops with a message.
        inconsistentRuns.current += 1;
        if (inconsistentRuns.current > 1) setOlderError("The version history changed while loading. Try again in a moment.");
        else onHistoryInconsistent?.();
        return;
      }
      inconsistentRuns.current = 0;
      setOlderState((prev) => {
        const items = prev.basis === requestBasis ? prev.items : [];
        return { basis: requestBasis, items: [...items, ...res.history.versions.filter((v) => !items.some((p) => p.id === v.id))], cursor: res.history.nextBefore };
      });
    } catch {
      if (basisRef.current === requestBasis) setOlderError("We couldn't load older versions. Try again.");
    } finally {
      loadingRef.current = false;
      setLoadingOlder(false);
    }
  }
  const displayed = shown.find((v) => v.id === displayedId) ?? null;
  const confirmed = history.versions.find((v) => v.id === history.currentConfirmedId) ?? null;
  const draft = history.versions.find((v) => v.id === history.activeDraftId) ?? null;
  // The viewed version may sit on an older page that a refreshed history no longer includes. Load older pages (bounded) until it is found; if the whole visible history has been
  // read and it is not there, it was removed from history and the panel is told once.
  // R5.FIX5.D: ONLY while a historical version is being viewed. The current brief is never searched for in older pages, and an exhausted search (the 40-page bound) is reported as "not
  // located", never as "removed".
  const missingReported = useRef<string | null>(null);
  const autoPages = useRef({ basis: "", n: 0 });
  const [searchExhausted, setSearchExhausted] = useState(false);
  useEffect(() => {
    if (!recoverDisplayed || displayed !== null) {
      if (searchExhausted) setSearchExhausted(false);
      return;
    }
    if (typeof nextBefore === "number") {
      if (loadingOlder || olderError) return;
      if (autoPages.current.basis !== basis) autoPages.current = { basis, n: 0 };
      if (autoPages.current.n >= 40) {
        if (!searchExhausted) setSearchExhausted(true);
        return;
      }
      autoPages.current.n += 1;
      void loadOlder();
      return;
    }
    if (missingReported.current !== `${basis}|${displayedId}`) {
      missingReported.current = `${basis}|${displayedId}`;
      onDisplayedMissing?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recoverDisplayed, displayed, nextBefore, loadingOlder, olderError, basis, displayedId]);

  // R5.FIX5.B removal. The target is the immutable id; the number in the title is read live from the history so it can never name a stale position.
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const removingRef = useRef(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [unresolved, setUnresolved] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const removalSucceeded = useRef(false);
  const targetNumber = removeTarget !== null ? (shown.find((v) => v.id === removeTarget)?.displayNumber ?? null) : null;
  const lastTargetNumber = useRef<number | null>(null);
  if (targetNumber !== null) lastTargetNumber.current = targetNumber;
  function applyOutcome(result: RemoveFromHistoryResult) {
    if (result.kind === "removed") {
      removalSucceeded.current = true; // read by onExitComplete: the control that opened the dialog now belongs to a removed version
      setRemoveTarget(null);
      setRemoveError(null);
      setUnresolved(null);
    } else if (result.kind === "refused") {
      setRemoveError(result.message);
      setUnresolved(null);
    } else {
      setRemoveError(null);
      setUnresolved(result.message);
    }
  }
  /** One request at a time: the retry and the status check share the guard with the first request (a second click in the same tick is refused before React re-renders). */
  async function runGuarded(action: (id: string) => Promise<RemoveFromHistoryResult>, asCheck: boolean) {
    if (removeTarget === null || removingRef.current) return;
    removingRef.current = true;
    if (asCheck) setChecking(true);
    else setRemoving(true);
    try {
      applyOutcome(await action(removeTarget));
    } finally {
      removingRef.current = false;
      setRemoving(false);
      setChecking(false);
    }
  }
  const confirmRemove = () => (onRemove ? runGuarded(onRemove, false) : undefined);
  const checkAgain = () => (onCheckRemoval ? runGuarded(onCheckRemoval, true) : undefined);
  const showBar = shown.length > 1 || (displayed && displayed.role !== "current_confirmed");
  if (!showBar && !draft) return null;

  // R5.FIX3: the switcher button already says what the displayed version IS (its role: Confirmed, Discarded draft, Superseded...). A status badge that repeats those exact words
  // beside it is noise (and doubles what a screen reader announces), so it is shown only when it adds information, e.g. a draft that is "In review".
  const rawBadge = displayed ? versionStatusLabel(displayed.status, { discardedAt: displayed.discardedAt, role: displayed.role }) : null;
  const badge = rawBadge && displayed && rawBadge.label === ROLE_LABEL[displayed.role] ? null : rawBadge;
  const readOnly = displayed !== null && displayed.role !== "active_draft" && displayed.role !== "current_confirmed";
  // ONE contextual message for the displayed version (never two adjacent notices): what it is, what it can still do, and the way to the version that matters.
  let context: React.ReactNode = null;
  if (draft && confirmed && displayed?.id === draft.id) {
    context = (
      <>
        <p className="max-w-prose text-base">
          You're reviewing a <strong>draft</strong>. Version {confirmed.displayNumber} stays the confirmed brief - research, strategy and the outline keep using it - until you confirm this
          draft.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => onSelect(confirmed.id)}>
            View confirmed version {confirmed.displayNumber}
          </Button>
          {canDiscard && !confirmingDiscard && (
            <Button size="sm" variant="ghost" onClick={() => setConfirmingDiscard(true)}>
              Discard draft
            </Button>
          )}
        </div>
        {canDiscard && confirmingDiscard && (
          <div role="group" aria-label="Confirm discarding this draft" className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
            <span>Discard this draft? It stays in the version history and the confirmed brief is not changed.</span>
            <Button size="sm" variant="destructive" disabled={discardPending} onClick={onDiscard}>
              {discardPending ? "Discarding…" : "Discard draft"}
            </Button>
            <Button size="sm" variant="ghost" disabled={discardPending} onClick={() => setConfirmingDiscard(false)}>
              Keep draft
            </Button>
          </div>
        )}
        {discardError && (
          <p role="alert" className="text-sm text-danger">
            {discardError}
          </p>
        )}
      </>
    );
  } else if (displayed && readOnly) {
    context = (
      <>
        <p className="max-w-prose text-base text-foreground-secondary">
          {displayed.role === "discarded_draft"
            ? "This draft was discarded. It stays in the history for reference; it can't be edited, reviewed or confirmed."
            : displayed.role === "superseded"
              ? "A newer version replaced this one. It is read-only."
              : "This is an earlier version. It is read-only."}
        </p>
        <div className="flex flex-wrap gap-2">
          {confirmed && (
            <Button size="sm" variant="outline" onClick={() => onSelect(confirmed.id)}>
              Back to the confirmed brief
            </Button>
          )}
          {draft && (
            <Button size="sm" variant="ghost" onClick={() => onSelect(draft.id)}>
              Open the draft
            </Button>
          )}
          {canRemove && onRemove && displayed.canRemoveFromHistory && !removedIds.includes(displayed.id) && (
            <Button
              size="sm"
              variant="ghost"
              className="text-foreground-secondary"
              onClick={() => {
                setRemoveError(null);
                setUnresolved(null);
                setRemoveTarget(displayed.id);
              }}
            >
              Remove from history
            </Button>
          )}
        </div>
      </>
    );
  } else if (draft && displayed && displayed.id !== draft.id) {
    context = (
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-base">This is the confirmed brief. A draft is waiting for review.</p>
        <Button size="sm" variant="outline" onClick={() => onSelect(draft.id)}>
          Open the draft
        </Button>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="flex flex-col gap-4 border-b border-border pb-6" data-testid="brief-version-bar">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <BriefVersionSwitcher versions={shown} displayedId={displayedId} onSelect={onSelect} />
        {badge && (
          <Badge variant={badge.tone} className="text-sm">
            {badge.label}
          </Badge>
        )}
        {readOnly && <span className="text-sm font-medium text-foreground-secondary">Read-only</span>}
        {typeof nextBefore === "number" && (
          <Button size="sm" variant="ghost" className="sm:ml-auto" disabled={loadingOlder} onClick={() => void loadOlder(true)}>
            {loadingOlder ? "Loading…" : "Load older versions"}
          </Button>
        )}
        {searchExhausted && (
          <span role="status" className="text-sm text-foreground-secondary">
            We couldn't find this version in the loaded history. Load older versions, or go back to the confirmed brief.
          </span>
        )}
        {olderError && (
          <span role="alert" className="text-sm text-danger">
            {olderError}
          </span>
        )}
      </div>
      {context && <div className="flex flex-col gap-3">{context}</div>}
      <RemoveFromHistoryDialog
        open={removeTarget !== null}
        displayNumber={targetNumber ?? lastTargetNumber.current}
        pending={removing}
        error={removeError}
        unresolved={unresolved}
        checking={checking}
        onCancel={() => {
          // Closing never cancels a request that was already sent; an unresolved removal is picked up by the next history refresh.
          if (!removingRef.current) setRemoveTarget(null);
        }}
        onConfirm={() => void confirmRemove()}
        onCheckAgain={() => void checkAgain()}
        onExitComplete={() => {
          // Runs AFTER the dialog's own cleanup (which has already tried to return focus to the opener), so nothing overwrites what is decided here. Cancel, Escape and an unresolved
          // Close keep the opener's focus. After a successful removal the opener (the removed version's control) is stale, so focus goes to the version selector, the stable anchor of
          // this bar. If focus was lost (<body>, a page landmark used as the dialog's fallback, or a detached element) it also goes to the selector. Focus the user has put on
          // some other control is never taken.
          const succeeded = removalSucceeded.current;
          removalSucceeded.current = false;
          const trigger = rootRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
          if (!trigger) return;
          if (getTopOpenDialog()) return; // another dialog is open and owns focus
          const active = document.activeElement;
          // The Dialog reports "exit complete" when the animation ends, which can be BEFORE React has removed the exiting panel from the DOM: focus may then still sit on the closing dialog's own
          // (portalled) panel, which is about to be removed and would leave focus on <body>. That counts as lost focus too.
          const inClosingDialog = active instanceof HTMLElement && active.closest('[role="dialog"], [role="alertdialog"]') !== null;
          const lost = active === null || active === document.body || !active.isConnected || active.matches("main, [role='main'], #root") || inClosingDialog;
          const staleOpener = succeeded && active !== trigger && rootRef.current?.contains(active) === true;
          if (lost || staleOpener) trigger.focus();
        }}
      />
    </div>
  );
}
