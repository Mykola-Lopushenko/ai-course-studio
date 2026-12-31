/**
 * UX-3B.2-B / UX-3B.2-D: frontend synchronization of the AUTHORITATIVE credit balance and billing history with generation lifecycle events.
 *
 * Nothing here computes credits. The backend stays the only financial source of truth: every function below only ever marks the two
 * existing queries (`workspaceBalanceKey`, `creditHistoryKey`) stale so that the next read comes from `GET /api/billing/balance` and
 * `GET /api/billing/ledger`. Failures of that refresh are swallowed on purpose: a failed refresh must never turn a started or settled
 * generation into a failed one.
 *
 * Three distinct concerns live in this module (the names keep them apart):
 *
 *  1. GENERAL REFRESH     `refreshWorkspaceFinancials`  - "something financial may have changed": coalesced, sequenced, not deduplicated.
 *  2. EVENT RECONCILIATION `reconcileJobReserved` / `settleTerminalJob` / `reconcileAmbiguousStart` - one named financial event of one
 *     job (or of an unknown job), deduplicated PER EVENT so that one event can never suppress another.
 *  3. KNOWN-JOB REGISTRY  `registerKnownJob` & co. - the ids this authenticated session already knows are in flight, so the AppShell
 *     observer can keep following them after the panel that started them unmounted.
 *
 * SESSION (UX-3B.2-D). The state is kept per QueryClient AND per AUTHENTICATED SESSION, never per component lifetime. A session is one
 * continuous authentication of one user:
 *   - it BEGINS when a user id is first identified (`beginFinancialSession`, called during render by the shell hook, so it happens before any
 *     child can register a job) and CONTINUES, with its registry intact, while the same user stays identified - an AppShell unmount/remount
 *     in between changes nothing;
 *   - it ENDS on a successful logout (`endFinancialSession`), on a confirmed loss of authentication (`endFinancialSessionIfAuthenticated`)
 *     or when another user is identified (`beginFinancialSession` with a different id). A failed logout ends nothing.
 * Ending a session bumps an `epoch`. Every asynchronous entry point captures the epoch BEFORE it awaits (`captureFinancialSession`) and
 * passes it back as a `token`; every deferred piece of work (queued pass, reconciliation loop) captures the epoch it was created in. Work
 * belonging to an older epoch does nothing. The QueryClient is a module singleton that outlives a login, and `queryClient.clear()` does not
 * reach this module's state, so the epoch - not the QueryClient lifetime and not a page redirect - is what isolates one session from the next.
 *
 * FAILED REFRESH (UX-3B.2-D). Per financial query key a small LEDGER separates "a transition was OBSERVED" (`revision`) from "an
 * authoritative read that started after it SUCCEEDED" (`confirmed`). A failed attempt never advances `confirmed`, so the obligation stays
 * UNRESOLVED. Bounds: at most MAX_RECONCILE_ATTEMPTS automatic attempts per key per episode (an episode starts with a new transition or a
 * recovery trigger); each attempt is one refetch of the ACTIVE query, which TanStack may itself retry once (global `retry: 1`), i.e. at most
 * 2 HTTP requests per attempt and 4 per key per episode. After that the obligation waits, with no timer and no polling, for the next
 * transition or for `resumeUnresolvedFinancials` (the shell calls it on reconnect, tab becoming visible and navigation). A failed network
 * request can never guarantee immediate financial freshness: until a read succeeds the UI keeps the last real value it has.
 */
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { ApiError } from "@/lib/api-client";
import { creditHistoryKey, workspaceBalanceKey } from "@/hooks/useBilling";

// ---------------------------------------------------------------------------------------------------------------------------------
// Status helpers
// ---------------------------------------------------------------------------------------------------------------------------------

export type TerminalJobStatus = "succeeded" | "failed" | "failed_validation" | "cancelled";

/**
 * Financially settled statuses. `cancel_requested` and `paused_for_credits` exist in the wire enum but are NOT settled: the reservation is
 * still held, so a job in either status stays observed. (The current backend never emits them for the stages served here; they are kept
 * forward-compatible rather than guessed at.)
 * Fix2B (D46): `operator_hold` is likewise NOT settled and NOT terminal. The reservation stays reserved until a controlled operator resolution turns the job into `failed_validation`
 * (which IS settled and then refreshes the balance through the normal terminal path), so a held job must never be classified as settled, succeeded or failed.
 */
export function isTerminalJobStatus(status: unknown): status is TerminalJobStatus {
  return status === "succeeded" || status === "failed" || status === "failed_validation" || status === "cancelled";
}

/** Fix2B (D46): a held generation is observed, but at a slow cadence (it changes only when an operator resolves it), never at the active-generation cadence. */
export const HELD_JOB_POLL_MS = 30_000;
export const isHeldJobStatus = (status: unknown): status is "operator_hold" => status === "operator_hold";

// ---------------------------------------------------------------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * There is deliberately NO limit on the number of known jobs: an unresolved job is never refused or evicted. A job leaves the registry only
 * when it is settled (terminal), permanently rejected (401/403/404) or when the session ends. Each registered job costs one cache entry and,
 * while nobody else observes it and it is not suspended, one status poll per cadence tick.
 */
/** Most remembered per-event deduplication keys (oldest evicted first; an evicted key can at worst cause one extra, harmless refresh). */
export const MAX_REMEMBERED_EVENTS = 200;
/** Most remembered permanently rejected job ids (oldest evicted first; an evicted id is simply rejected again by its next poll). */
export const MAX_REMEMBERED_REJECTIONS = 200;
/** Consecutive failed polls of one known job after which its observation is SUSPENDED (identity kept, see `resumeSuspendedJobs`). */
export const MAX_CONSECUTIVE_POLL_FAILURES = 5;
/** Automatic reconciliation attempts per financial key per episode (see the module comment for the resulting request bound). */
export const MAX_RECONCILE_ATTEMPTS = 2;
const MAX_JOB_ID_LENGTH = 200;

/** A job id the registry can accept: a non-empty string of a sane length. */
export function isUsableJobId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_JOB_ID_LENGTH;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Per-QueryClient, per-session state
// ---------------------------------------------------------------------------------------------------------------------------------

export interface KnownJobView {
  readonly id: string;
  /** True once repeated transient poll failures stopped the observation. The job is still unresolved, never "settled". */
  readonly suspended: boolean;
}

interface KnownJobEntry {
  failures: number;
  suspended: boolean;
}

/** One financial query key's reconciliation bookkeeping. `confirmed < revision` means a transition is still unreconciled. */
interface KeyLedger {
  key: QueryKey;
  /** Counts observed financial transitions. */
  revision: number;
  /** The highest `revision` an authoritative read has confirmed (the read started after that transition and succeeded). */
  confirmed: number;
  /** Failed attempts of the current episode. */
  attempts: number;
  /** Reconciliation loops currently running for this key. */
  loops: number;
  /** The shared follow-up of an INITIAL request that was in flight when a transition happened (it starts after that request settles). */
  waiting: Promise<void> | null;
}

interface SyncState {
  epoch: number;
  userId: string | undefined;
  jobs: Map<string, KnownJobEntry>;
  snapshot: readonly KnownJobView[];
  listeners: Set<() => void>;
  events: Set<string>;
  /** Jobs the server permanently refused (401/403/404): never registered again by a stale effect. */
  rejected: Set<string>;
  ledgers: Map<string, KeyLedger>;
  /** The microtask-coalesced general refresh, if one is scheduled. */
  scheduled: Promise<void> | null;
}

const states = new WeakMap<QueryClient, SyncState>();

function stateOf(queryClient: QueryClient): SyncState {
  let state = states.get(queryClient);
  if (!state) {
    state = {
      epoch: 0,
      userId: undefined,
      jobs: new Map(),
      snapshot: [],
      listeners: new Set(),
      events: new Set(),
      rejected: new Set(),
      ledgers: new Map(),
      scheduled: null,
    };
    states.set(queryClient, state);
  }
  return state;
}

function notify(state: SyncState): void {
  for (const listener of Array.from(state.listeners)) listener();
}

function publish(state: SyncState): void {
  state.snapshot = Array.from(state.jobs, ([id, entry]) => ({ id, suspended: entry.suspended }));
  notify(state);
}

/**
 * Drops everything that belongs to the current session and invalidates every token / deferred piece of work created in it. With
 * `deferNotify` the subscribers are told in a microtask: that variant runs during a React render, where notifying a store subscriber
 * synchronously would update another component while rendering.
 */
function resetState(state: SyncState, deferNotify: boolean): void {
  state.epoch += 1;
  state.jobs.clear();
  state.events.clear();
  state.rejected.clear();
  state.ledgers.clear();
  state.scheduled = null;
  state.snapshot = [];
  if (deferNotify) queueMicrotask(() => notify(state));
  else notify(state);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * Identifies the authenticated user of the current session. Idempotent and safe to call during render (React StrictMode renders twice):
 *  - no user id: nothing changes (loading or unknown is not a session event);
 *  - the same user as the current session: nothing changes (the session CONTINUES, e.g. across an AppShell remount);
 *  - no session yet: the session begins and keeps the epoch it already has, so tokens captured by children rendered after this call stay valid;
 *  - a DIFFERENT user: the previous session ends (registry, deduplication, ledgers dropped; every older token stale) and a new one begins.
 */
export function beginFinancialSession(queryClient: QueryClient, userId: string | undefined): void {
  if (!userId) return;
  const state = stateOf(queryClient);
  if (state.userId === userId) return;
  if (state.userId !== undefined) resetState(state, true);
  state.userId = userId;
}

/** Ends the session unconditionally (successful logout): same cleanup, and every deferred piece of work created earlier becomes a no-op. */
export function endFinancialSession(queryClient: QueryClient): void {
  const state = stateOf(queryClient);
  resetState(state, false);
  state.userId = undefined;
}

/** Ends the session only if one is active: the reaction to a CONFIRMED loss of authentication (idempotent, never double-counts a logout). */
export function endFinancialSessionIfAuthenticated(queryClient: QueryClient): void {
  if (stateOf(queryClient).userId !== undefined) endFinancialSession(queryClient);
}

/** The token a caller captures BEFORE it awaits something, so its continuation can be recognised as belonging to an ended session. */
export function captureFinancialSession(queryClient: QueryClient): number {
  return stateOf(queryClient).epoch;
}

const isCurrent = (state: SyncState, token: number | undefined): boolean => token === undefined || token === state.epoch;

/** Whether a captured token still belongs to the current session. */
export function isCurrentFinancialSession(queryClient: QueryClient, token: number | undefined): boolean {
  return isCurrent(stateOf(queryClient), token);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Known-job registry
// ---------------------------------------------------------------------------------------------------------------------------------

export function subscribeKnownJobs(queryClient: QueryClient, listener: () => void): () => void {
  const state = stateOf(queryClient);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/** Stable between changes (a new array only when the registry changed), as `useSyncExternalStore` requires. */
export function getKnownJobs(queryClient: QueryClient): readonly KnownJobView[] {
  return stateOf(queryClient).snapshot;
}

export function isKnownJob(queryClient: QueryClient, jobId: string): boolean {
  return stateOf(queryClient).jobs.has(jobId);
}

export function isKnownJobSuspended(queryClient: QueryClient, jobId: string): boolean {
  return stateOf(queryClient).jobs.get(jobId)?.suspended === true;
}

/**
 * Registers a job id this session knows to be in flight (its start response, or a validated adoption). Idempotent per id and UNBOUNDED
 * (see the bounds comment). A no-op for an invalid id, for a job the server already permanently rejected in this session, and for a caller
 * whose session has ended. Returns whether a NEW registration was made.
 */
export function registerKnownJob(queryClient: QueryClient, jobId: unknown, token?: number): boolean {
  const state = stateOf(queryClient);
  if (!isCurrent(state, token)) return false;
  if (!isUsableJobId(jobId)) return false;
  if (state.jobs.has(jobId) || state.rejected.has(jobId)) return false;
  state.jobs.set(jobId, { failures: 0, suspended: false });
  publish(state);
  return true;
}

export function unregisterKnownJob(queryClient: QueryClient, jobId: string): void {
  const state = stateOf(queryClient);
  if (state.jobs.delete(jobId)) publish(state);
}

/** The server permanently refused this job (401/403/404): stop following it AND remember that, so a stale effect cannot register it again. */
export function rejectKnownJob(queryClient: QueryClient, jobId: string): void {
  const state = stateOf(queryClient);
  state.rejected.add(jobId);
  if (state.rejected.size > MAX_REMEMBERED_REJECTIONS) {
    const oldest = state.rejected.values().next().value;
    if (oldest !== undefined) state.rejected.delete(oldest);
  }
  unregisterKnownJob(queryClient, jobId);
}

/** One successful poll: clears the consecutive-failure count. */
export function recordKnownJobPollSuccess(queryClient: QueryClient, jobId: string): void {
  const entry = stateOf(queryClient).jobs.get(jobId);
  if (entry) entry.failures = 0;
}

/** One failed poll (after TanStack's own retry). Returns true when this failure suspended the observation. */
export function recordKnownJobPollFailure(queryClient: QueryClient, jobId: string): boolean {
  const state = stateOf(queryClient);
  const entry = state.jobs.get(jobId);
  if (!entry || entry.suspended) return false;
  entry.failures += 1;
  if (entry.failures < MAX_CONSECUTIVE_POLL_FAILURES) return false;
  entry.suspended = true;
  publish(state);
  return true;
}

/** The recovery trigger: re-enables every suspended observation (called on reconnect, tab becoming visible, route change). */
export function resumeSuspendedJobs(queryClient: QueryClient): string[] {
  const state = stateOf(queryClient);
  const resumed: string[] = [];
  for (const [id, entry] of state.jobs) {
    if (!entry.suspended) continue;
    entry.suspended = false;
    entry.failures = 0;
    resumed.push(id);
  }
  if (resumed.length > 0) publish(state);
  return resumed;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// General refresh (sequenced, coalesced, with a per-key reconciliation ledger)
// ---------------------------------------------------------------------------------------------------------------------------------

const FINANCIAL_KEYS: readonly QueryKey[] = [workspaceBalanceKey, creditHistoryKey];
const noop = (): void => undefined;

/**
 * ONE authoritative reconciliation attempt for one financial key. Returns true when every ACTIVE query of the key now holds data that was
 * fetched after the transition, false when a read failed (the obligation stays unresolved).
 *
 * `invalidateQueries` (TanStack Query 5.103.2) marks the key stale and refetches ACTIVE observers only; with cached data a request already
 * in flight is cancelled and replaced (`cancelRefetch`), so its older result is discarded. An inactive or disabled query (collapsed
 * history, balance with no enabled consumer) is only marked stale and is NEVER fetched: the next consumer reads current data. The outcome
 * is read from the query state, because `invalidateQueries` resolves (does not reject) when a refetch fails.
 */
async function attemptReconcile(queryClient: QueryClient, key: QueryKey): Promise<boolean> {
  await queryClient.invalidateQueries({ queryKey: key }).catch(noop);

  const cache = queryClient.getQueryCache();
  for (const query of cache.findAll({ queryKey: key })) {
    if (!query.isActive()) continue;
    // A newer request (another transition replaced ours) is still running: its outcome is the one that counts.
    for (let guard = 0; guard < 3 && query.state.fetchStatus === "fetching"; guard += 1) await Promise.resolve(query.promise).catch(noop);
    if (query.state.status === "error" || query.state.isInvalidated) return false;
  }
  return true;
}

/**
 * Reconciles the transition `revision` of one key: attempts until a read succeeds, the bound is reached, a NEWER transition took over the
 * obligation (it runs its own attempts, so older loops never multiply requests) or the session ended. Never rejects.
 */
async function reconcileFrom(queryClient: QueryClient, state: SyncState, epoch: number, ledger: KeyLedger, revision: number): Promise<void> {
  ledger.loops += 1;
  try {
    while (state.epoch === epoch) {
      const ok = await attemptReconcile(queryClient, ledger.key);
      if (state.epoch !== epoch) return;
      if (ok) {
        ledger.confirmed = Math.max(ledger.confirmed, revision);
        ledger.attempts = 0;
        return;
      }
      if (ledger.revision !== revision) return; // a newer transition owns the obligation now
      ledger.attempts += 1;
      if (ledger.attempts >= MAX_RECONCILE_ATTEMPTS) return; // unresolved: waits for a transition or a recovery trigger
    }
  } catch {
    /* a failed financial refresh never surfaces */
  } finally {
    ledger.loops -= 1;
  }
}

const hasInitialRequestInFlight = (queryClient: QueryClient, key: QueryKey): boolean =>
  queryClient.getQueryCache().findAll({ queryKey: key }).some((query) => query.state.fetchStatus === "fetching" && query.state.data === undefined);

/**
 * A financial transition of one key was OBSERVED: record it (`revision`), then reconcile.
 *
 *  - Normal case: reconcile immediately (a request already in flight is cancelled and replaced, so a later transition always ends with a
 *    request issued after it).
 *  - An INITIAL request (no cached data) is already in flight: it cannot be cancelled, it predates the transition, and whether it succeeds
 *    (a stale value; `successState` would also reset `isInvalidated`, silently absorbing an invalidation) or FAILS (nothing was delivered),
 *    the transition still needs a post-transition read. So its settlement is awaited and ONE follow-up reconciliation then runs for every
 *    transition that arrived meanwhile (they share it); it never triggers another follow-up.
 */
function noteTransition(queryClient: QueryClient, state: SyncState, epoch: number, key: QueryKey): Promise<void> {
  const hash = JSON.stringify(key);
  let ledger = state.ledgers.get(hash);
  if (!ledger) {
    ledger = { key, revision: 0, confirmed: 0, attempts: 0, loops: 0, waiting: null };
    state.ledgers.set(hash, ledger);
  }
  const current = ledger;
  current.revision += 1;
  current.attempts = 0;
  if (current.waiting) return current.waiting;
  if (!hasInitialRequestInFlight(queryClient, key)) return reconcileFrom(queryClient, state, epoch, current, current.revision);

  const initial = queryClient.getQueryCache().findAll({ queryKey: key }).filter((query) => query.state.fetchStatus === "fetching" && query.state.data === undefined);
  // `waiting` is the identity the cleanup below compares against. It is assigned right after `followUp()` has started and is only READ after
  // that body's first `await` (a later microtask), so it is always assigned by then. It is declared `let ... | undefined` and the body is a
  // named function, not an immediately-invoked one, so TypeScript's flow analysis does not treat the reads as executing inside the initializer.
  // eslint-disable-next-line prefer-const -- followUp() closes over it before the assignment
  let waiting: Promise<void> | undefined;
  const followUp = async (): Promise<void> => {
    try {
      await Promise.all(initial.map((query) => Promise.resolve(query.promise).catch(noop)));
      if (state.epoch !== epoch) return;
      if (current.waiting === waiting) current.waiting = null;
      await reconcileFrom(queryClient, state, epoch, current, current.revision);
    } catch {
      /* a failed financial refresh never surfaces */
    } finally {
      if (current.waiting === waiting) current.waiting = null;
    }
  };
  waiting = followUp();
  current.waiting = waiting;
  return waiting;
}

/**
 * General financial refresh. Calls made in the same tick share one pass; a call made after the pass started schedules the next one, so a
 * later transition is never dropped. The returned promise never rejects. Does nothing for a caller whose session has ended.
 */
export function refreshWorkspaceFinancials(queryClient: QueryClient, token?: number): Promise<void> {
  const state = stateOf(queryClient);
  if (!isCurrent(state, token)) return Promise.resolve();
  if (state.scheduled) return state.scheduled;
  const epoch = state.epoch;
  const pass: Promise<void> = Promise.resolve().then(async () => {
    if (state.scheduled === pass) state.scheduled = null;
    if (state.epoch !== epoch) return;
    try {
      await Promise.all(FINANCIAL_KEYS.map((key) => noteTransition(queryClient, state, epoch, key)));
    } catch {
      /* swallowed: see the module comment */
    }
  });
  state.scheduled = pass;
  return pass;
}

const isUnresolved = (ledger: KeyLedger): boolean => ledger.loops === 0 && !ledger.waiting && ledger.confirmed < ledger.revision;

/** The keys (as `JSON.stringify` of the query key) whose latest observed transition is not yet confirmed and has no attempt running. */
export function getUnresolvedFinancialKeys(queryClient: QueryClient): string[] {
  const unresolved: string[] = [];
  for (const [hash, ledger] of stateOf(queryClient).ledgers) if (isUnresolved(ledger)) unresolved.push(hash);
  return unresolved;
}

/**
 * The recovery trigger for unresolved reconciliations (reconnect, tab visible, navigation): starts ONE new bounded episode for each
 * unresolved key. Nothing happens - no request, no timer - when nothing is unresolved. Returns whether an episode was started.
 */
export function resumeUnresolvedFinancials(queryClient: QueryClient, token?: number): boolean {
  const state = stateOf(queryClient);
  if (!isCurrent(state, token)) return false;
  let started = false;
  for (const ledger of state.ledgers.values()) {
    if (!isUnresolved(ledger)) continue;
    ledger.attempts = 0;
    void reconcileFrom(queryClient, state, state.epoch, ledger, ledger.revision);
    started = true;
  }
  return started;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Event-aware reconciliation
// ---------------------------------------------------------------------------------------------------------------------------------

type JobFinancialEvent = "reserved" | "terminal";

/** True the FIRST time this session sees (event, job). Different events of the same job never share a key. Bounded. */
function firstOccurrence(state: SyncState, event: JobFinancialEvent, jobId: string): boolean {
  const key = `${event}:${jobId}`;
  if (state.events.has(key)) return false;
  state.events.add(key);
  if (state.events.size > MAX_REMEMBERED_EVENTS) {
    const oldest = state.events.values().next().value;
    if (oldest !== undefined) state.events.delete(oldest);
  }
  return true;
}

/**
 * Event "reserved": the job exists, so the backend moved credits from available to reserved. Runs for a successful start, an idempotent
 * replay and the first ACTIVE observation of an adopted job - once per job id per session. NEVER suppresses the terminal event.
 * Eviction of an old key can only cause one extra refresh, never suppress a required one.
 */
export function reconcileJobReserved(queryClient: QueryClient, jobId: string, token?: number): boolean {
  const state = stateOf(queryClient);
  if (!isCurrent(state, token) || !firstOccurrence(state, "reserved", jobId)) return false;
  void refreshWorkspaceFinancials(queryClient, token);
  return true;
}

/**
 * Event "terminal": the job reached a financially settled status (charge/release committed with it). Once per job id per session, whoever
 * observes it first (a panel or the AppShell observer). The transition is RECORDED in the ledger (and therefore stays an unresolved
 * obligation if the read fails) BEFORE the job leaves the registry, so a terminal transition can never be lost by removing the observation
 * first. NEVER invokes a panel's result callback.
 */
export function settleTerminalJob(queryClient: QueryClient, jobId: string, token?: number): boolean {
  const state = stateOf(queryClient);
  if (!isCurrent(state, token)) return false;
  const first = firstOccurrence(state, "terminal", jobId);
  if (first) void refreshWorkspaceFinancials(queryClient, token);
  unregisterKnownJob(queryClient, jobId);
  return first;
}

/** Event "ambiguous start": a start attempt whose financial outcome is unknown and has no job id. Best effort: one refresh, nothing more. */
export function reconcileAmbiguousStart(queryClient: QueryClient, token?: number): void {
  void refreshWorkspaceFinancials(queryClient, token);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Start-failure classification
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * Backend `SLIDE_PLAN_PUBLIC_ERRORS.UNAVAILABLE` (slidePlanAvailability.gate.ts): thrown by `assertSlidePlanProductionAvailable()` BEFORE any
 * write, lock or reservation (slidePlanGeneration.ts step 1b), so a response carrying this code proves nothing was reserved. An arbitrary
 * proxy or server 503 carries no such code and is treated as ambiguous.
 */
export const SLIDE_PLAN_UNAVAILABLE_CODE = "SLIDE_PLAN_UNAVAILABLE";

/**
 * Whether a failed JOB-CREATION request (never a quote request) leaves the financial outcome possibly different from what is displayed.
 *
 *  - 402: the reservation transaction rolled back; the displayed balance may simply be stale -> refresh.
 *  - 409 WITHOUT a code: "This quote has already been used to create a job" - a job exists for the quote (an earlier, possibly ambiguous
 *    attempt committed) -> refresh. A CODED 409 (SCRIPT_CHANGED, ACTIVE_JOB_EXISTS) is a deterministic pre-reservation refusal; ACTIVE_JOB_EXISTS is
 *    reconciled through adoption of the existing job instead.
 *  - 503 SLIDE_PLAN_UNAVAILABLE: verified pre-reservation -> no refresh. Any other 5xx: ambiguous -> refresh.
 *  - 4xx otherwise (400 invalid/expired quote, 404, 401, 403): refused before the reservation -> no refresh.
 *  - Anything that is not an ApiError (network failure, timeout, a 2xx whose body cannot be read): ambiguous -> refresh.
 */
export function startFailureNeedsReconciliation(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (error.status === 402) return true;
  if (error.status === 409) return error.code === null;
  if (error.status === 503 && error.code === SLIDE_PLAN_UNAVAILABLE_CODE) return false;
  return error.status >= 500;
}
