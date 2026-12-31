/**
 * UX-3B.2-B: the authenticated AppShell's observer for generation jobs this session ALREADY KNOWS about.
 *
 * Why it exists: a job's polling belongs to an OBSERVER (TanStack Query schedules `refetchInterval` per observer; a cached query with no
 * observer is never refreshed). The panel that starts a job owns the only observer, so navigating away stopped all polling and the job's
 * settlement (charge / release) was never seen. AppShell outlives every route under it, so this hook keeps following the registered ids and,
 * when one reaches a terminal status, runs the shared financial settlement.
 *
 * What it is NOT: it never discovers jobs (ids come only from `registerKnownJob`, called by `useStartGeneration` after a start response or a
 * validated adoption), it never recovers jobs after a full page reload, and it never calls a panel's `onSucceeded` or touches any content
 * query. It reads the existing `["generation-job", id]` cache entry through the shared `generationJobQueryOptions`.
 *
 * Statuses: queued / running are polled at the panel cadence (the shell yields to a mounted panel that polls them). `cancel_requested` and
 * `paused_for_credits` are NOT settled (credits are still reserved), so they stay registered and are polled at a slower cadence EVEN
 * WHILE a panel is mounted, because the panel does not poll them. succeeded / failed / failed_validation / cancelled are settled:
 * the refresh is scheduled first and the job then leaves the registry, which stops polling it.
 *
 * Failures (documented request bounds): see POLL FAILURES below.
 */
import { useCallback, useEffect, useReducer, useRef, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError } from "@/lib/api-client";
import { generationJobQueryOptions, POLL_INTERVAL_MS } from "@/hooks/useGeneration";
import {
  beginFinancialSession,
  getKnownJobs,
  isKnownJob,
  isKnownJobSuspended,
  HELD_JOB_POLL_MS,
  isHeldJobStatus,
  isTerminalJobStatus,
  recordKnownJobPollFailure,
  recordKnownJobPollSuccess,
  refreshWorkspaceFinancials,
  rejectKnownJob,
  resumeSuspendedJobs,
  resumeUnresolvedFinancials,
  settleTerminalJob,
  subscribeKnownJobs,
} from "@/hooks/financialSync";

/** Cadence after a failed poll (one failed poll already includes TanStack's own single retry). */
export const KNOWN_JOB_FAILURE_POLL_MS = 5000;
/** Cadence for a registered job whose status is neither active nor settled (`cancel_requested`, `paused_for_credits`). */
export const KNOWN_JOB_UNSETTLED_POLL_MS = 5000;

/** The only parts of a TanStack `Query` the interval reads (structural, so a real `Query` is assignable). */
interface ObservedJobQuery {
  state: { data?: { job: { status: string } }; error: unknown };
  getObserversCount(): number;
}

/**
 * Interval of ONE shell observer.
 *
 * - The shell YIELDS only while another observer (the panel) is actually polling this job, i.e. while the job is `queued` or `running`
 *   (the only statuses `useGenerationJob` polls), so the two never add up to double traffic. When the panel unmounts, the observer-change
 *   subscription in the hook re-evaluates this and the shell takes over. For any status the panel does NOT poll (no data yet, or an
 *   unsettled `cancel_requested` / `paused_for_credits`) the shell keeps polling at its own cadence even while a panel is mounted, so
 *   a financially unsettled job can never end up with no poller at all. The interval is re-evaluated by TanStack after every query update,
 *   so a status change under a mounted panel switches the shell between yielding and polling.
 * - POLL FAILURES: with a failed last poll the cadence is KNOWN_JOB_FAILURE_POLL_MS; after MAX_CONSECUTIVE_POLL_FAILURES consecutive
 *   failed polls the observation is SUSPENDED (interval false, id kept, never marked settled) until a recovery trigger fires.
 */
function shellRefetchInterval(query: ObservedJobQuery, queryClient: QueryClient, jobId: string): number | false {
  const status = query.state.data?.job.status;
  if (isTerminalJobStatus(status)) return false;
  if (!isKnownJob(queryClient, jobId) || isKnownJobSuspended(queryClient, jobId)) return false;
  const panelPolls = status === "queued" || status === "running";
  if (panelPolls && query.getObserversCount() > 1) return false;
  if (query.state.error) return KNOWN_JOB_FAILURE_POLL_MS;
  if (isHeldJobStatus(status)) return HELD_JOB_POLL_MS; // Fix2B: a held generation is re-read slowly (an operator resolution is the only thing that changes it)
  if (status === undefined || status === "queued" || status === "running") return POLL_INTERVAL_MS;
  return KNOWN_JOB_UNSETTLED_POLL_MS;
}

export function useKnownJobSettlement(userId: string | undefined): void {
  const queryClient = useQueryClient();
  const { pathname } = useLocation();
  const [observerRevision, bumpObserverRevision] = useReducer((n: number) => n + 1, 0);

  // SESSION (UX-3B.2-D): identified DURING RENDER, so it is in place before any child (rendered after this hook's component) can capture a
  // token or register a job. It is idempotent (React StrictMode renders twice), a continuation for the same user, a new session for another
  // user, and deliberately NOT ended on unmount: an AppShell remount within one authenticated session keeps the known jobs. The session
  // ends on logout, on confirmed loss of authentication (both in auth-context.tsx) or when another user is identified here.
  beginFinancialSession(queryClient, userId);

  const subscribe = useCallback((listener: () => void) => subscribeKnownJobs(queryClient, listener), [queryClient]);
  const getSnapshot = useCallback(() => getKnownJobs(queryClient), [queryClient]);
  const known = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Re-evaluate the intervals when a PANEL starts or stops observing a job (the shell yields to it / takes over from it).
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if ((event.type === "observerAdded" || event.type === "observerRemoved") && event.query.queryKey[0] === "generation-job") {
          bumpObserverRevision();
        }
      }),
    [queryClient],
  );

  const results = useQueries({
    queries: known.map((job) => ({
      ...generationJobQueryOptions(job.id),
      refetchInterval: (query: ObservedJobQuery) => shellRefetchInterval(query, queryClient, job.id),
    })),
  });

  // Per-job last-seen update stamps, so each success / failure is counted once however often this component re-renders.
  const seen = useRef(new Map<string, { data: number; error: number }>());
  const signature = results.map((r, i) => `${known[i]?.id}:${r.data?.job.status ?? ""}:${r.dataUpdatedAt}:${r.errorUpdatedAt}`).join("|");
  void observerRevision; // a re-render trigger only (see above); intentionally read so the options above are recomputed

  useEffect(() => {
    const live = new Set<string>();
    results.forEach((result, index) => {
      const id = known[index]?.id;
      if (!id) return;
      // A result of a job that has left the registry since this render (settled by a panel, rejected, or the session ended) belongs to
      // work that is already done or no longer ours: it must not settle, count or refresh anything.
      if (!isKnownJob(queryClient, id)) return;
      live.add(id);
      const last = seen.current.get(id) ?? { data: 0, error: 0 };

      // 1. Terminal first: settle (refresh scheduled, THEN unregister). Never invokes a result callback.
      if (isTerminalJobStatus(result.data?.job.status)) {
        settleTerminalJob(queryClient, id);
        seen.current.delete(id);
        return;
      }

      if (result.dataUpdatedAt > last.data) {
        last.data = result.dataUpdatedAt;
        recordKnownJobPollSuccess(queryClient, id);
      }
      if (result.isError && result.errorUpdatedAt > last.error) {
        last.error = result.errorUpdatedAt;
        const error = result.error;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          // Not authorized for this job (session ended or foreign id): stop following it and remember the refusal, so a stale effect
          // cannot register it again. Nothing is refreshed on its behalf.
          rejectKnownJob(queryClient, id);
        } else if (error instanceof ApiError && error.status === 404) {
          // Confirmed: the server has no such job. Nothing can settle later; one best-effort refresh, then stop.
          void refreshWorkspaceFinancials(queryClient);
          rejectKnownJob(queryClient, id);
        } else {
          // Network failure, 5xx or anything unclassified: transient. Counted; suspended after MAX_CONSECUTIVE_POLL_FAILURES.
          recordKnownJobPollFailure(queryClient, id);
        }
      }
      seen.current.set(id, last);
    });
    for (const id of Array.from(seen.current.keys())) if (!live.has(id)) seen.current.delete(id);
    // `results` is read through `signature` on purpose: it changes exactly when a status or an update stamp changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, queryClient]);

  // RECOVERY TRIGGERS: the network came back, the tab became visible again, or the user navigated. They re-enable suspended job
  // observations AND start one new bounded episode for every unresolved financial reconciliation (a failed balance/history read).
  useEffect(() => {
    const recover = () => {
      for (const id of resumeSuspendedJobs(queryClient)) {
        void queryClient.refetchQueries({ queryKey: generationJobQueryOptions(id).queryKey, exact: true });
      }
      resumeUnresolvedFinancials(queryClient);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") recover();
    };
    window.addEventListener("online", recover);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("online", recover);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [queryClient]);

  useEffect(() => {
    for (const id of resumeSuspendedJobs(queryClient)) {
      void queryClient.refetchQueries({ queryKey: generationJobQueryOptions(id).queryKey, exact: true });
    }
    resumeUnresolvedFinancials(queryClient);
  }, [pathname, queryClient]);
}
