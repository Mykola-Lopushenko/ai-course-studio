import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GenerationJob, GenerationQuote } from "@ai-course-builder/shared";
import { apiFetch, ApiError } from "@/lib/api-client";
import { ME_QUERY_KEY } from "@/lib/auth-context";
import {
  classifyAcceptanceFailure,
  clearPendingAcceptance,
  isDefinitiveAcceptanceOutcome,
  keyForQuote,
  hasAcceptanceRecoveryUi,
  readPendingAcceptance,
  type AcceptanceOutcomeKind,
} from "@/lib/pendingPaidAcceptance";
import {
  captureFinancialSession,
  isCurrentFinancialSession,
  HELD_JOB_POLL_MS,
  isHeldJobStatus,
  isTerminalJobStatus,
  isUsableJobId,
  reconcileAmbiguousStart,
  reconcileJobReserved,
  refreshWorkspaceFinancials,
  registerKnownJob,
  settleTerminalJob,
  startFailureNeedsReconciliation,
} from "@/hooks/financialSync";

const jobKey = (jobId: string) => ["generation-job", jobId] as const;
/** A4-M1: the cache key of one job, for callers that must read a job once through the authorized API without following it. */
export const generationJobKey = jobKey;

/**
 * TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS" /
 * "CORRECT SCRIPT OUTPUT BUDGET AFTER CONFIRMED TRUNCATION":
 * a FAILED/FAILED_VALIDATION job's `errorMessage` is whatever raw,
 * technical string the provider/parser produced server-side (e.g. "Claude
 * provider returned non-JSON output..." or "...was truncated
 * (stop_reason=\"max_tokens\")..." - see claudeProvider.ts) - useful for
 * debugging, never something a normal course author should see. This is
 * the single, smallest mapping point: every consumer of useStartGeneration
 * (GenerationJobStatus and anything else built on it) goes through
 * `terminalError` below, so fixing the copy here fixes it everywhere at
 * once, with no consumer-side changes needed.
 *
 * The first real truncation failure this diagnostics work actually caught
 * was for a perfectly NORMAL, fully-supported 10-minute lesson - the
 * output-budget formula was simply too tight (now corrected, see
 * claudeProvider.ts's SCRIPT_TOKENS_PER_WORD/SCRIPT_JSON_STRUCTURE_
 * OVERHEAD_TOKENS). Telling a user in that situation to "try a shorter
 * scope" would have been actively misleading - their lesson was never too
 * long for what this product is supposed to support; the budget was wrong.
 * So "OUTPUT_TRUNCATED" deliberately gets NO scope/length-specific advice
 * and NO separate branch here: every failure code (the pre-existing
 * "VALIDATION_FAILED"/"PROVIDER_FAILURE", the newer "OUTPUT_TRUNCATED", or
 * any future one) shows the exact same concise, non-actionable copy. This
 * string never mentions Claude, Anthropic, JSON, Zod, max_tokens, or
 * length/duration/scope - the technical detail (including which specific
 * code fired) stays in `errorMessage`/`errorCode` on the job itself
 * (visible via the API/dev tools/server logs) for development and
 * debugging, not in this user-facing string.
 */
function userFacingGenerationError(_errorCode: string | null | undefined): string {
  return "We couldn't complete this generation. Please try again.";
}

export const POLL_INTERVAL_MS = 1500;

/**
 * UX-3B.2-B: the ONE definition of how a generation job is read (key + endpoint + enabled gate), shared by `useGenerationJob` and the
 * AppShell known-job observer so both observe the SAME cache entry instead of competing caches. The refetch interval is deliberately NOT
 * part of it: each observer owns its cadence.
 */
export function generationJobQueryOptions(jobId: string | undefined) {
  return {
    queryKey: jobKey(jobId ?? ""),
    queryFn: () => apiFetch<{ job: GenerationJob }>(`/api/generation/jobs/${jobId}`),
    enabled: Boolean(jobId),
  };
}

/**
 * Polls a single job's status. refetchInterval stops itself once the job
 * reaches a terminal state (succeeded/failed/failed_validation/cancelled) -
 * no separate "is this still running" bookkeeping needed elsewhere.
 */
export function useGenerationJob(jobId: string | undefined) {
  return useQuery({
    ...generationJobQueryOptions(jobId),
    refetchInterval: (query) => {
      const status = query.state.data?.job.status;
      if (isHeldJobStatus(status)) return HELD_JOB_POLL_MS; // Fix2B: slow refresh so an operator resolution becomes visible without active-job polling
      return status === "queued" || status === "running" ? POLL_INTERVAL_MS : false;
    },
  });
}

/**
 * R3-4D.5.C.1: the cancelled job id is the mutation VARIABLE, not a closure over this hook's render-time `jobId`. TanStack Query v5
 * re-applies the observer's CURRENT options to an in-flight mutation on every render, so a consumer that calls `cancel()` and then
 * immediately `reset()` (LessonScriptPanel does exactly that: `jobId` becomes undefined on the next render) would otherwise settle the
 * original request with `jobId === undefined` and invalidate nothing. Variables are stored on the mutation itself and are immune to that.
 * `onSettled` runs on success, HTTP 409 and network failure alike: the server is the source of truth for the job and for the credit balance.
 * `onSuccess` writes the SERVER response only; there is never an optimistic "cancelled".
 */
export function useCancelGenerationJob(_jobId?: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (targetJobId: string) => apiFetch<{ job: GenerationJob }>(`/api/generation/jobs/${targetJobId}/cancel`, { method: "POST" }),
    // UX-3B.2-D: the session is captured in `onMutate`, which TanStack runs BEFORE `mutationFn` issues the request, so a cancel that
    // settles after logout / a user change (success OR failure) can neither refresh the new session's balance nor write its job cache.
    onMutate: (): { sessionToken: number } => ({ sessionToken: captureFinancialSession(queryClient) }),
    onSuccess: (data, targetJobId, onMutateResult) => {
      if (!isCurrentFinancialSession(queryClient, onMutateResult?.sessionToken)) return;
      queryClient.setQueryData(jobKey(targetJobId), data);
    },
    onSettled: (data, _error, targetJobId, onMutateResult) => {
      const sessionToken = onMutateResult?.sessionToken;
      if (!isCurrentFinancialSession(queryClient, sessionToken)) return;
      void queryClient.invalidateQueries({ queryKey: jobKey(targetJobId) });
      // UX-3B.2-B: a confirmed terminal job (the server's own cancelled response) is the terminal event, deduplicated with whatever
      // observes the same job next (panel polling, AppShell observer). Anything else (409 refusal, network failure) is an uncertain
      // outcome: a general refresh, no event is consumed.
      if (data && isTerminalJobStatus(data.job.status)) settleTerminalJob(queryClient, targetJobId, sessionToken);
      else void refreshWorkspaceFinancials(queryClient, sessionToken);
    },
  });
}

/** Distinguishes what a failed cancel request actually tells the user (R3-4D.5.C.1, AC28). */
export type CancelNotice = { kind: "conflict" | "uncertain"; message: string };
const CANCEL_CONFLICT_MESSAGE = "We couldn't cancel this generation - it may already have finished. Showing its latest status.";
const CANCEL_UNCERTAIN_MESSAGE = "We couldn't confirm whether the cancellation went through. Checking the latest status...";
function cancelNoticeFor(err: unknown): CancelNotice {
  // HTTP 409: the server definitively refused (it finished first or is not cancellable). Anything else (network failure, 5xx, unexpected status) leaves the
  // server outcome UNKNOWN: never presented as a successful cancellation and never as proof that the cancellation did not commit.
  return err instanceof ApiError && err.status === 409 ? { kind: "conflict", message: CANCEL_CONFLICT_MESSAGE } : { kind: "uncertain", message: CANCEL_UNCERTAIN_MESSAGE };
}

export interface UseStartGenerationOptions {
  /**
   * Called exactly once per job, the first time its status is observed as
   * "succeeded" - this hook has no way to know which row a job's stage
   * created (GenerationJob's wire schema deliberately has no targetType/
   * targetId - see generation.ts's doc comment), so the caller uses this to
   * invalidate/refetch whichever domain query displays that result (e.g.
   * ResearchPanel invalidating researchRunsKey). Without this, a caller's
   * own query stays on its pre-job snapshot even after the job UI itself
   * (GenerationJobStatus) has already gone quiet, which is exactly the
   * "job succeeded but nothing shows up" bug this closes.
   */
  onSucceeded?: (job: GenerationJob) => void;
}

export interface UseStartGenerationResult {
  /**
   * The generation stage this hook instance was created for (the same
   * string passed as useStartGeneration's `stage` argument - e.g. "script",
   * "outline_module"). Exposed so shared presentation components like
   * GenerationJobStatus can derive stage-aware copy ("Generating script...")
   * without the caller having to pass it again, and without waiting for a
   * job to exist (job.stage is only available once a job has started).
   */
  stage: string;
  /** Creates a quote and immediately a job against it, then starts polling. */
  start: (stageInput?: Record<string, unknown>) => Promise<void>;
  job: GenerationJob | undefined;
  /** True while the created job is still queued or running. */
  isPolling: boolean;
  /** True while start() itself is in flight (before a job exists to poll). */
  isStarting: boolean;
  /** A user-facing message for a failed start, insufficient credits, a provider failure, or a validation failure. */
  error: string | null;
  cancel: () => void;
  /** True while a cancel request is in flight (prevents duplicate cancels). */
  isCancelling: boolean;
  /** Set when the LAST cancel request for the CURRENT job failed: a definitive HTTP 409 refusal, or an uncertain outcome (network/other failure). Never set for a confirmed cancellation. */
  cancelNotice: CancelNotice | null;
  /** Clears local job/error state so the same stage can be started again. */
  reset: () => void;
  /**
   * Task 10/11 (Outline Workspace): fetches a quote WITHOUT starting a job,
   * so a caller can show the user the backend-computed estimatedCredits (and,
   * alongside useBilling.ts's useWorkspaceBalance, their available balance)
   * and let them explicitly confirm before any credits are reserved. Stored
   * on `quote` below; call `confirmQuote()` to actually start the job from
   * it, or `clearQuote()` to discard it unconfirmed. `start()` above remains
   * the atomic quote+job shortcut for stages that don't need this
   * confirmation step (outline/script/slides whole-stage generation).
   */
  requestQuote: (stageInput?: Record<string, unknown>) => Promise<GenerationQuote | null>;
  /** True while requestQuote() itself is in flight. */
  isQuoting: boolean;
  /** The quote most recently returned by requestQuote(), until confirmed/cleared. */
  quote: GenerationQuote | null;
  /** Creates and starts polling a job from the currently held quote. */
  confirmQuote: () => Promise<void>;
  /** Discards the currently held quote without starting a job. */
  clearQuote: () => void;
  /**
   * Design decision 9 (successful-generation UX): the quote that was
   * actually confirmed into the current job, retained here because
   * confirmQuote() clears the editable `quote` field back to null right
   * after starting the job (so the dialog doesn't show a stale "confirm?"
   * quote while a job is already running). GenerationJobStatus reads this
   * to show "Reserved/estimated credits" alongside the job's own
   * actualCreditsUsed once it succeeds. Cleared by reset(), and
   * overwritten the next time confirmQuote()/start() begins a new job.
   */
  lastQuote: GenerationQuote | null;
}

/**
 * A4-M1. Additive members of useStartGeneration's return value, kept OUT of `UseStartGenerationResult` so every existing consumer and test
 * fixture that builds or receives a `UseStartGenerationResult` is unaffected. A hook result is assignable to `UseStartGenerationResult`.
 */
export interface UseStartGenerationExtras {
  /**
   * Adopts an ALREADY-EXISTING job (one the server reports as active, or a remembered job id) as this hook's current job: it is then polled,
   * cancellable and reported exactly like a job this hook started. Creates nothing and spends nothing: it only starts reading
   * `GET /api/generation/jobs/:jobId`, which the server authorizes per workspace.
   */
  adoptJob: (jobId: string) => void;
  /**
   * The structured failure of the LAST quote/start attempt (HTTP status, or null for a non-HTTP failure, and the backend's `error.code`, or
   * null). New object per failure so consumers can react once per failure. Cleared by the next attempt, `reset()` and `adoptJob()`.
   * Programmatic handling must use this, never the human-readable `error` string.
   */
  startFailure: StartFailure | null;
  /** The id of the job this hook is currently following (started or adopted), set BEFORE the job's first poll returns. */
  jobId: string | undefined;
}
/**
 * UX-3C.5CD.FIX1 (F5). The state of an UNRESOLVED paid acceptance (a confirmation whose response was lost, or that was interrupted by a reload / re-authentication). It is kept out of the
 * older interfaces so existing consumers and fixtures are unaffected.
 *  - none: nothing pending.  checking: looking for the job accepted from the pending quote.  unresolved: not found (yet); NOTHING is started again automatically.
 */
export interface PendingAcceptanceState {
  phase: "none" | "checking" | "unresolved";
  /** The classified outcome of the last definitive refusal of an acceptance, if any (ambiguous outcomes never appear here: they are `unresolved`). */
  lastDefinitive: AcceptanceOutcomeKind | null;
}
export interface UseStartGenerationPending {
  pendingAcceptance: PendingAcceptanceState;
  /** Looks for the job created from the pending quote (owner-scoped recovery read, by quote id - never the latest job). Adopts it when found. Starts nothing. */
  checkPendingAcceptance: () => Promise<void>;
  /** Re-sends the SAME acceptance (same quote, same stored key): the server replays the existing job or refuses definitively. Never creates a second paid attempt. */
  retryPendingAcceptance: () => Promise<void>;
}
export interface StartFailure {
  status: number | null;
  code: string | null;
}
const failureOf = (err: unknown): StartFailure =>
  err instanceof ApiError ? { status: err.status, code: err.code } : { status: null, code: null };

/**
 * One reusable "run a generation job for this stage" flow, built entirely on
 * Task 3A's existing quote -> job pipeline (POST .../quotes, POST .../jobs,
 * GET .../jobs/:id) - Task 3B introduces no second generation mechanism.
 * `stage` is one of the backend's generation stages ("brief_analysis",
 * "research", "strategy"); `stageInput` is that stage's optional
 * client-supplied scoping (e.g. research's scopeNote, strategy's
 * researchRunId) - see packages/shared/src/schemas/generation.ts.
 */
export function useStartGeneration(
  courseId: string,
  stage: string,
  options?: UseStartGenerationOptions,
): UseStartGenerationResult & UseStartGenerationExtras & UseStartGenerationPending {
  const [jobId, setJobId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [startFailure, setStartFailure] = useState<StartFailure | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [isQuoting, setIsQuoting] = useState(false);
  const [quote, setQuote] = useState<GenerationQuote | null>(null);
  // See UseStartGenerationResult.lastQuote's doc comment above.
  const [lastQuote, setLastQuote] = useState<GenerationQuote | null>(null);
  const queryClient = useQueryClient();

  // UX-3B.2-D: the authenticated session this hook instance belongs to, captured ONCE at its first render (the shell identifies the session
  // during ITS render, which precedes every child's) and used by every financial entry point below, whatever awaits happened before it.
  // A token is never re-captured later, so a continuation that outlives a logout / user change cannot adopt the NEW session's token.
  const sessionTokenRef = useRef<number | undefined>(undefined);
  if (sessionTokenRef.current === undefined) sessionTokenRef.current = captureFinancialSession(queryClient);

  // Ref (not state) for the latest callback, so a caller passing a fresh
  // inline arrow function each render doesn't retrigger the effect below -
  // only an actual job-id/status transition should.
  const onSucceededRef = useRef(options?.onSucceeded);
  onSucceededRef.current = options?.onSucceeded;
  const notifiedJobIdRef = useRef<string | undefined>(undefined);

  // UX-3C.5C/5D (H2 / H27): ONE idempotency key per logical acceptance attempt = per quote. An explicit retry of the SAME quote (for example after an ambiguous response)
  // replays the server's already-accepted job instead of opening a second paid attempt (the backend returns the existing job for the same key + quote, and refuses the same
  // key with a different quote). A new quote is always a new logical attempt and gets a new key.
  // F5: the key is PERSISTED (sessionStorage, per course + stage) before the request is sent, so it also survives a reload or re-authentication; see lib/pendingPaidAcceptance.
  // FIX2: the pending record is scoped to the authenticated user (read from the session cache; no provider needed). Unknown user -> memory only.
  // `ownerOf` is a stable function (identity changes only if the query client does, which is fixed for the provider's lifetime): it captures NOTHING but `queryClient` and reads the
  // session cache at CALL time, so a late session or user change is always observed by the callbacks below, which therefore list it as an ordinary dependency (no stale owner is ever closed over).
  const ownerOf = useCallback((): string | null => {
    const me = queryClient.getQueryData<{ id?: unknown } | null>(ME_QUERY_KEY);
    return me && typeof me.id === "string" ? me.id : null;
  }, [queryClient]);
  const [pendingAcceptance, setPendingAcceptance] = useState<PendingAcceptanceState>({ phase: "none", lastDefinitive: null });
  // The signed-in user may become known AFTER this hook mounts (the session query is still loading): follow the session cache so recovery runs as soon as the owner is known. Read-only subscription.
  const [ownerId, setOwnerId] = useState<string | null>(() => ownerOf());
  useEffect(() => {
    setOwnerId(ownerOf());
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === ME_QUERY_KEY[0]) setOwnerId(ownerOf());
    });
  }, [queryClient, ownerOf]);
  const createJobFromQuote = useCallback(
    async (quoteId: string) => {
      // FIX2 review: a DIFFERENT quote is never accepted while an earlier acceptance is unresolved (its job may exist and be reserved); keyForQuote would otherwise overwrite the record.
      const unresolved = hasAcceptanceRecoveryUi(stage) ? readPendingAcceptance(ownerOf(), courseId, stage) : null;
      if (unresolved && unresolved.quoteId !== quoteId) {
        setPendingAcceptance({ phase: "unresolved", lastDefinitive: null });
        throw new Error("An earlier request is still unconfirmed. Check or retry it before starting another.");
      }
      const idempotencyKey = keyForQuote(ownerOf(), courseId, stage, quoteId);
      // UX-3B.2-B/D: the hook instance's session, fixed before any await, so a response that arrives after logout can neither register
      // the job nor refresh balances for the session that has ended.
      const sessionToken = sessionTokenRef.current;
      let body: { job?: GenerationJob } | null | undefined;
      try {
        body = await apiFetch<{ job: GenerationJob }>(`/api/generation/courses/${courseId}/jobs`, {
          method: "POST",
          body: JSON.stringify({ quoteId, idempotencyKey }),
        });
      } catch (err) {
        // Job-creation failures only (quote requests never reach this function). The error is re-thrown unchanged: the user-facing
        // message, `startFailure` and retry controls are exactly what they were, and the mutation is never retried here.
        if (startFailureNeedsReconciliation(err)) reconcileAmbiguousStart(queryClient, sessionToken);
        // F5: a definitive refusal ends the pending acceptance (nothing was accepted); an ambiguous one KEEPS it and is reported as unresolved, never as a definitive failure.
        const kind = classifyAcceptanceFailure(err);
        if (isDefinitiveAcceptanceOutcome(kind)) {
          clearPendingAcceptance(ownerOf(), courseId, stage);
          setPendingAcceptance({ phase: "none", lastDefinitive: kind });
        } else {
          setPendingAcceptance({ phase: "unresolved", lastDefinitive: null });
        }
        throw err;
      }
      // UX-3B.2-D: a SUCCESSFUL response without a usable job (no `job`, no string id) leaves the financial outcome unknown - the server
      // may have committed a reservation. It is reconciled once like any other ambiguous start and surfaces the same generic failure as
      // before (a non-ApiError); the mutation is not retried and no new idempotency key is created.
      const created = body && typeof body === "object" ? body.job : undefined;
      if (!created || typeof created !== "object" || !isUsableJobId(created.id)) {
        reconcileAmbiguousStart(queryClient, sessionToken);
        setPendingAcceptance({ phase: "unresolved", lastDefinitive: null }); // F5: a job may exist; the pending record is kept
        throw new Error("The server returned an unreadable response to the start request.");
      }
      clearPendingAcceptance(ownerOf(), courseId, stage); // the outcome is known: a job exists
      const job = created;
      // Registered and reconciled BEFORE the first poll response and independently of this component staying mounted.
      registerKnownJob(queryClient, job.id, sessionToken);
      reconcileJobReserved(queryClient, job.id, sessionToken);
      setPendingAcceptance({ phase: "none", lastDefinitive: null });
      setJobId(job.id);
    },
    [courseId, stage, queryClient, ownerOf],
  );

  // Captures whichever quote object (requestQuote's held `quote`, or a
  // quote fetched inline by start()) is about to become a job's reserved
  // amount, so UseStartGenerationResult.lastQuote survives confirmQuote()
  // clearing `quote` to null.
  const rememberQuote = useCallback((q: GenerationQuote) => setLastQuote(q), []);

  const start = useCallback(
    async (stageInput?: Record<string, unknown>) => {
      const blocking = hasAcceptanceRecoveryUi(stage) ? readPendingAcceptance(ownerOf(), courseId, stage) : null;
      if (blocking) {
        setPendingAcceptance({ phase: "unresolved", lastDefinitive: null });
        setError("An earlier request is still unconfirmed. Check or retry it before requesting another estimate.");
        return undefined;
      }
      setError(null);
      setStartFailure(null);
      setIsStarting(true);
      try {
        const { quote: newQuote } = await apiFetch<{ quote: GenerationQuote }>(
          `/api/generation/courses/${courseId}/quotes`,
          {
            method: "POST",
            body: JSON.stringify(stageInput ? { stage, stageInput } : { stage }),
          },
        );
        rememberQuote(newQuote);
        await createJobFromQuote(newQuote.id);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not start this step. Please try again.");
        setStartFailure(failureOf(err));
      } finally {
        setIsStarting(false);
      }
    },
    [courseId, stage, createJobFromQuote, rememberQuote, ownerOf],
  );

  const requestQuote = useCallback(
    async (stageInput?: Record<string, unknown>) => {
      const blocking = hasAcceptanceRecoveryUi(stage) ? readPendingAcceptance(ownerOf(), courseId, stage) : null;
      if (blocking) {
        setPendingAcceptance({ phase: "unresolved", lastDefinitive: null });
        setError("An earlier request is still unconfirmed. Check or retry it before requesting another estimate.");
        return null;
      }
      setError(null);
      setStartFailure(null);
      setIsQuoting(true);
      try {
        const { quote: newQuote } = await apiFetch<{ quote: GenerationQuote }>(
          `/api/generation/courses/${courseId}/quotes`,
          {
            method: "POST",
            body: JSON.stringify(stageInput ? { stage, stageInput } : { stage }),
          },
        );
        setQuote(newQuote);
        return newQuote;
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not get a quote for this. Please try again.");
        setStartFailure(failureOf(err));
        return null;
      } finally {
        setIsQuoting(false);
      }
    },
    [courseId, stage, ownerOf],
  );

  const confirmQuote = useCallback(async () => {
    if (!quote) return;
    setError(null);
    setStartFailure(null);
    setIsStarting(true);
    try {
      rememberQuote(quote);
      await createJobFromQuote(quote.id);
      setQuote(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start this step. Please try again.");
      setStartFailure(failureOf(err));
    } finally {
      setIsStarting(false);
    }
  }, [quote, createJobFromQuote, rememberQuote]);

  const clearQuote = useCallback(() => setQuote(null), []);

  const adoptJob = useCallback(
    (existingJobId: string) => {
      setError(null);
      setStartFailure(null);
      // The caller already validated ownership/scope (Slide Plan V2 hint and active-job checks are untouched). Registration is
      // idempotent, so a job this session started is not registered twice. The reserved-credits reconciliation happens on the first
      // ACTIVE observation below, so adopting an already-terminal job only takes the terminal path.
      // UX-3B.2-D: registered with the hook instance's session token, never with a token captured now - the caller may be a delayed
      // continuation (an effect after an await) belonging to a session that has since ended.
      registerKnownJob(queryClient, existingJobId, sessionTokenRef.current);
      setJobId(existingJobId);
    },
    [queryClient],
  );

  // F5: finding the job accepted from the pending quote. EXACT by quote id (a newer unrelated job can never be adopted instead). A failed read or an empty result is "unresolved":
  // nothing is created, nothing is re-quoted, and the stored acceptance is kept.
  const checkPendingAcceptance = useCallback(async () => {
    const pending = readPendingAcceptance(ownerOf(), courseId, stage);
    if (!pending) {
      setPendingAcceptance((prev) => (prev.phase === "none" ? prev : { phase: "none", lastDefinitive: prev.lastDefinitive }));
      return;
    }
    setPendingAcceptance({ phase: "checking", lastDefinitive: null });
    try {
      const res = await apiFetch<{ jobs?: GenerationJob[] }>(
        `/api/generation/courses/${courseId}/jobs?stage=${encodeURIComponent(stage)}&quoteId=${encodeURIComponent(pending.quoteId)}&limit=1`,
      );
      const found = (res?.jobs ?? []).find((j) => j.quoteId === pending.quoteId && isUsableJobId(j.id));
      if (found) {
        clearPendingAcceptance(ownerOf(), courseId, stage);
        adoptJob(found.id);
        setPendingAcceptance({ phase: "none", lastDefinitive: null });
        return;
      }
      setPendingAcceptance({ phase: "unresolved", lastDefinitive: null });
    } catch {
      setPendingAcceptance({ phase: "unresolved", lastDefinitive: null });
    }
  }, [courseId, stage, adoptJob, ownerOf]);

  const retryPendingAcceptance = useCallback(async () => {
    const pending = readPendingAcceptance(ownerOf(), courseId, stage);
    if (!pending) {
      setPendingAcceptance({ phase: "none", lastDefinitive: null });
      return;
    }
    setError(null);
    setStartFailure(null);
    setIsStarting(true);
    try {
      await createJobFromQuote(pending.quoteId); // same quote, same stored key: a replay of the accepted job or a definitive refusal
      setQuote(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not confirm this step. Please check again.");
      setStartFailure(failureOf(err));
    } finally {
      setIsStarting(false);
    }
  }, [courseId, stage, createJobFromQuote, ownerOf]);

  // On mount (a reload, or a return after re-authentication): an unresolved acceptance is looked up ONCE, automatically, read-only.
  // The effect lists every value it reads. "Once per (owner, course, stage)" is enforced EXPLICITLY by a ref keyed on that triple (not by an incomplete dependency array), so a change of
  // `jobId`, `checkPendingAcceptance` or `ownerOf` can never trigger a second lookup for the same triple; a changed owner, course or stage always does.
  const recoveryKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = JSON.stringify([ownerId, courseId, stage]);
    if (recoveryKeyRef.current === key) return;
    recoveryKeyRef.current = key;
    if (jobId === undefined && ownerOf() !== null && readPendingAcceptance(ownerOf(), courseId, stage)) void checkPendingAcceptance(); // only a user-scoped, persisted record triggers recovery
  }, [courseId, stage, ownerId, jobId, ownerOf, checkPendingAcceptance]);

  const jobQuery = useGenerationJob(jobId);
  const cancelMutation = useCancelGenerationJob(jobId);
  // Synchronous duplicate-cancel guard. `isCancelling` is derived from the mutation's state, which TanStack Query publishes to React
  // asynchronously, so two clicks inside the same tick would both still see an enabled button and send two POSTs. A job id is added to this set
  // immediately and removed only when THAT job's request settles (success, refusal or failure), so a refused/failed cancel stays retryable. It is a
  // per-job set (not a single slot) so cancelling job B can never drop the protection of job A while A's request is still pending.
  const cancelInFlightRef = useRef<Set<string>>(new Set());
  const job = jobQuery.data?.job;

  // UX-3B.2-B (F03): FINANCIAL synchronization, deliberately its own effect and declared BEFORE the result effect below. It never touches
  // `onSucceeded`, so a throwing or failing result callback cannot suppress it, and it applies to every settled terminal status.
  // Both calls are deduplicated per event and per job (see financialSync.ts), so repeated renders, StrictMode and a second
  // observer (the AppShell known-job observer) cannot repeat them.
  useEffect(() => {
    if (!job) return;
    // UX-3B.2-D: with the instance's session token, so an observation delivered after the session ended refreshes nothing.
    const token = sessionTokenRef.current;
    if (isTerminalJobStatus(job.status)) settleTerminalJob(queryClient, job.id, token);
    else if (job.status === "queued" || job.status === "running") reconcileJobReserved(queryClient, job.id, token);
  }, [job?.id, job?.status, queryClient]);

  // Fire onSucceeded exactly once per job - guarded by job id, not just
  // status, so a second start() (a new job id) notifies again even though
  // "succeeded" repeats.
  useEffect(() => {
    if (job?.status === "succeeded" && notifiedJobIdRef.current !== job.id) {
      notifiedJobIdRef.current = job.id;
      onSucceededRef.current?.(job);
      // Design decision 9/O (balance refetch after a successful reconciliation) now lives in the financial effect above, which covers
      // every settled terminal status and does not depend on this result callback.
    }
  }, [job?.id, job?.status]);

  const terminalError =
    job?.status === "failed" || job?.status === "failed_validation" ? userFacingGenerationError(job.errorCode) : null;

  return {
    stage,
    start,
    job,
    isStarting,
    isPolling: Boolean(job && (job.status === "queued" || job.status === "running")),
    error: error ?? terminalError,
    cancel: () => {
      if (!jobId || cancelInFlightRef.current.has(jobId)) return;
      const target = jobId;
      cancelInFlightRef.current.add(target);
      // mutateAsync (not mutate) so the release runs when the request settles regardless of what the consumer does meanwhile (e.g. reset()).
      // The rejection is already recorded on the mutation (-> cancelNotice), so it is deliberately not re-thrown.
      void cancelMutation.mutateAsync(target).catch(() => undefined).finally(() => {
        cancelInFlightRef.current.delete(target);
      });
    },
    isCancelling: cancelMutation.isPending && cancelMutation.variables === jobId,
    cancelNotice: cancelMutation.isError && cancelMutation.variables === jobId && job?.status !== "cancelled" ? cancelNoticeFor(cancelMutation.error) : null,
    reset: () => {
      setJobId(undefined);
      setError(null);
      setStartFailure(null);
      setQuote(null);
      setLastQuote(null);
    },
    requestQuote,
    isQuoting,
    quote,
    confirmQuote,
    clearQuote,
    lastQuote,
    adoptJob,
    startFailure,
    jobId,
    pendingAcceptance,
    checkPendingAcceptance,
    retryPendingAcceptance,
  };
}
