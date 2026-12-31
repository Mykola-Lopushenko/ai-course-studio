/**
 * UX-3B.2-B: unit tests for hooks/financialSync.ts. No React and no network: real TanStack `QueryObserver`s over controlled, deferred
 * query functions, so every in-flight / stale-result race is driven explicitly instead of by timing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { ApiError } from "@/lib/api-client";
import { creditHistoryKey, workspaceBalanceKey } from "@/hooks/useBilling";
import {
  MAX_CONSECUTIVE_POLL_FAILURES,
  MAX_RECONCILE_ATTEMPTS,
  MAX_REMEMBERED_REJECTIONS,
  beginFinancialSession,
  captureFinancialSession,
  endFinancialSession,
  endFinancialSessionIfAuthenticated,
  getKnownJobs,
  getUnresolvedFinancialKeys,
  isCurrentFinancialSession,
  isKnownJob,
  isKnownJobSuspended,
  isTerminalJobStatus,
  isUsableJobId,
  reconcileAmbiguousStart,
  reconcileJobReserved,
  recordKnownJobPollFailure,
  recordKnownJobPollSuccess,
  refreshWorkspaceFinancials,
  registerKnownJob,
  rejectKnownJob,
  resumeSuspendedJobs,
  resumeUnresolvedFinancials,
  settleTerminalJob,
  startFailureNeedsReconciliation,
  subscribeKnownJobs,
  unregisterKnownJob,
} from "@/hooks/financialSync";

type Balance = { balance: { availableCredits: number; reservedCredits: number } };
const balanceOf = (availableCredits: number, reservedCredits = 0): Balance => ({ balance: { availableCredits, reservedCredits } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
type Deferred<T> = ReturnType<typeof deferred<T>>;

/** Polls an assertion until it holds (bounded), for state reached through TanStack's own scheduling. */
const vi_waitFor = (assertion: () => void) => vi.waitFor(assertion, { timeout: 2000, interval: 5 });

/** One macrotask: lets every already-queued microtask (the coalesced refresh pass included) run. Not a delay. */
const yieldToQueue = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

let queryClient: QueryClient;
const unsubscribers: Array<() => void> = [];

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(() => {
  while (unsubscribers.length) unsubscribers.pop()?.();
  endFinancialSession(queryClient);
  queryClient.clear();
});

/** An ACTIVE observer whose every request is a controllable deferred promise. */
function observeDeferred<T>(key: readonly unknown[], seed?: T) {
  const calls: Array<Deferred<T>> = [];
  if (seed !== undefined) queryClient.setQueryData(key, seed);
  const observer = new QueryObserver<T>(queryClient, {
    queryKey: key,
    queryFn: () => {
      const call = deferred<T>();
      calls.push(call);
      return call.promise;
    },
    staleTime: 10_000,
  });
  unsubscribers.push(observer.subscribe(() => undefined));
  return { calls, observer };
}

/** An ACTIVE observer whose requests resolve immediately; only the number of requests is of interest. */
function observeCounting(key: readonly unknown[], seed: unknown) {
  const counter = { requests: 0 };
  queryClient.setQueryData(key, seed);
  const observer = new QueryObserver(queryClient, {
    queryKey: key,
    queryFn: async () => {
      counter.requests += 1;
      return seed;
    },
    staleTime: 10_000,
  });
  unsubscribers.push(observer.subscribe(() => undefined));
  return counter;
}

describe("isTerminalJobStatus", () => {
  it.each(["succeeded", "failed", "failed_validation", "cancelled"])("treats %s as financially settled", (status) => {
    expect(isTerminalJobStatus(status)).toBe(true);
  });
  it.each(["queued", "running", "cancel_requested", "paused_for_credits", undefined, 7])("does not treat %s as settled", (status) => {
    expect(isTerminalJobStatus(status)).toBe(false);
  });
});

describe("startFailureNeedsReconciliation (job-creation failures)", () => {
  const api = (status: number, code: string | null = null) => new ApiError(status, "message", code);
  it.each([
    ["HTTP 402 insufficient credits", api(402), true],
    ["HTTP 409 without a code (quote already used: a job exists)", api(409), true],
    ["HTTP 409 SCRIPT_CHANGED (deterministic pre-reservation refusal)", api(409, "SCRIPT_CHANGED"), false],
    ["HTTP 409 ACTIVE_JOB_EXISTS (reconciled through adoption instead)", api(409, "ACTIVE_JOB_EXISTS"), false],
    ["HTTP 503 SLIDE_PLAN_UNAVAILABLE (verified pre-reservation gate)", api(503, "SLIDE_PLAN_UNAVAILABLE"), false],
    ["HTTP 503 without the availability code (arbitrary proxy/server 503)", api(503), true],
    ["HTTP 500", api(500), true],
    ["HTTP 502", api(502), true],
    ["HTTP 400 invalid or expired quote", api(400, "INVALID_QUOTE"), false],
    ["HTTP 404", api(404), false],
    ["HTTP 401", api(401), false],
    ["HTTP 403", api(403), false],
    ["network failure (TypeError)", new TypeError("Failed to fetch"), true],
    ["timeout (DOMException)", new DOMException("timed out", "TimeoutError"), true],
    ["2xx response with an unreadable body (SyntaxError)", new SyntaxError("Unexpected end of JSON input"), true],
    ["unknown thrown value", "boom", true],
  ])("%s", (_label, error, expected) => {
    expect(startFailureNeedsReconciliation(error)).toBe(expected);
  });
});

describe("known-job registry", () => {
  it("registers a job once and reports whether the registration was new", () => {
    expect(registerKnownJob(queryClient, "job-1")).toBe(true);
    expect(registerKnownJob(queryClient, "job-1")).toBe(false);
    expect(getKnownJobs(queryClient)).toEqual([{ id: "job-1", suspended: false }]);
  });

  it("refuses an invalid job id", () => {
    for (const bad of ["", undefined, null, 5, "x".repeat(201)]) expect(registerKnownJob(queryClient, bad)).toBe(false);
    expect(getKnownJobs(queryClient)).toEqual([]);
  });

  it("keeps a stable snapshot until the registry changes and notifies subscribers once per change", () => {
    let notifications = 0;
    unsubscribers.push(subscribeKnownJobs(queryClient, () => (notifications += 1)));
    const empty = getKnownJobs(queryClient);
    expect(getKnownJobs(queryClient)).toBe(empty);
    registerKnownJob(queryClient, "job-1");
    const one = getKnownJobs(queryClient);
    expect(one).not.toBe(empty);
    expect(getKnownJobs(queryClient)).toBe(one);
    registerKnownJob(queryClient, "job-1"); // duplicate: no change, no notification
    unregisterKnownJob(queryClient, "job-1");
    unregisterKnownJob(queryClient, "job-1"); // already gone: no notification
    expect(notifications).toBe(2);
  });

  it("has no capacity limit: unresolved jobs beyond the former 50-job limit are all registered", () => {
    for (let i = 0; i < 120; i += 1) expect(registerKnownJob(queryClient, `job-${i}`)).toBe(true);
    expect(getKnownJobs(queryClient)).toHaveLength(120);
    expect(isKnownJob(queryClient, "job-0")).toBe(true);
    expect(isKnownJob(queryClient, "job-119")).toBe(true);
  });

  it("suspends a job after MAX_CONSECUTIVE_POLL_FAILURES consecutive failures, keeping its identity", () => {
    registerKnownJob(queryClient, "job-1");
    for (let i = 1; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) expect(recordKnownJobPollFailure(queryClient, "job-1")).toBe(false);
    expect(recordKnownJobPollFailure(queryClient, "job-1")).toBe(true);
    expect(isKnownJob(queryClient, "job-1")).toBe(true);
    expect(isKnownJobSuspended(queryClient, "job-1")).toBe(true);
  });

  it("a successful poll resets the consecutive-failure count", () => {
    registerKnownJob(queryClient, "job-1");
    for (let i = 1; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) recordKnownJobPollFailure(queryClient, "job-1");
    recordKnownJobPollSuccess(queryClient, "job-1");
    for (let i = 1; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) recordKnownJobPollFailure(queryClient, "job-1");
    expect(isKnownJobSuspended(queryClient, "job-1")).toBe(false);
  });

  it("resumeSuspendedJobs re-enables only suspended jobs and restarts their failure count", () => {
    registerKnownJob(queryClient, "job-1");
    registerKnownJob(queryClient, "job-2");
    for (let i = 0; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) recordKnownJobPollFailure(queryClient, "job-1");
    expect(resumeSuspendedJobs(queryClient)).toEqual(["job-1"]);
    expect(isKnownJobSuspended(queryClient, "job-1")).toBe(false);
    expect(resumeSuspendedJobs(queryClient)).toEqual([]);
  });
});

describe("session lifetime", () => {
  it("a registration made with a token from an ended session is ignored", () => {
    beginFinancialSession(queryClient, "user-1");
    const token = captureFinancialSession(queryClient);
    endFinancialSession(queryClient);
    expect(registerKnownJob(queryClient, "job-1", token)).toBe(false);
    expect(getKnownJobs(queryClient)).toEqual([]);
  });

  it("ending the session removes every registration", () => {
    beginFinancialSession(queryClient, "user-1");
    registerKnownJob(queryClient, "job-1");
    endFinancialSession(queryClient);
    expect(getKnownJobs(queryClient)).toEqual([]);
  });

  it("a new session does not inherit registrations of the previous one", () => {
    beginFinancialSession(queryClient, "user-1");
    registerKnownJob(queryClient, "job-1");
    beginFinancialSession(queryClient, "user-2");
    expect(isKnownJob(queryClient, "job-1")).toBe(false);
  });

  it("a new session does not inherit deduplication: an event already seen by the previous session is reconciled again", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    beginFinancialSession(queryClient, "user-1");
    settleTerminalJob(queryClient, "job-1");
    await yieldToQueue();
    expect(counter.requests).toBe(1);
    beginFinancialSession(queryClient, "user-2");
    settleTerminalJob(queryClient, "job-1");
    await yieldToQueue();
    expect(counter.requests).toBe(2);
  });

  it("a refresh scheduled in a session that ends before the pass runs does nothing", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    beginFinancialSession(queryClient, "user-1");
    void refreshWorkspaceFinancials(queryClient);
    endFinancialSession(queryClient);
    await yieldToQueue();
    expect(counter.requests).toBe(0);
  });

  it("a refresh carrying a stale session token does nothing", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    beginFinancialSession(queryClient, "user-1");
    const token = captureFinancialSession(queryClient);
    beginFinancialSession(queryClient, "user-2");
    reconcileAmbiguousStart(queryClient, token);
    reconcileJobReserved(queryClient, "job-1", token);
    expect(settleTerminalJob(queryClient, "job-1", token)).toBe(false);
    await yieldToQueue();
    expect(counter.requests).toBe(0);
  });
});

describe("event-aware deduplication", () => {
  it("reconciles 'reserved' once per job", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    expect(reconcileJobReserved(queryClient, "job-1")).toBe(true);
    expect(reconcileJobReserved(queryClient, "job-1")).toBe(false);
    await yieldToQueue();
    expect(counter.requests).toBe(1);
  });

  it("a 'reserved' reconciliation never suppresses the 'terminal' one of the same job", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    reconcileJobReserved(queryClient, "job-1");
    await yieldToQueue();
    expect(settleTerminalJob(queryClient, "job-1")).toBe(true);
    await yieldToQueue();
    expect(counter.requests).toBe(2);
  });

  it("settles a terminal job once however many observers report it", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    expect(settleTerminalJob(queryClient, "job-1")).toBe(true);
    expect(settleTerminalJob(queryClient, "job-1")).toBe(false);
    expect(settleTerminalJob(queryClient, "job-1")).toBe(false);
    await yieldToQueue();
    expect(counter.requests).toBe(1);
  });

  it("distinct jobs are settled independently", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    settleTerminalJob(queryClient, "job-1");
    await yieldToQueue();
    settleTerminalJob(queryClient, "job-2");
    await yieldToQueue();
    expect(counter.requests).toBe(2);
  });

  it("schedules the refresh BEFORE the job leaves the registry, so removing the observation cannot lose the transition", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    registerKnownJob(queryClient, "job-1");
    settleTerminalJob(queryClient, "job-1");
    expect(isKnownJob(queryClient, "job-1")).toBe(false); // already unregistered ...
    await yieldToQueue();
    expect(counter.requests).toBe(1); // ... and the refresh still ran
  });

  it("settling an unknown (unregistered) job still reconciles it", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    expect(settleTerminalJob(queryClient, "never-registered")).toBe(true);
    await yieldToQueue();
    expect(counter.requests).toBe(1);
  });

  it("an ambiguous start without a job id refreshes once per attempt", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    reconcileAmbiguousStart(queryClient);
    await yieldToQueue();
    expect(counter.requests).toBe(1);
  });

  it("remembers a bounded number of events (the oldest are evicted)", async () => {
    const counter = observeCounting(workspaceBalanceKey, balanceOf(100));
    for (let i = 0; i < 205; i += 1) reconcileJobReserved(queryClient, `job-${i}`);
    await yieldToQueue();
    const requestsAfterBatch = counter.requests; // one coalesced pass
    expect(requestsAfterBatch).toBe(1);
    expect(reconcileJobReserved(queryClient, "job-0")).toBe(true); // evicted: allowed again (at worst one harmless extra refresh)
    expect(reconcileJobReserved(queryClient, "job-204")).toBe(false); // recent: still deduplicated
  });
});

describe("request sequencing", () => {
  it("refetches an active balance with cached data after a transition", async () => {
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.resolve(balanceOf(60, 40));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(60, 40)));
  });

  it("calls made in the same tick share one pass (one request)", async () => {
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    void refreshWorkspaceFinancials(queryClient);
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    await yieldToQueue();
    expect(calls).toHaveLength(1);
  });

  it("initial request in flight with NO cached data: the pre-transition result is followed by exactly one authoritative follow-up", async () => {
    const { calls } = observeDeferred<Balance>(workspaceBalanceKey);
    await vi_waitFor(() => expect(calls).toHaveLength(1)); // the mount fetch is the initial request
    void refreshWorkspaceFinancials(queryClient); // a financial transition happens while it is in flight
    await yieldToQueue();
    expect(calls).toHaveLength(1); // the invalidation was NOT absorbed silently: nothing new yet, the follow-up waits for the old request

    calls[0]?.resolve(balanceOf(100)); // the initial request returns the PRE-transition value
    await vi_waitFor(() => expect(calls).toHaveLength(2)); // the follow-up reads the post-transition state
    expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(100)); // transiently the older value, never final
    calls[1]?.resolve(balanceOf(60, 40));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(60, 40)));
    await yieldToQueue();
    expect(calls).toHaveLength(2); // no self-triggering loop
  });

  it("transitions arriving while the initial request is still pending share the single follow-up", async () => {
    const { calls } = observeDeferred<Balance>(workspaceBalanceKey);
    await vi_waitFor(() => expect(calls).toHaveLength(1)); // the mount fetch is the initial request (no cached data)
    void refreshWorkspaceFinancials(queryClient);
    await yieldToQueue();
    void refreshWorkspaceFinancials(queryClient);
    await yieldToQueue();
    void refreshWorkspaceFinancials(queryClient);
    await yieldToQueue();
    calls[0]?.resolve(balanceOf(100));
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.resolve(balanceOf(55, 45));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(55, 45)));
    await yieldToQueue();
    expect(calls).toHaveLength(2);
  });

  it("a new transition during the follow-up replaces it, and the older response can never become final", async () => {
    const { calls } = observeDeferred<Balance>(workspaceBalanceKey);
    await vi_waitFor(() => expect(calls).toHaveLength(1)); // the mount fetch is the initial request (no cached data)
    void refreshWorkspaceFinancials(queryClient);
    await yieldToQueue();
    calls[0]?.resolve(balanceOf(100));
    await vi_waitFor(() => expect(calls).toHaveLength(2)); // follow-up in flight

    void refreshWorkspaceFinancials(queryClient); // a LATER transition while the follow-up runs
    await vi_waitFor(() => expect(calls).toHaveLength(3));
    calls[2]?.resolve(balanceOf(30, 0)); // the newest request answers first
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(30, 0)));
    calls[1]?.resolve(balanceOf(60, 40)); // the older request answers LATE
    await yieldToQueue();
    expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(30, 0));
    expect(calls).toHaveLength(3);
  });

  it("background refetch with cached data in flight is replaced, so its older result is discarded", async () => {
    const { calls, observer } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void observer.refetch(); // a background refetch started BEFORE the transition
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.resolve(balanceOf(20, 80));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(20, 80)));
    calls[0]?.resolve(balanceOf(70, 30)); // the pre-transition response arrives after the newer one
    await yieldToQueue();
    expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(20, 80));
  });

  it("two closely spaced transitions end with a request issued after the second one", async () => {
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.resolve(balanceOf(10, 0));
    calls[0]?.resolve(balanceOf(99, 1));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(10, 0)));
  });

  it("an initial request that FAILS still gets exactly one authoritative post-transition read", async () => {
    const { calls } = observeDeferred<Balance>(workspaceBalanceKey);
    await vi_waitFor(() => expect(calls).toHaveLength(1)); // the mount fetch is the initial request (no cached data)
    void refreshWorkspaceFinancials(queryClient);
    await yieldToQueue();
    expect(calls).toHaveLength(1); // the follow-up waits for the pre-transition request
    calls[0]?.reject(new Error("balance unavailable"));
    await vi_waitFor(() => expect(calls).toHaveLength(2)); // the failed request did NOT suppress the post-transition read
    calls[1]?.resolve(balanceOf(60, 40));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(60, 40)));
    await yieldToQueue();
    await yieldToQueue();
    expect(calls).toHaveLength(2);
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([]);
  });

  it("a session that ends while the initial request is in flight gets no follow-up", async () => {
    beginFinancialSession(queryClient, "user-1");
    const { calls } = observeDeferred<Balance>(workspaceBalanceKey);
    await vi_waitFor(() => expect(calls).toHaveLength(1)); // the mount fetch is the initial request (no cached data)
    void refreshWorkspaceFinancials(queryClient);
    await yieldToQueue();
    endFinancialSession(queryClient);
    calls[0]?.resolve(balanceOf(100));
    await yieldToQueue();
    await yieldToQueue();
    expect(calls).toHaveLength(1);
  });

  it("never fetches an inactive history query; it is only marked stale and current data is read when it is used later", async () => {
    let requests = 0;
    await queryClient.fetchQuery({
      queryKey: creditHistoryKey,
      queryFn: async () => {
        requests += 1;
        return { pages: [] };
      },
    });
    expect(requests).toBe(1);
    await refreshWorkspaceFinancials(queryClient);
    expect(requests).toBe(1);
    expect(queryClient.getQueryState(creditHistoryKey)?.isInvalidated).toBe(true);
  });

  it("refreshes an ACTIVE history query", async () => {
    const { calls } = observeDeferred(creditHistoryKey, { pages: [] });
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
  });

  it("history: an initial request in flight cannot permanently absorb the transition", async () => {
    const { calls } = observeDeferred<{ pages: string[] }>(creditHistoryKey);
    await vi_waitFor(() => expect(calls).toHaveLength(1)); // the mount fetch is the initial request (no cached data)
    void refreshWorkspaceFinancials(queryClient);
    await yieldToQueue();
    calls[0]?.resolve({ pages: ["before"] });
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.resolve({ pages: ["before", "after"] });
    await vi_waitFor(() => expect(queryClient.getQueryData(creditHistoryKey)).toEqual({ pages: ["before", "after"] }));
  });

  it("a failing refresh never rejects and never throws into the caller (after its bounded attempts)", async () => {
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    const done = refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.reject(new Error("server error"));
    await vi_waitFor(() => expect(calls).toHaveLength(2)); // the one bounded retry
    calls[1]?.reject(new Error("server error"));
    await expect(done).resolves.toBeUndefined();
    expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(100)); // the last real value is kept
  });
});

describe("known-job registry retention (UX-3B.2-D: no capacity limit)", () => {
  it("a suspended job keeps its identity and does not stop another valid job from registering", () => {
    registerKnownJob(queryClient, "job-1");
    for (let i = 0; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) recordKnownJobPollFailure(queryClient, "job-1");
    expect(isKnownJobSuspended(queryClient, "job-1")).toBe(true);
    for (let i = 2; i <= 60; i += 1) expect(registerKnownJob(queryClient, `job-${i}`)).toBe(true);
    expect(isKnownJob(queryClient, "job-1")).toBe(true);
    expect(getKnownJobs(queryClient)).toHaveLength(60);
  });

  it("settling a terminal job removes only that job; every unresolved job stays registered", () => {
    for (const id of ["job-1", "job-2", "job-3"]) registerKnownJob(queryClient, id);
    settleTerminalJob(queryClient, "job-2");
    expect(getKnownJobs(queryClient).map((job) => job.id)).toEqual(["job-1", "job-3"]);
  });

  it("a duplicate registration is refused and leaves the registry unchanged", () => {
    registerKnownJob(queryClient, "job-1");
    const before = getKnownJobs(queryClient);
    expect(registerKnownJob(queryClient, "job-1")).toBe(false);
    expect(getKnownJobs(queryClient)).toBe(before);
  });

  it("ending the session clears a large registry", () => {
    beginFinancialSession(queryClient, "user-1");
    for (let i = 0; i < 120; i += 1) registerKnownJob(queryClient, `job-${i}`);
    endFinancialSession(queryClient);
    expect(getKnownJobs(queryClient)).toEqual([]);
  });

  it("a permanently rejected job leaves the registry and a stale effect cannot register it again", () => {
    registerKnownJob(queryClient, "job-1");
    rejectKnownJob(queryClient, "job-1");
    expect(isKnownJob(queryClient, "job-1")).toBe(false);
    expect(registerKnownJob(queryClient, "job-1")).toBe(false);
    expect(registerKnownJob(queryClient, "job-2")).toBe(true); // other jobs are unaffected
  });

  it("the rejection memory is bounded and is dropped with the session", () => {
    beginFinancialSession(queryClient, "user-1");
    for (let i = 0; i < MAX_REMEMBERED_REJECTIONS + 5; i += 1) rejectKnownJob(queryClient, `bad-${i}`);
    expect(registerKnownJob(queryClient, "bad-0")).toBe(true); // evicted: simply rejected again by its next poll
    expect(registerKnownJob(queryClient, `bad-${MAX_REMEMBERED_REJECTIONS + 4}`)).toBe(false);
    endFinancialSession(queryClient);
    expect(registerKnownJob(queryClient, `bad-${MAX_REMEMBERED_REJECTIONS + 4}`)).toBe(true);
  });

  it.each([
    ["a normal id", "job-1", true],
    ["an empty string", "", false],
    ["a number", 42, false],
    ["null", null, false],
    ["undefined", undefined, false],
    ["an object", { id: "job-1" }, false],
    ["an over-long id", "x".repeat(201), false],
  ])("isUsableJobId: %s", (_label, value, expected) => {
    expect(isUsableJobId(value)).toBe(expected);
  });
});

describe("authenticated session identity (UX-3B.2-D)", () => {
  it("identifying the same user again CONTINUES the session: registry, deduplication and tokens survive", () => {
    beginFinancialSession(queryClient, "user-1");
    const token = captureFinancialSession(queryClient);
    registerKnownJob(queryClient, "job-1", token);
    reconcileJobReserved(queryClient, "job-1", token);
    beginFinancialSession(queryClient, "user-1"); // e.g. the AppShell remounted
    expect(isCurrentFinancialSession(queryClient, token)).toBe(true);
    expect(isKnownJob(queryClient, "job-1")).toBe(true);
    expect(reconcileJobReserved(queryClient, "job-1", token)).toBe(false); // still deduplicated
  });

  it("identifying no user (loading, unknown) changes nothing", () => {
    beginFinancialSession(queryClient, "user-1");
    registerKnownJob(queryClient, "job-1");
    beginFinancialSession(queryClient, undefined);
    expect(isKnownJob(queryClient, "job-1")).toBe(true);
  });

  it("the first identification adopts the current epoch, so tokens captured before it stay valid", () => {
    const early = captureFinancialSession(queryClient);
    beginFinancialSession(queryClient, "user-1");
    expect(isCurrentFinancialSession(queryClient, early)).toBe(true);
  });

  it("identifying a DIFFERENT user ends the previous session: registry cleared, older tokens stale, deduplication dropped", () => {
    beginFinancialSession(queryClient, "user-1");
    const token = captureFinancialSession(queryClient);
    registerKnownJob(queryClient, "job-1", token);
    beginFinancialSession(queryClient, "user-2");
    expect(isCurrentFinancialSession(queryClient, token)).toBe(false);
    expect(getKnownJobs(queryClient)).toEqual([]);
    expect(registerKnownJob(queryClient, "job-2", token)).toBe(false);
    expect(registerKnownJob(queryClient, "job-2", captureFinancialSession(queryClient))).toBe(true);
  });

  it("logout followed by a login of the SAME user is a NEW session (old tokens stale, nothing inherited)", () => {
    beginFinancialSession(queryClient, "user-1");
    const oldToken = captureFinancialSession(queryClient);
    registerKnownJob(queryClient, "job-1", oldToken);
    reconcileJobReserved(queryClient, "job-1", oldToken);
    endFinancialSession(queryClient); // successful logout
    beginFinancialSession(queryClient, "user-1"); // signs in again
    expect(isCurrentFinancialSession(queryClient, oldToken)).toBe(false);
    expect(getKnownJobs(queryClient)).toEqual([]);
    expect(registerKnownJob(queryClient, "job-1", oldToken)).toBe(false); // a delayed continuation of the old session
    expect(reconcileJobReserved(queryClient, "job-1")).toBe(true); // the event is new in the new session
  });

  it("endFinancialSessionIfAuthenticated ends an active session once and is a no-op without one", () => {
    const start = captureFinancialSession(queryClient);
    endFinancialSessionIfAuthenticated(queryClient);
    expect(captureFinancialSession(queryClient)).toBe(start); // no session: nothing happened
    beginFinancialSession(queryClient, "user-1");
    registerKnownJob(queryClient, "job-1");
    endFinancialSessionIfAuthenticated(queryClient);
    const afterEnd = captureFinancialSession(queryClient);
    expect(afterEnd).toBe(start + 1);
    expect(getKnownJobs(queryClient)).toEqual([]);
    endFinancialSessionIfAuthenticated(queryClient); // already ended: not counted twice
    expect(captureFinancialSession(queryClient)).toBe(afterEnd);
  });

  it("a reset caused by identifying another user notifies subscribers in a microtask, never synchronously (it runs during a render)", async () => {
    beginFinancialSession(queryClient, "user-1");
    registerKnownJob(queryClient, "job-1");
    let notifications = 0;
    unsubscribers.push(subscribeKnownJobs(queryClient, () => (notifications += 1)));
    beginFinancialSession(queryClient, "user-2");
    expect(getKnownJobs(queryClient)).toEqual([]); // the snapshot is already current ...
    expect(notifications).toBe(0); // ... but nobody was notified inside the caller's (render) stack
    await yieldToQueue();
    expect(notifications).toBe(1);
  });

  it("isCurrentFinancialSession treats a missing token as current and a stale one as not", () => {
    beginFinancialSession(queryClient, "user-1");
    const token = captureFinancialSession(queryClient);
    expect(isCurrentFinancialSession(queryClient, undefined)).toBe(true);
    expect(isCurrentFinancialSession(queryClient, token)).toBe(true);
    endFinancialSession(queryClient);
    expect(isCurrentFinancialSession(queryClient, token)).toBe(false);
  });
});

describe("failed refresh recovery (UX-3B.2-D)", () => {
  const BALANCE_HASH = JSON.stringify(workspaceBalanceKey);

  it("multiple transitions during a failed INITIAL request share exactly one post-transition read", async () => {
    const { calls } = observeDeferred<Balance>(workspaceBalanceKey);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    for (let i = 0; i < 3; i += 1) {
      void refreshWorkspaceFinancials(queryClient);
      await yieldToQueue();
    }
    calls[0]?.reject(new Error("balance unavailable"));
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.resolve(balanceOf(55, 45));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(55, 45)));
    await yieldToQueue();
    await yieldToQueue();
    expect(calls).toHaveLength(2);
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([]);
  });

  it("a failed initial ACTIVE history request still gets one authoritative post-transition read", async () => {
    const { calls } = observeDeferred<{ pages: string[] }>(creditHistoryKey);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    void refreshWorkspaceFinancials(queryClient);
    await yieldToQueue();
    calls[0]?.reject(new Error("ledger unavailable"));
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.resolve({ pages: ["after"] });
    await vi_waitFor(() => expect(queryClient.getQueryData(creditHistoryKey)).toEqual({ pages: ["after"] }));
    await yieldToQueue();
    expect(calls).toHaveLength(2);
  });

  it("a failed background balance refetch is retried within the bound, keeps the last real value and stays UNRESOLVED", async () => {
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.reject(new Error("down"));
    await vi_waitFor(() => expect(calls).toHaveLength(MAX_RECONCILE_ATTEMPTS));
    calls[1]?.reject(new Error("down"));
    await yieldToQueue();
    await yieldToQueue();
    expect(calls).toHaveLength(MAX_RECONCILE_ATTEMPTS); // bounded: no further request, no timer, no loop
    expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(100)); // nothing invented
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([BALANCE_HASH]); // not marked as completed
  });

  it("a failed TERMINAL reconciliation keeps its obligation after the job left the registry and a recovery trigger completes it", async () => {
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(60, 40));
    registerKnownJob(queryClient, "job-1");
    settleTerminalJob(queryClient, "job-1");
    expect(isKnownJob(queryClient, "job-1")).toBe(false);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.reject(new Error("down"));
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.reject(new Error("down"));
    await yieldToQueue();
    await yieldToQueue();
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([BALANCE_HASH]);

    expect(resumeUnresolvedFinancials(queryClient)).toBe(true); // the defined trigger (the shell calls this on reconnect / visible / navigation)
    await vi_waitFor(() => expect(calls).toHaveLength(3));
    calls[2]?.resolve(balanceOf(100, 0));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(100, 0)));
    await yieldToQueue();
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([]);
    expect(resumeUnresolvedFinancials(queryClient)).toBe(false); // nothing unresolved: nothing happens
    await yieldToQueue();
    expect(calls).toHaveLength(3);
  });

  it("repeated failure stays bounded: every recovery episode makes at most MAX_RECONCILE_ATTEMPTS requests", async () => {
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    for (let i = 0; i < MAX_RECONCILE_ATTEMPTS; i += 1) {
      await vi_waitFor(() => expect(calls).toHaveLength(i + 1));
      calls[i]?.reject(new Error("down"));
    }
    await yieldToQueue();
    expect(resumeUnresolvedFinancials(queryClient)).toBe(true);
    for (let i = MAX_RECONCILE_ATTEMPTS; i < 2 * MAX_RECONCILE_ATTEMPTS; i += 1) {
      await vi_waitFor(() => expect(calls).toHaveLength(i + 1));
      calls[i]?.reject(new Error("down"));
    }
    await yieldToQueue();
    await yieldToQueue();
    expect(calls).toHaveLength(2 * MAX_RECONCILE_ATTEMPTS);
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([BALANCE_HASH]);
  });

  it("a later transition during a failing request is not lost: it replaces the request, retries once on failure and ends confirmed", async () => {
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    void refreshWorkspaceFinancials(queryClient); // a second transition while the first read is in flight
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.reject(new Error("down")); // the newest read fails ...
    await vi_waitFor(() => expect(calls).toHaveLength(3)); // ... and is retried exactly once (the older transition does not multiply it)
    calls[2]?.resolve(balanceOf(10, 0));
    await vi_waitFor(() => expect(queryClient.getQueryData(workspaceBalanceKey)).toEqual(balanceOf(10, 0)));
    await yieldToQueue();
    await yieldToQueue();
    expect(calls).toHaveLength(3);
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([]);
  });

  it("ending the session before recovery drops the unresolved obligation: no trigger and no request", async () => {
    beginFinancialSession(queryClient, "user-1");
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.reject(new Error("down"));
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.reject(new Error("down"));
    await yieldToQueue();
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([BALANCE_HASH]);
    endFinancialSession(queryClient);
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([]);
    expect(resumeUnresolvedFinancials(queryClient)).toBe(false);
    await yieldToQueue();
    expect(calls).toHaveLength(2);
  });

  it("a recovery trigger carrying a stale session token does nothing", async () => {
    beginFinancialSession(queryClient, "user-1");
    const token = captureFinancialSession(queryClient);
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.reject(new Error("down"));
    await vi_waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.reject(new Error("down"));
    await yieldToQueue();
    beginFinancialSession(queryClient, "user-2");
    expect(resumeUnresolvedFinancials(queryClient, token)).toBe(false);
  });

  it("an INACTIVE history query is never fetched, not by a failure, a retry or a recovery trigger", async () => {
    let historyRequests = 0;
    await queryClient.fetchQuery({
      queryKey: creditHistoryKey,
      queryFn: async () => {
        historyRequests += 1;
        return { pages: [] };
      },
    });
    const { calls } = observeDeferred(workspaceBalanceKey, balanceOf(100));
    void refreshWorkspaceFinancials(queryClient);
    for (let i = 0; i < MAX_RECONCILE_ATTEMPTS; i += 1) {
      await vi_waitFor(() => expect(calls).toHaveLength(i + 1));
      calls[i]?.reject(new Error("down"));
    }
    await yieldToQueue();
    resumeUnresolvedFinancials(queryClient);
    await vi_waitFor(() => expect(calls).toHaveLength(MAX_RECONCILE_ATTEMPTS + 1));
    calls[MAX_RECONCILE_ATTEMPTS]?.resolve(balanceOf(100));
    await yieldToQueue();
    expect(historyRequests).toBe(1);
    expect(queryClient.getQueryState(creditHistoryKey)?.isInvalidated).toBe(true); // marked stale: the next consumer reads current data
  });

  it("a transition that finds no ACTIVE consumer is resolved at once (the next consumer fetches the stale entry)", async () => {
    queryClient.setQueryData(workspaceBalanceKey, balanceOf(100));
    await refreshWorkspaceFinancials(queryClient);
    expect(getUnresolvedFinancialKeys(queryClient)).toEqual([]);
    expect(queryClient.getQueryState(workspaceBalanceKey)?.isInvalidated).toBe(true);
  });
});
