import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { IconRefresh, IconSparkles } from "@/components/icons";
import { useStartGeneration } from "@/hooks/useGeneration";
import { useCanonicalBriefFreshness } from "@/hooks/useCanonicalBriefFreshness";
import { canRerunConfirmedBrief, describeBriefFreshness } from "@/lib/canonicalBriefFreshness";
import { BriefFreshnessNotice } from "./BriefFreshnessNotice";
import { GenerationJobStatus } from "@/components/workspace/GenerationJobStatus";
import {
  useCurrentCanonicalBrief,
  canonicalBriefKey,
  useDecideRecommendation,
  useAnswerClarificationQuestion,
  useConfirmCanonicalBrief,
} from "@/hooks/useCanonicalBrief";
import { readCanonicalOutcomes, type AiRecommendation } from "@ai-course-builder/shared";
import { BriefVision } from "./brief/BriefVision";
import { BriefBlueprint } from "./brief/BriefBlueprint";
import { BriefReview, type PendingMutation } from "./brief/BriefReview";
import { BriefAdditionalDetails } from "./brief/BriefAdditionalDetails";
import { BriefConfirmation } from "./brief/BriefConfirmation";
import { BriefAnalysisConfirm } from "./brief/BriefAnalysisConfirm";
import { LearningOutcomesSection, ReadOnlyLearningOutcomes } from "./brief/LearningOutcomesSection";
import { BriefVersionBar, type RemoveFromHistoryResult } from "./brief/BriefVersionBar";
import { REMOVAL_WAIT_MS, UNRESOLVED_MESSAGE, classifyReconciliationRead, classifyRemovalFailure, runWithWaitLimit, unresolvedAfterRefusal } from "./brief/removalOutcome";
import { BriefSectionIndex, buildSectionLinks } from "./brief/BriefSectionIndex";
import { ackAfterOwnWrite, ackForVersion, hasExternalChange, type RevisionAck } from "./brief/briefRevisionGuard";
import { briefVersionsKey, useBriefVersionDetail, useBriefVersions, useDiscardCanonicalDraft, useHideBriefVersionFromHistory } from "@/hooks/useCanonicalBrief";
import { ApiError, apiFetch } from "@/lib/api-client";
import { buildBriefModel, computeReviewCounts } from "./brief/briefModel";
import { displayNumberOf as displayNumberIn } from "./brief/briefDisplayNumber";

const DECISION_FAILURE = "We couldn't save this decision. Nothing was changed - please try again.";
/** The Brief operations that must never overlap (see the lock in the panel). */
type Operation = "save" | "confirm" | "rerun";

const ANSWER_FAILURE = "We couldn't save your answer. Your text is still here - please try again.";

function withoutKey(record: Record<string, string>, key: string): Record<string, string> {
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * Orchestration boundary for the Course brief page. Data hooks, cache keys and
 * mutation behaviour are unchanged; presentation lives in ./brief/*.
 */
/** key -> summary of the recommendations stored with a version: the truthful, human label for its adopted recommendations. */
function summariesOf(analysis: AiRecommendation[] | null | undefined): Record<string, string> {
  return Object.fromEntries((analysis ?? []).map((r) => [r.key, r.summary]));
}

export function CanonicalBriefPanel({ courseId, archived = false }: { courseId: string; archived?: boolean }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, isFetching, refetch, dataUpdatedAt } = useCurrentCanonicalBrief(courseId);
  const brief = data?.canonicalBrief ?? null;

  // On success, invalidate the current-brief query so the newly generated
  // (or re-generated) version/recommendations/questions actually show up -
  // see useGeneration.ts's onSucceeded doc comment. isFetching (not just
  // "!brief") also covers a re-run: the previous version stays cached and
  // visible while this refetch is in flight.
  const generation = useStartGeneration(courseId, "brief_analysis", {
    onSucceeded: () => queryClient.invalidateQueries({ queryKey: canonicalBriefKey(courseId) }),
  });
  const isFinalizing = generation.job?.status === "succeeded" && (!brief || isFetching);
  // UX-3C.5A.6: the advisory freshness of this Brief. The panel is only mounted for a completed intake, so it is always enabled here. A success already
  // refreshes it through the invalidation above (same key prefix); the transitions that invalidation does not cover - an analysis STARTING and a
  // failed or cancelled analysis ENDING - refresh it here with a plain refetch. Nothing is started, and nothing gates on the answer.
  const freshnessQuery = useCanonicalBriefFreshness(courseId, true);
  const refetchFreshness = freshnessQuery.refetch;
  const jobId = generation.job?.id;
  const jobStatus = generation.job?.status;
  useEffect(() => {
    if (jobId === undefined || jobStatus === undefined || jobStatus === "succeeded") return;
    void refetchFreshness();
  }, [jobId, jobStatus, refetchFreshness]);
  const decideRecommendation = useDecideRecommendation(courseId, brief?.id ?? "");
  const answerQuestion = useAnswerClarificationQuestion(courseId, brief?.id ?? "");
  const confirmBrief = useConfirmCanonicalBrief(courseId, brief?.id ?? "");
  // UX-3C.5C/5D: the history says which version is CONFIRMED and which is the ACTIVE DRAFT. It is advisory for this panel: if it can't be read, the panel behaves exactly
  // as before (latest version only, no selector, no outcomes editor).
  const versionsQuery = useBriefVersions(courseId);
  const history = versionsQuery.data?.history ?? null;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // F8: unsaved Learning Outcomes edits are protected when the user switches versions - the switch waits for an explicit "Discard and switch" (the same protection the
  // navigation guard gives for leaving the page); a clean editor switches immediately.
  const outcomesDirtyRef = useRef(false);
  const [pendingSwitch, setPendingSwitch] = useState<{ id: string | null } | null>(null);
  // Mirrored in state (the ref guards switching; the state lets Confirm explain itself). The section reports false when it unmounts.
  const [outcomesDirty, setOutcomesDirty] = useState(false);
  const handleOutcomesDirty = useCallback((dirty: boolean) => {
    outcomesDirtyRef.current = dirty;
    setOutcomesDirty(dirty);
  }, []);
  const viewingOther = selectedId !== null && selectedId !== brief?.id;
  const detailQuery = useBriefVersionDetail(courseId, viewingOther ? selectedId : null);
  // R5.FIX5.B. The USER-FACING number of a version, read from the server's history by IMMUTABLE id. A version the history does not list (history unreadable, or removed from history)
  // has no number: the persisted `version` is never substituted, so no screen can show a position that differs from another.
  const displayNumberOf = (id: string): number | null => displayNumberIn(history, id);
  const hideVersion = useHideBriefVersionFromHistory(courseId);
  const removeInFlight = useRef(false);
  // R5.FIX5.F. Versions whose removal request was UNRESOLVED and has not been confirmed since: a later refusal of a retry does not settle the earlier request. `waitCleanups` stops every pending
  // client wait (timers and aborted reads) when the panel unmounts; stopping a wait never cancels anything on the server.
  const unresolvedIds = useRef(new Set<string>());
  const waitCleanups = useRef(new Set<() => void>());
  // Set on unmount: stopping the waits aborts their requests, which settles them as "failed"; a continuation that then ran would start NEW reads and timers on a panel that is gone.
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false; // (re-)mounted, e.g. React StrictMode's mount / unmount / mount
    const cleanups = waitCleanups.current;
    return () => {
      unmounted.current = true;
      for (const stop of [...cleanups]) stop();
      cleanups.clear();
    };
  }, []);
  // After a removal the control that opened the dialog is gone (and the bar may have been re-created for the visible version): put focus back on the version selector.
  const focusSelectorAfterRemoval = useRef(false);
  useEffect(() => {
    if (!focusSelectorAfterRemoval.current) return;
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="brief-version-bar"] button[aria-haspopup="listbox"]');
    if (trigger) {
      focusSelectorAfterRemoval.current = false;
      trigger.focus();
    }
  });
  const [historyNotice, setHistoryNotice] = useState<string | null>(null);
  // Removals this tab has CONFIRMED but whose history refresh failed: their removal control is withheld (the stale list still contains them) until a refresh succeeds.
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [historyRefreshFailed, setHistoryRefreshFailed] = useState(false);
  // Leave a version that is no longer in the visible history for an authoritative visible one. Nothing is confirmed, discarded, generated or saved by this move, and the editor of the
  // current brief is never remounted: it keeps its own state (dirty edits, acknowledged revision) because only the READ-ONLY historical view is replaced.
  const leaveRemovedVersion = useCallback(() => {
    setSelectedId(null);
    setHistoryNotice("That version was removed from history, so you're viewing the current brief instead.");
  }, []);
  useEffect(() => {
    const err = detailQuery.error;
    if (viewingOther && err instanceof ApiError && err.code === "CANONICAL_VERSION_REMOVED_FROM_HISTORY") leaveRemovedVersion();
  }, [detailQuery.error, viewingOther, leaveRemovedVersion]);
  // The history was refreshed (focus, navigation or a mutation). If a historical version is on screen, ask the server whether it still exists - the history alone can't say for a
  // version that sits on an older page. The check is one read of that version; it never touches the current brief or its revision.
  const historyUpdatedAt = versionsQuery.dataUpdatedAt;
  const lastHistoryUpdate = useRef(historyUpdatedAt);
  const refetchDetail = detailQuery.refetch;
  useEffect(() => {
    if (lastHistoryUpdate.current === historyUpdatedAt) return;
    lastHistoryUpdate.current = historyUpdatedAt;
    if (viewingOther && selectedId !== null) void refetchDetail();
  }, [historyUpdatedAt, viewingOther, selectedId, refetchDetail]);
  const discardDraft = useDiscardCanonicalDraft(courseId);
  const [discardError, setDiscardError] = useState<string | null>(null);
  // UX-3C.5C/5D (section 9): starting or re-running the analysis is a PAID action. It only ever REQUESTS an estimate; the job is created by the explicit confirmation.
  const [confirmKind, setConfirmKind] = useState<"initial" | "rerun" | null>(null);
  const startedJobId = generation.jobId;
  useEffect(() => {
    // The confirmed estimate became a job: the confirmation is finished (the job's own status takes over).
    if (startedJobId !== undefined) setConfirmKind(null);
  }, [startedJobId]);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  // ONE synchronous lock for every Brief operation that must not overlap: a decision or answer save, Confirm, and starting a Re-run. The ref
  // is taken before the first await, so a second click in the same tick (or the reverse-direction click of a different operation) is
  // refused before React has re-rendered; `activeOperation` only drives what is shown (disabled controls, labels). Saves are also
  // serialized with each other because each invalidates the same query and Confirm eligibility is derived from the refetched result.
  const operationRef = useRef<Operation | null>(null);
  const [activeOperation, setActiveOperation] = useState<Operation | null>(null);
  const [pending, setPending] = useState<PendingMutation | null>(null);
  const [itemErrors, setItemErrors] = useState<Record<string, string>>({});
  const retryRef = useRef(false);
  // A save or confirmation can succeed while the refetch that follows fails; this remembers that, so the notice never claims it failed.
  const [savedButUnverified, setSavedButUnverified] = useState<"change" | "confirmation" | null>(null);
  // Set the moment a Confirm POST succeeds and cleared only when the authoritative Brief shows that version as approved (or a different
  // version has replaced it). While set, every mutation stays unavailable, so stale editable cached data can never be acted on. The ref
  // is what the synchronous lock reads; the state only drives what is shown.
  const unverifiedConfirmRef = useRef<string | null>(null);
  const [unverifiedConfirmId, setUnverifiedConfirmId] = useState<string | null>(null);
  // Latest version id, so a response that arrives after a different version replaced this one can't touch the newer version's state.
  const currentBriefIdRef = useRef<string | undefined>(undefined);
  currentBriefIdRef.current = brief?.id;

  useEffect(() => {
    // Any successful fetch makes the cache authoritative again.
    setSavedButUnverified(null);
  }, [dataUpdatedAt]);

  useEffect(() => {
    if (unverifiedConfirmId === null) return;
    // Verified (this version is approved) or superseded (a different version is now authoritative): either way the hold ends.
    if (brief?.id !== unverifiedConfirmId || brief.status === "approved" || brief.status === "waived") {
      unverifiedConfirmRef.current = null;
      setUnverifiedConfirmId(null);
    }
  }, [brief?.id, brief?.status, unverifiedConfirmId]);

  // With a cached Brief, a failed background refresh must not replace the workspace: it is shown as a notice instead (initial load
  // failures, with nothing cached, keep the full-panel error below).
  const refreshFailed = isError && data !== undefined;
  // Unverified only while THIS version is still shown as not approved; once it reads approved (or another version took over) the hold is over.
  const confirmUnverified = unverifiedConfirmId !== null && brief?.id === unverifiedConfirmId && brief.status !== "approved" && brief.status !== "waived";
  // FIX2 (item 1): review actions are available only while the DISPLAYED revision is the one the user acknowledged (see briefRevisionGuard).
  const [ack, setAck] = useState<RevisionAck | null>(null);
  const [reviewEpoch, setReviewEpoch] = useState(0);
  const effectiveAck = ackForVersion(ack, brief ?? null);
  // R5.FIX2 F3: while THIS tab's own write is in flight (a panel operation, or the outcomes editor's save, which reports through beginOwnWrite) the revision legitimately
  // moves BEFORE the acknowledgement is recorded: the awaited refetch lands in the cache and renders first, the continuation that records the acknowledgement runs after.
  // Without this window that render showed a false "changed somewhere else" warning. After the write settles the comparison runs again, so a jump that was NOT only our
  // own single bump (another tab's change) is still reported, exactly as before.
  const [ownWrites, setOwnWrites] = useState(0);
  const beginOwnWrite = useCallback(() => {
    let ended = false;
    setOwnWrites((n) => n + 1);
    return () => {
      if (ended) return;
      ended = true;
      setOwnWrites((n) => Math.max(0, n - 1));
    };
  }, []);
  const externalChange = activeOperation === null && ownWrites === 0 && hasExternalChange(effectiveAck, brief ?? null);
  // R5.FIX2 F3: unsaved changes inside the AI review rows (a changed recommendation value, a typed unsaved answer), by item id. Rows report false when they unmount.
  const [dirtyReviewItems, setDirtyReviewItems] = useState<ReadonlySet<string>>(() => new Set());
  const handleItemDirty = useCallback((itemId: string, dirty: boolean) => {
    setDirtyReviewItems((previous) => {
      if (previous.has(itemId) === dirty) return previous;
      const next = new Set(previous);
      if (dirty) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);
  useEffect(() => {
    if (ack?.id !== effectiveAck?.id) setAck(effectiveAck);
  }, [ack, effectiveAck]);
  const noteOwnWrite = useCallback(() => {
    const fresh = queryClient.getQueryData<{ canonicalBrief: { id: string; revision: number } | null }>(canonicalBriefKey(courseId))?.canonicalBrief ?? null;
    setAck((prev) => ackAfterOwnWrite(prev, fresh));
  }, [queryClient, courseId]);
  const locked = activeOperation !== null || refreshFailed || confirmUnverified || externalChange;
  // A started job has an id before its first poll returns, and `isPolling` only becomes true once that poll has a queued/running job.
  // Treating the id-without-job interval as active closes the gap between releasing the start lock and the existing active-job check.
  const awaitingFirstPoll = generation.jobId !== undefined && generation.job === undefined;

  function acquire(operation: Operation): boolean {
    if (operationRef.current !== null || unverifiedConfirmRef.current !== null) return false;
    operationRef.current = operation;
    setActiveOperation(operation);
    return true;
  }

  function release() {
    operationRef.current = null;
    setActiveOperation(null);
  }

  const model = useMemo(() => buildBriefModel(brief?.contentJson), [brief?.contentJson]);
  const otherVersion = viewingOther ? (detailQuery.data?.canonicalBrief ?? null) : null;
  const otherModel = useMemo(() => buildBriefModel(otherVersion?.contentJson), [otherVersion?.contentJson]);
  const otherOutcomes = useMemo(() => (otherVersion ? readCanonicalOutcomes(otherVersion.contentJson) : null), [otherVersion]);

  if (isLoading) {
    return <Skeleton className="h-40 w-full" />;
  }
  if (isError && data === undefined) {
    return <p className="text-sm text-danger">Could not load the canonical brief.</p>;
  }

  const recommendations: AiRecommendation[] = brief?.aiAnalysisJson ?? [];
  const decisionByKey = new Map((brief?.recommendationDecisions ?? []).map((d) => [d.recommendationKey, d]));
  const questions = brief?.clarificationQuestions ?? [];
  const counts = computeReviewCounts(recommendations, decisionByKey, questions);

  // "PENDING recommendations are never treated as Ignore" - only an explicit decision with action !== "pending" counts as resolved.
  // A waived Brief is confirmed content like an approved one: it is never confirmed again from here.
  const canConfirm = brief != null && brief.status !== "approved" && brief.status !== "waived" && counts.remaining === 0;

  // R5.FIX F3: Confirm is offered only when it is safe AND not misleading. Server-side revision checks are unchanged; this only explains the client state.
  // The first matching reason wins; nothing here is sent to the backend.
  const confirmBlockedReason: string | null = archived
    ? "This course is archived, so its brief can't be confirmed."
    : brief?.status === "stale"
      ? "This version is out of date because your Setup changed after it was analysed. Re-run the analysis before confirming."
      : externalChange
        ? "This draft changed somewhere else. Review the latest changes before confirming."
        : refreshFailed
          ? "The latest brief couldn't be loaded. Reload it before confirming."
          : confirmUnverified
            ? "Your confirmation is being verified. Confirm again only if the brief still shows as unconfirmed."
            : outcomesDirty
              ? "You have unsaved learning-outcome edits. Save or cancel them before confirming."
              : dirtyReviewItems.size > 0
                ? "You have unsaved changes in the AI review. Save or cancel them before confirming."
                : activeOperation !== null && !confirmBrief.isPending
                ? "Another change is being saved. You can confirm when it finishes."
                : null;

  /** Runs one saved change at a time. Resolves true only after the server accepted it; failures never reject and never lose input. */
  async function runExclusive(itemId: string, kind: PendingMutation["kind"], failureMessage: string, work: () => Promise<unknown>): Promise<boolean> {
    if (refreshFailed || externalChange || !acquire("save")) return false; // FIX2 review: nothing is submitted while unseen external changes are pending
    const startedFor = brief?.id;
    setPending({ itemId, kind });
    setItemErrors((previous) => withoutKey(previous, itemId));
    try {
      await work();
      // FIX2: our own awaited write advanced the revision by exactly one -> acknowledge it (anything else stays an external change and pauses review actions).
      const fresh = queryClient.getQueryData<{ canonicalBrief: { id: string; revision: number } | null }>(canonicalBriefKey(courseId))?.canonicalBrief ?? null;
      setAck((prev) => ackAfterOwnWrite(prev, fresh));
      // The change IS saved at this point. If the refetch that followed failed, say so instead of reporting a failed save.
      if (queryClient.getQueryState(canonicalBriefKey(courseId))?.status === "error") setSavedButUnverified("change");
      return currentBriefIdRef.current === startedFor;
    } catch {
      if (currentBriefIdRef.current === startedFor) setItemErrors((previous) => ({ ...previous, [itemId]: failureMessage }));
      return false;
    } finally {
      release();
      setPending(null);
    }
  }

  /**
   * The Confirm hook resolves only after the Brief refetch settles (a failed refetch does not reject). Even so, success is never
   * trusted on timing: the moment the POST succeeds this version is marked "unverified" - synchronously, BEFORE the lock is released -
   * and stays so until the refreshed Brief shows it as approved. A failed or still-editable refresh therefore fails closed.
   */
  async function handleConfirm() {
    if (refreshFailed || !acquire("confirm")) return;
    const startedFor = brief?.id;
    setConfirmError(null);
    let posted = false;
    try {
      if (!brief || externalChange) throw new Error("This draft changed elsewhere. Review the latest changes before confirming.");
      await confirmBrief.mutateAsync({ expectedRevision: (effectiveAck ?? brief).revision });
      posted = true;
      // R5.FIX2 F3: Confirm advances the revision by one, like every other draft write. Without acknowledging it the refreshed Brief looked like another tab's change.
      noteOwnWrite();
    } catch (err) {
      setConfirmError(err instanceof Error ? err.message : "Could not confirm the canonical brief.");
    } finally {
      // Only for the version that was confirmed: a response that outlived its version must not hold a newer one.
      if (posted && startedFor !== undefined && currentBriefIdRef.current === startedFor) {
        unverifiedConfirmRef.current = startedFor;
        setUnverifiedConfirmId(startedFor);
        if (queryClient.getQueryState(canonicalBriefKey(courseId))?.status === "error") setSavedButUnverified("confirmation");
      }
      release();
    }
  }

  /** Starts a Re-run through the existing generation flow. The lock covers only the start request; it is released whether it succeeds or fails. */
  async function handleRerun() {
    if (refreshFailed || generation.isStarting || generation.isPolling || awaitingFirstPoll || isFinalizing) return;
    if (!acquire("rerun")) return;
    try {
      setConfirmKind("rerun");
      await generation.requestQuote();
    } finally {
      release();
    }
  }

  async function handleStartInitial() {
    if (generation.isStarting || generation.isPolling || generation.isQuoting) return;
    setConfirmKind("initial");
    await generation.requestQuote();
  }

  function closeConfirm() {
    generation.clearQuote();
    setConfirmKind(null);
  }

  // An unresolved (or being-checked) paid acceptance is shown on its own, e.g. right after a reload, without requiring a click first. It never starts anything: the notice only checks
  // or retries the SAME confirmation.
  const acceptanceUnresolved = generation.pendingAcceptance.phase === "unresolved" || generation.pendingAcceptance.phase === "checking";
  const confirmPanel =
    (confirmKind !== null && (generation.quote !== null || generation.isQuoting || generation.error !== null)) || (acceptanceUnresolved && generation.quote === null) ? (
      <BriefAnalysisConfirm
        generation={generation}
        kind={confirmKind ?? (brief ? "rerun" : "initial")}
        onClose={closeConfirm}
        onRequestNewEstimate={() => {
          generation.clearQuote();
          void generation.requestQuote();
        }}
      />
    ) : null;

  async function handleRetryRefresh() {
    if (retryRef.current) return;
    retryRef.current = true;
    try {
      // A read-only GET. Nothing that was already saved is sent again.
      await refetch();
    } finally {
      retryRef.current = false;
    }
  }

  /** The shared interpretation; an UPDATING notice is not repeated while this panel already shows its own running analysis. */
  function freshnessView(canRerun: boolean) {
    const view = describeBriefFreshness(
      { data: freshnessQuery.data, isPending: freshnessQuery.isPending, isError: freshnessQuery.isError },
      { archived, canRerun },
    );
    const showingOwnJob = generation.isPolling || generation.isStarting || awaitingFirstPoll || isFinalizing;
    return view.kind === "notice" && view.status === "UPDATING" && showingOwnJob ? { kind: "none" as const } : view;
  }

  const savedWord = savedButUnverified === "confirmation" ? "Your confirmation" : "Your change";
  const externalChangeNotice = externalChange ? (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-warning/50 bg-warning/10 px-4 py-3 text-sm" data-testid="external-change-notice">
      <p className="min-w-0 flex-1">
        This draft changed somewhere else since you opened it. Deciding, answering, saving and confirming are paused until you review the latest changes.
        {(outcomesDirty || dirtyReviewItems.size > 0) && " Your unsaved learning-outcome edits are kept; unsaved review edits are only discarded if you choose to load the latest."}
      </p>
      <Button size="sm" variant="outline" onClick={() => {
        setAck(brief ? { id: brief.id, revision: brief.revision } : null);
        setReviewEpoch((n) => n + 1); // FIX2 review: remount the review editors so a buffered value typed against older content can never be submitted on the newer revision
      }}>
        {dirtyReviewItems.size > 0 ? "Load latest and discard my review edits" : "Review latest changes"}
      </Button>
    </div>
  ) : null;

  const refreshNotice = refreshFailed ? (
    <div role="alert" className="flex flex-col gap-3 rounded-md border border-border bg-muted/40 px-4 py-3">
      <p className="text-base">
        {savedButUnverified ? `${savedWord} was saved, but we couldn't refresh this brief.` : "We couldn't refresh this brief."} What you see may be out of date, so
        saving, confirming and re-running are paused. Your open edits and answers are kept.
      </p>
      <Button variant="outline" className="w-fit" disabled={isFetching} onClick={() => void handleRetryRefresh()}>
        <IconRefresh className="h-4 w-4" /> {isFetching ? "Refreshing…" : "Retry refresh"}
      </Button>
    </div>
  ) : confirmUnverified ? (
    isFetching ? (
      <p role="status" className="text-base text-foreground-secondary">
        Your confirmation was saved. Refreshing the brief…
      </p>
    ) : (
      <div role="alert" className="flex flex-col gap-3 rounded-md border border-border bg-muted/40 px-4 py-3">
        <p className="text-base">
          Your confirmation was sent, but this brief doesn't show as confirmed yet. Saving, confirming and re-running stay paused until it does. Your open
          edits and answers are kept.
        </p>
        <Button variant="outline" className="w-fit" onClick={() => void handleRetryRefresh()}>
          <IconRefresh className="h-4 w-4" /> Retry refresh
        </Button>
      </div>
    )
  ) : null;

  if (!brief) {
    return isFinalizing ? (
      <p className="text-base text-muted-foreground">Finalizing your canonical brief...</p>
    ) : (
      <section className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-surface p-5 sm:p-6">
        {refreshNotice}
        <BriefFreshnessNotice courseId={courseId} view={freshnessView(false)} refresh={freshnessQuery.refresh} />
        <h2 className="text-xl font-semibold">Start your course brief</h2>
        <p className="text-base text-foreground-secondary">Run brief analysis to generate recommendations from your intake and sources.</p>
        <Button onClick={() => void handleStartInitial()} disabled={generation.isStarting || generation.isPolling || generation.isQuoting} className="w-fit">
          <IconSparkles className="h-4 w-4" /> Start brief analysis
        </Button>
        {confirmPanel}
        <GenerationJobStatus generation={generation} />
      </section>
    );
  }

  // CONFIRMED content = approved OR waived (both are what the backend treats as the current canonical Brief). Review, editing and confirmation are for
  // not-yet-confirmed drafts only. The confirm-outcome checks above that compare with "approved" stay as they are: they ask what a Confirm POST produces.
  const confirmed = brief.status === "approved" || brief.status === "waived";
  // The existing Re-run is offered for a not-yet-confirmed Brief as before. For a CONFIRMED one (approved or waived) it is offered ONLY for the verified,
  // outdated-intake recovery case (canRerunConfirmedBrief). The button runs the same handleRerun and every backend guard still applies.
  const ownJobActive = generation.isStarting || generation.isPolling || awaitingFirstPoll || isFinalizing;
  // While this panel's own recovery run is in flight the (disabled) control and its "Finalizing" hint stay in place instead of vanishing when freshness turns UPDATING.
  const rerunAvailable = !confirmed || ownJobActive || canRerunConfirmedBrief({ data: freshnessQuery.data, isPending: freshnessQuery.isPending, isError: freshnessQuery.isError }, { archived });
  const freshnessNotice = (
    <BriefFreshnessNotice courseId={courseId} view={freshnessView(rerunAvailable)} refresh={freshnessQuery.refresh} />
  );

  const canDiscardDraft = history !== null && history.activeDraftId === brief.id && history.currentConfirmedId !== null && !archived && !locked && !ownJobActive;
  async function handleDiscard() {
    if (!canDiscardDraft || !brief || discardDraft.isPending) return;
    if (!acquire("save")) return;
    setDiscardError(null);
    try {
      await discardDraft.mutateAsync({ versionId: brief.id, expectedRevision: (effectiveAck ?? brief).revision });
      noteOwnWrite();
      setSelectedId(null);
    } catch (err) {
      setDiscardError(
        err instanceof ApiError && err.code === "CANONICAL_REVISION_CONFLICT"
          ? "This draft changed somewhere else, so it was not discarded. Reload and review it first."
          : "We couldn't discard this draft. Nothing was changed.",
      );
    } finally {
      release();
    }
  }
  /**
   * The removal is CONFIRMED (the server said so). ORDER MATTERS: leave the version FIRST (so no detail request is ever made for the removed id and no "removed elsewhere" notice is
   * shown for a removal this tab made), THEN refresh the history, so the new numbers arrive while the screen already shows a visible version. Display numbers change only from that
   * refresh - nothing is renumbered optimistically. The refresh result is VERIFIED: `invalidateQueries` resolves even when the refetch failed, so the query state is read and a failed
   * refresh is reported as exactly that (the version IS removed; the list is just not current), with a way to retry.
   */
  async function finishRemoval(versionId: string): Promise<RemoveFromHistoryResult> {
    unresolvedIds.current.delete(versionId);
    if (selectedId === versionId) setSelectedId(null);
    focusSelectorAfterRemoval.current = true;
    setRemovedIds((prev) => (prev.includes(versionId) ? prev : [...prev, versionId]));
    await queryClient.invalidateQueries({ queryKey: briefVersionsKey(courseId) });
    const state = queryClient.getQueryState(briefVersionsKey(courseId));
    if (state?.status === "error") setHistoryRefreshFailed(true);
    else {
      setHistoryRefreshFailed(false);
      setRemovedIds([]);
    }
    return { kind: "removed" };
  }

  /** Asks the server about THIS version by its id (no lock, no side effect), waiting a bounded time. Only the coded "removed from history" answer is conclusive; a visible version, a failed read or a timeout proves nothing about a request that may still be queued. */
  async function reconcileRemoval(versionId: string): Promise<RemoveFromHistoryResult> {
    if (unmounted.current) return { kind: "unresolved", message: UNRESOLVED_MESSAGE }; // never start a new read or timer after unmount
    const read = await runWithWaitLimit((signal) => apiFetch(`/api/courses/${courseId}/canonical-brief/versions/${versionId}`, { signal }), REMOVAL_WAIT_MS, waitCleanups.current);
    const outcome: RemoveFromHistoryResult =
      read.status === "ok" ? classifyReconciliationRead({ ok: true }) : read.status === "failed" ? classifyReconciliationRead({ ok: false, error: read.error }) : { kind: "unresolved", message: UNRESOLVED_MESSAGE };
    if (outcome.kind === "removed") return await finishRemoval(versionId);
    unresolvedIds.current.add(versionId);
    return outcome;
  }

  /**
   * Removal of a historical version. Exactly three outcomes are ever reported: removed (server-confirmed), refused (a coded application refusal of THIS request, with no earlier uncertainty)
   * or unresolved (anything else, including a client timeout). The wait for the POST is bounded; a late completion never changes what the user was told - it only refreshes the history.
   */
  async function handleRemoveFromHistory(versionId: string): Promise<RemoveFromHistoryResult> {
    if (removeInFlight.current) return { kind: "unresolved", message: "A removal is already in progress. Check again in a moment." };
    removeInFlight.current = true;
    setHistoryNotice(null);
    const earlierUnresolved = unresolvedIds.current.has(versionId);
    try {
      const sent = await runWithWaitLimit((signal) => hideVersion.mutateAsync({ versionId, signal }), REMOVAL_WAIT_MS, waitCleanups.current);
      if (sent.status === "ok") return await finishRemoval(versionId);
      if (sent.status === "timeout") {
        void sent.late.then((late) => {
          if (late.status === "ok") void queryClient.invalidateQueries({ queryKey: briefVersionsKey(courseId) }); // safe: a refresh, not a claim
        });
        return await reconcileRemoval(versionId);
      }
      const outcome = classifyRemovalFailure(sent.error);
      if (outcome.kind === "removed") return await finishRemoval(versionId);
      if (outcome.kind === "refused") {
        void queryClient.invalidateQueries({ queryKey: briefVersionsKey(courseId) }); // show what the server now says
        if (!earlierUnresolved) return outcome;
        // The earlier request is still unresolved: this refusal describes only the retry. Reconcile authoritatively before presenting anything.
        const reconciled = await reconcileRemoval(versionId);
        return reconciled.kind === "removed" ? reconciled : unresolvedAfterRefusal(outcome.message);
      }
      return await reconcileRemoval(versionId);
    } finally {
      removeInFlight.current = false;
    }
  }

  /** "Check again": the authoritative read only. Never sends a second removal request. */
  async function handleCheckRemoval(versionId: string): Promise<RemoveFromHistoryResult> {
    if (removeInFlight.current) return { kind: "unresolved", message: "A removal is already in progress. Check again in a moment." };
    removeInFlight.current = true;
    try {
      return await reconcileRemoval(versionId);
    } finally {
      removeInFlight.current = false;
    }
  }
  const versionBar =
    history !== null ? (
      <BriefVersionBar
        courseId={courseId}
        history={history}
        displayedId={viewingOther ? selectedId! : brief.id}
        onSelect={(id) => {
          setHistoryNotice(null);
          const next = id === brief.id ? null : id;
          if (outcomesDirtyRef.current) setPendingSwitch({ id: next });
          else setSelectedId(next);
        }}
        canDiscard={canDiscardDraft}
        discardPending={discardDraft.isPending}
        discardError={discardError}
        onDiscard={() => void handleDiscard()}
        canRemove={!archived && activeOperation === null && !ownJobActive && !hideVersion.isPending}
        onRemove={handleRemoveFromHistory}
        onCheckRemoval={handleCheckRemoval}
        removedIds={removedIds}
        recoverDisplayed={viewingOther}
        onHistoryInconsistent={() => void queryClient.invalidateQueries({ queryKey: briefVersionsKey(courseId) })}
        onDisplayedMissing={() => {
          // The complete visible history does not list the viewed version. Do not claim a removal from that alone: ask the server about the version. The coded "removed" answer moves the
          // panel away (effect above); a readable version stays on screen.
          if (viewingOther) void refetchDetail();
        }}
      />
    ) : null;

  const historyNoticeEl = (
    <>
      {historyNotice !== null && (
        <p role="status" className="rounded-md border border-border bg-muted/40 px-4 py-3 text-sm">
          {historyNotice}
        </p>
      )}
      {historyRefreshFailed && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-md border border-warning/50 bg-warning/10 px-4 py-3 text-sm">
          <p className="min-w-0 flex-1">Version removed. We couldn't refresh the version history. Refresh the list to see the updated numbering.</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void versionsQuery.refetch().then((r) => {
                if (r.status === "success") {
                  setHistoryRefreshFailed(false);
                  setRemovedIds([]);
                }
              });
            }}
          >
            Refresh list
          </Button>
        </div>
      )}
    </>
  );

  const switchGuard =
    pendingSwitch !== null ? (
      <div role="alertdialog" aria-labelledby="switch-guard-title" className="flex flex-wrap items-center gap-3 rounded-md border border-warning/50 bg-warning/10 px-4 py-3 text-sm">
        <p id="switch-guard-title" className="min-w-0 flex-1">
          You have unsaved learning-outcome edits. Switching versions discards them.
        </p>
        <Button size="sm" variant="outline" onClick={() => setPendingSwitch(null)}>
          Keep editing
        </Button>
        <Button
          size="sm"
          variant="destructive"
          onClick={() => {
            outcomesDirtyRef.current = false;
            setSelectedId(pendingSwitch.id);
            setPendingSwitch(null);
          }}
        >
          Discard and switch
        </Button>
      </div>
    ) : null;

  // A version other than the latest is READ-ONLY history (or the confirmed brief while a draft exists): content only - no review, no edit, no confirm, no re-run.
  if (viewingOther) {
    return (
      <div className="flex min-w-0 flex-col gap-6">
        {refreshNotice}
        {historyNoticeEl}
        {versionBar}
        {switchGuard}
        {detailQuery.isError && otherVersion === null ? (
          <p role="alert" className="text-sm text-danger">We couldn't load that version. Nothing was changed.</p>
        ) : otherVersion === null ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          <>
            {detailQuery.isError && !(detailQuery.error instanceof ApiError && detailQuery.error.code === "CANONICAL_VERSION_REMOVED_FROM_HISTORY") && (
              <p role="status" className="text-sm text-foreground-secondary">
                We couldn't refresh this version, so you're seeing the last copy loaded. It is still read-only.
              </p>
            )}
            <BriefVision
              vision={otherModel.vision}
              version={displayNumberOf(otherVersion.id)}
              status={otherVersion.status}
              discardedAt={otherVersion.discardedAt ?? null}
              role={history?.versions.find((v) => v.id === otherVersion.id)?.role ?? null}
            />
            {otherOutcomes !== null ? (
              <>
                <BriefBlueprint model={otherModel} hideOutcomes />
                <ReadOnlyLearningOutcomes outcomes={otherOutcomes} />
              </>
            ) : (
              <BriefBlueprint model={otherModel} />
            )}
            <BriefAdditionalDetails model={otherModel} recommendationSummaries={summariesOf(otherVersion.aiAnalysisJson)} />
          </>
        )}
      </div>
    );
  }

  const sectionLinks = buildSectionLinks({
    audience: model.audience !== null,
    outcomes: history !== null || model.outcomes !== null,
    teaching: model.teaching.length > 0,
    research: model.research.length > 0,
    review: !confirmed,
    details: model.extras.length > 0 || model.adoptedRecommendations.length > 0 || (model.clarificationAnswers ?? []).length > 0 || (model.adoptedResearchClaims ?? []).length > 0 || model.unknown.length > 0,
  });

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {refreshNotice}
      {historyNoticeEl}
      {externalChangeNotice}
      {versionBar}
      {switchGuard}
      {freshnessNotice}
      {rerunAvailable && (
        <div className="flex flex-wrap items-center justify-end gap-3">
          {isFinalizing && <p className="mr-auto text-base text-foreground-secondary">Finalizing updated analysis...</p>}
          <Button
            variant="outline"
            onClick={() => void handleRerun()}
            disabled={generation.isStarting || generation.isPolling || awaitingFirstPoll || isFinalizing || locked}
          >
            <IconRefresh className="h-4 w-4" /> Re-run analysis
          </Button>
        </div>
      )}
      {confirmPanel}
      {confirmPanel === null && (generation.isPolling || generation.isStarting || generation.error) && <GenerationJobStatus generation={generation} />}

      <div className="grid min-w-0 grid-cols-1 gap-x-10 gap-y-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <BriefSectionIndex links={sectionLinks} />
        <div className="flex min-w-0 flex-col gap-12">
        <div id="brief-section-vision" tabIndex={-1} className="scroll-mt-32 focus:outline-none">
          <BriefVision vision={model.vision} version={displayNumberOf(brief.id)} status={brief.status} />
        </div>
        <BriefBlueprint model={model} hideOutcomes={history !== null} />
        {history !== null && (
          <div id="brief-section-outcomes" tabIndex={-1} className="scroll-mt-32 focus:outline-none">
        <LearningOutcomesSection
          onDirtyChange={handleOutcomesDirty}
          onOwnWrite={noteOwnWrite}
          onOwnWriteStart={beginOwnWrite}
          externalChange={externalChange}
          courseId={courseId}
          brief={brief}
          aiAvailable={history.capabilities.aiOutcomes.available}
          busy={locked || ownJobActive}
          readOnly={{
            reason: archived
              ? "This course is archived, so its brief is read-only."
              : brief.status === "stale"
                ? "This version is out of date because your Setup changed after it was analysed. Re-run the analysis to continue."
                : null,
          }}
        />
          </div>
        )}

      {!confirmed && (
        <div id="brief-section-review" tabIndex={-1} className="scroll-mt-32 focus:outline-none">
        <BriefReview
          key={`${brief.id}:${reviewEpoch}`}
          recommendations={recommendations}
          decisionByKey={decisionByKey}
          questions={questions}
          counts={counts}
          pending={pending}
          locked={locked}
          errors={itemErrors}
          onClearError={(itemId) => setItemErrors((previous) => withoutKey(previous, itemId))}
          onItemDirtyChange={handleItemDirty}
          onDecide={(rec, action, editedValueJson) => {
            const existing = decisionByKey.get(rec.key);
            if (!existing) return Promise.resolve(false);
            return runExclusive(existing.id, action, DECISION_FAILURE, () =>
              decideRecommendation.mutateAsync({ decisionId: existing.id, input: { action, editedValueJson }, expectedRevision: (effectiveAck ?? brief).revision }),
            );
          }}
          onAnswer={(q, status, answerText) =>
            runExclusive(q.id, status, ANSWER_FAILURE, () =>
              answerQuestion.mutateAsync({
                questionId: q.id,
                expectedRevision: (effectiveAck ?? brief).revision,
                input: status === "answered" ? { status: "answered", answerText: answerText ?? "" } : { status: "skipped" },
              }),
            )
          }
        />
        </div>
      )}

      <div id="brief-section-details" tabIndex={-1} className="scroll-mt-32 focus:outline-none">
        <BriefAdditionalDetails model={model} recommendationSummaries={summariesOf(brief.aiAnalysisJson)} />
      </div>

        </div>
      </div>

      {!confirmed && (
        <BriefConfirmation counts={counts} canConfirm={canConfirm} isConfirming={confirmBrief.isPending} blockedReason={confirmBlockedReason} error={confirmError} onConfirm={handleConfirm} />
      )}
    </div>
  );
}
