import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { CanonicalBriefFreshness } from "@ai-course-builder/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonResponse, makeClient } from "../../tests/shellHelpers";
import { freshnessFixture } from "../../tests/studioHelpers";
import { canonicalBriefKey } from "./useCanonicalBrief";
import { canonicalBriefFreshnessKey, FRESHNESS_UPDATING_MAX_READS, FRESHNESS_UPDATING_POLL_MS, acquireFreshnessPolling, armFreshnessPolling, freshnessPollingExhausted, freshnessRefetchInterval, nextFreshnessPollMs, type FreshnessScheduler, useCanonicalBriefFreshness, type FreshnessPollQuery } from "./useCanonicalBriefFreshness";

afterEach(() => vi.unstubAllGlobals());

function stub(answer: () => Response | Promise<Response>) {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      urls.push(new URL(String(input), "http://localhost").pathname);
      return answer();
    }),
  );
  return urls;
}
function mount(courseId: string, enabled = true) {
  const client = makeClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, ...renderHook(() => useCanonicalBriefFreshness(courseId, enabled), { wrapper }) };
}

describe("freshness query keys", () => {
  it("extend the canonical-brief key (so existing Brief invalidations reach them) and are specific to one course", () => {
    expect(canonicalBriefFreshnessKey("c1").slice(0, 2)).toEqual([...canonicalBriefKey("c1")]);
    expect(canonicalBriefFreshnessKey("c1")).not.toEqual(canonicalBriefFreshnessKey("c2"));
  });
});

describe("useCanonicalBriefFreshness", () => {
  it("parses the response with the shared schema and requests the course-specific endpoint", async () => {
    const urls = stub(() => jsonResponse({ freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) }));
    const { result } = mount("course-9");
    await waitFor(() => expect(result.current.data?.status).toBe("STALE"));
    expect(urls).toEqual(["/api/courses/course-9/canonical-brief/freshness"]);
  });

  it("treats a malformed response as an error and never as fresh", async () => {
    stub(() => jsonResponse({ freshness: { status: "FRESH" } }));
    const { result } = mount("course-1");
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });

  it("treats a failed request as an error", async () => {
    stub(() => jsonResponse({ error: { message: "boom" } }, 500));
    const { result } = mount("course-1");
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });

  it("makes no request while disabled (no completed intake)", async () => {
    const urls = stub(() => jsonResponse({ freshness: freshnessFixture("FRESH") }));
    const { result } = mount("course-1", false);
    expect(result.current.fetchStatus).toBe("idle");
    expect(urls).toEqual([]);
  });

  it("is refreshed by the existing canonical-brief invalidation, and only for the same course", async () => {
    const urls = stub(() => jsonResponse({ freshness: freshnessFixture("FRESH") }));
    const { result, client } = mount("course-1");
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(urls).toHaveLength(1);
    await client.invalidateQueries({ queryKey: canonicalBriefKey("course-2") });
    expect(urls).toHaveLength(1);
    await client.invalidateQueries({ queryKey: canonicalBriefKey("course-1") });
    await waitFor(() => expect(urls).toHaveLength(2));
  });
});

describe("nextFreshnessPollMs", () => {
  it("polls only while UPDATING, only a bounded number of reads, never otherwise", () => {
    expect(nextFreshnessPollMs("UPDATING", 1)).toBe(FRESHNESS_UPDATING_POLL_MS);
    expect(nextFreshnessPollMs("UPDATING", FRESHNESS_UPDATING_MAX_READS)).toBe(false);
    for (const status of ["FRESH", "STALE", "UNKNOWN", "NOT_AVAILABLE", undefined] as const) expect(nextFreshnessPollMs(status, 1)).toBe(false);
  });
});

describe("freshnessRefetchInterval (polling lifecycle, per query entry)", () => {
  const fx = (...args: Parameters<typeof freshnessFixture>) => freshnessFixture(...args) as unknown as CanonicalBriefFreshness;
  const entry = (status: "UPDATING" | "STALE" | "FRESH", dataUpdateCount: number, queryStatus: "success" | "error" = "success"): FreshnessPollQuery => ({
    state: { data: fx(status, status === "UPDATING" ? ["ANALYSIS_ACTIVE"] : status === "STALE" ? ["INTAKE_OUTDATED"] : []), status: queryStatus, dataUpdateCount },
  });

  it("allows exactly the read budget within one UPDATING episode, however often it is re-evaluated", () => {
    const query = entry("UPDATING", 5);
    // Re-evaluation with the same count (a re-render, another consumer) neither consumes nor resets the budget.
    for (let i = 0; i < 10; i += 1) expect(freshnessRefetchInterval(query)).toBe(FRESHNESS_UPDATING_POLL_MS);
    query.state.dataUpdateCount = 5 + FRESHNESS_UPDATING_MAX_READS - 1;
    expect(freshnessRefetchInterval(query)).toBe(FRESHNESS_UPDATING_POLL_MS);
    query.state.dataUpdateCount = 5 + FRESHNESS_UPDATING_MAX_READS;
    expect(freshnessRefetchInterval(query)).toBe(false);
    // Once exhausted it stays exhausted (does not restart on its own).
    expect(freshnessRefetchInterval(query)).toBe(false);
  });

  it("does not spend the budget on reads made before the episode began (e.g. invalidation refreshes)", () => {
    const query = entry("FRESH", 500);
    expect(freshnessRefetchInterval(query)).toBe(false);
    query.state.data = fx("UPDATING", ["ANALYSIS_ACTIVE"]);
    query.state.dataUpdateCount = 501;
    expect(freshnessRefetchInterval(query)).toBe(FRESHNESS_UPDATING_POLL_MS);
  });

  it("stops when the status leaves UPDATING and gives a later episode a fresh budget", () => {
    const query = entry("UPDATING", 1);
    expect(freshnessRefetchInterval(query)).toBe(FRESHNESS_UPDATING_POLL_MS);
    query.state.dataUpdateCount = 1 + FRESHNESS_UPDATING_MAX_READS;
    expect(freshnessRefetchInterval(query)).toBe(false);
    query.state.data = fx("STALE", ["INTAKE_OUTDATED"]);
    query.state.dataUpdateCount += 1;
    expect(freshnessRefetchInterval(query)).toBe(false);
    query.state.data = fx("UPDATING", ["ANALYSIS_ACTIVE"]);
    query.state.dataUpdateCount += 1;
    expect(freshnessRefetchInterval(query)).toBe(FRESHNESS_UPDATING_POLL_MS);
  });

  it("stops while the entry is in error (a failed read neither advances the count nor verifies anything)", () => {
    expect(freshnessRefetchInterval(entry("UPDATING", 3, "error"))).toBe(false);
  });

  it("keeps each query entry's budget separate (course switching / several entries)", () => {
    const a = entry("UPDATING", 10);
    const b = entry("UPDATING", 100);
    expect(freshnessRefetchInterval(a)).toBe(FRESHNESS_UPDATING_POLL_MS);
    expect(freshnessRefetchInterval(b)).toBe(FRESHNESS_UPDATING_POLL_MS);
    a.state.dataUpdateCount = 10 + FRESHNESS_UPDATING_MAX_READS;
    expect(freshnessRefetchInterval(a)).toBe(false);
    b.state.dataUpdateCount = 101;
    expect(freshnessRefetchInterval(b)).toBe(FRESHNESS_UPDATING_POLL_MS);
  });
});

describe("freshness consumers", () => {
  it("share ONE request and one query entry when several consumers of the same course are mounted", async () => {
    const urls = stub(() => jsonResponse({ freshness: freshnessFixture("UPDATING", ["ANALYSIS_ACTIVE"]) }));
    const client = makeClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(
      () => ({ a: useCanonicalBriefFreshness("course-1", true), b: useCanonicalBriefFreshness("course-1", true), c: useCanonicalBriefFreshness("course-1", true) }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.c.data?.status).toBe("UPDATING"));
    expect(urls).toHaveLength(1);
    expect(client.getQueryCache().findAll({ queryKey: canonicalBriefKey("course-1") })).toHaveLength(1);
  });

  it("a different course is a different entry, and unmounting leaves no observer behind", async () => {
    const urls = stub(() => jsonResponse({ freshness: freshnessFixture("FRESH") }));
    const client = makeClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result, rerender, unmount } = renderHook(({ id }) => useCanonicalBriefFreshness(id, true), { wrapper, initialProps: { id: "course-1" } });
    await waitFor(() => expect(result.current.data).toBeDefined());
    rerender({ id: "course-2" });
    await waitFor(() => expect(urls).toHaveLength(2));
    expect(urls).toEqual(["/api/courses/course-1/canonical-brief/freshness", "/api/courses/course-2/canonical-brief/freshness"]);
    unmount();
    for (const q of client.getQueryCache().findAll({ queryKey: canonicalBriefKey("course-1") })) expect(q.getObserversCount()).toBe(0);
    for (const q of client.getQueryCache().findAll({ queryKey: canonicalBriefKey("course-2") })) expect(q.getObserversCount()).toBe(0);
  });
});

/**
 * The real poll SCHEDULE. TanStack Query gives each observer its own interval timer, so the schedule is owned by one registry per (client, course). The scheduler is
 * injected as a manual fake (no fake timers, no sleeping): a test fires exactly the callbacks that are pending, one tick at a time.
 */
describe("freshness polling schedule (one timer per course, however many observers)", () => {
  function manualScheduler() {
    const pending: Array<{ run: () => void; ms: number; handle: object }> = [];
    let scheduled = 0;
    let cleared = 0;
    const scheduler: FreshnessScheduler = {
      set: (run, ms) => {
        const handle = {};
        pending.push({ run, ms, handle });
        scheduled += 1;
        return handle;
      },
      clear: (handle) => {
        cleared += 1;
        const at = pending.findIndex((entry) => entry.handle === handle);
        if (at >= 0) pending.splice(at, 1);
      },
    };
    return { scheduler, pending, scheduled: () => scheduled, cleared: () => cleared };
  }
  const settle = async (client: ReturnType<typeof makeClient>) => {
    await waitFor(() => expect(client.isFetching()).toBe(0));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  /** A real query entry with a counting queryFn, observed like a mounted component would. */
  function observe(client: ReturnType<typeof makeClient>, courseId: string, answer: (read: number) => "UPDATING" | "FRESH" | "FAIL") {
    let reads = 0;
    const options = {
      queryKey: canonicalBriefFreshnessKey(courseId),
      queryFn: async () => {
        reads += 1;
        const next = answer(reads);
        if (next === "FAIL") throw new Error("boom");
        return freshnessFixture(next, next === "UPDATING" ? ["ANALYSIS_ACTIVE"] : []) as unknown as CanonicalBriefFreshness;
      },
      retry: false,
    };
    const observer = new QueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => undefined);
    return { reads: () => reads, unsubscribe };
  }
  async function drive(client: ReturnType<typeof makeClient>, timer: ReturnType<typeof manualScheduler>, courseId: string, observers: number) {
    let ticks = 0;
    while (timer.pending.length > 0 && ticks < 500) {
      const next = timer.pending.shift()!;
      next.run();
      ticks += 1;
      await settle(client);
      for (let i = 0; i < observers; i += 1) armFreshnessPolling(client, courseId); // every observer's effect re-arms; only one timer may result
    }
    return ticks;
  }

  it("schedules exactly ONE timer for any number of observers, at the approved interval", async () => {
    const client = makeClient();
    const timer = manualScheduler();
    const view = observe(client, "c1", () => "UPDATING");
    await settle(client);
    const releases = [1, 2, 3, 4].map(() => acquireFreshnessPolling(client, "c1", timer.scheduler));
    for (let i = 0; i < 4; i += 1) armFreshnessPolling(client, "c1");
    expect(timer.scheduled()).toBe(1);
    expect(timer.pending[0]!.ms).toBe(FRESHNESS_UPDATING_POLL_MS);
    releases.forEach((release) => release());
    view.unsubscribe();
  });

  it("is bounded: one read per tick, the episode budget in total, however many observers re-arm", async () => {
    const client = makeClient();
    const timer = manualScheduler();
    const view = observe(client, "c1", () => "UPDATING");
    await settle(client);
    const releases = [1, 2, 3].map(() => acquireFreshnessPolling(client, "c1", timer.scheduler));
    armFreshnessPolling(client, "c1");
    const ticks = await drive(client, timer, "c1", 3);
    expect(ticks).toBe(FRESHNESS_UPDATING_MAX_READS);
    expect(view.reads()).toBe(1 + FRESHNESS_UPDATING_MAX_READS);
    expect(timer.pending).toHaveLength(0);
    const raw = client.getQueryCache().find({ queryKey: canonicalBriefFreshnessKey("c1"), exact: true })!;
    expect(freshnessPollingExhausted(raw as unknown as FreshnessPollQuery)).toBe(true);
    releases.forEach((release) => release());
    view.unsubscribe();
  });

  it("does not restart after exhaustion, not even on a manual refresh that still says UPDATING", async () => {
    const client = makeClient();
    const timer = manualScheduler();
    const view = observe(client, "c1", () => "UPDATING");
    await settle(client);
    const release = acquireFreshnessPolling(client, "c1", timer.scheduler);
    armFreshnessPolling(client, "c1");
    await drive(client, timer, "c1", 1);
    const before = view.reads();
    await client.refetchQueries({ queryKey: canonicalBriefFreshnessKey("c1"), exact: true });
    armFreshnessPolling(client, "c1");
    expect(view.reads()).toBe(before + 1);
    expect(timer.pending).toHaveLength(0);
    release();
    view.unsubscribe();
  });

  it("stops at the first failed read and leaves the failure visible (no verified answer is implied)", async () => {
    const client = makeClient();
    const timer = manualScheduler();
    const view = observe(client, "c1", (read) => (read >= 3 ? "FAIL" : "UPDATING"));
    await settle(client);
    const release = acquireFreshnessPolling(client, "c1", timer.scheduler);
    armFreshnessPolling(client, "c1");
    const ticks = await drive(client, timer, "c1", 2);
    expect(ticks).toBe(2);
    expect(view.reads()).toBe(3);
    expect(client.getQueryState(canonicalBriefFreshnessKey("c1"))?.status).toBe("error");
    expect(timer.pending).toHaveLength(0);
    release();
    view.unsubscribe();
  });

  it("gives a later UPDATING episode a fresh budget, and stops when the status leaves UPDATING", async () => {
    const client = makeClient();
    const timer = manualScheduler();
    const view = observe(client, "c1", (read) => (read <= 4 ? "UPDATING" : "FRESH"));
    await settle(client);
    const release = acquireFreshnessPolling(client, "c1", timer.scheduler);
    armFreshnessPolling(client, "c1");
    expect(await drive(client, timer, "c1", 1)).toBe(4);
    expect(client.getQueryData<CanonicalBriefFreshness>(canonicalBriefFreshnessKey("c1"))?.status).toBe("FRESH");
    client.setQueryData(canonicalBriefFreshnessKey("c1"), freshnessFixture("UPDATING", ["ANALYSIS_ACTIVE"]));
    armFreshnessPolling(client, "c1");
    expect(timer.pending).toHaveLength(1);
    release();
    view.unsubscribe();
  });

  it("keeps courses apart and clears the timer with the last observer", async () => {
    const client = makeClient();
    const timer = manualScheduler();
    const a = observe(client, "c1", () => "UPDATING");
    const b = observe(client, "c2", () => "UPDATING");
    await settle(client);
    const releaseA1 = acquireFreshnessPolling(client, "c1", timer.scheduler);
    const releaseA2 = acquireFreshnessPolling(client, "c1", timer.scheduler);
    const releaseB = acquireFreshnessPolling(client, "c2", timer.scheduler);
    armFreshnessPolling(client, "c1");
    armFreshnessPolling(client, "c2");
    expect(timer.pending).toHaveLength(2);
    releaseA1();
    expect(timer.pending).toHaveLength(2);
    releaseA2();
    expect(timer.pending).toHaveLength(1);
    expect(timer.cleared()).toBe(1);
    armFreshnessPolling(client, "c1"); // the course has no registered observer any more
    expect(timer.pending).toHaveLength(1);
    releaseB();
    expect(timer.pending).toHaveLength(0);
    a.unsubscribe();
    b.unsubscribe();
  });
});

describe("explicit 'check again' (late publication after polling ended)", () => {
  it("is offered after a failed check, performs one authoritative read and starts nothing", async () => {
    let fail = true;
    const urls = stub(() => (fail ? jsonResponse({ error: { message: "boom" } }, 500) : jsonResponse({ freshness: freshnessFixture("FRESH") })));
    const { result } = mount("course-1");
    await waitFor(() => expect(result.current.refresh.show).toBe(true));
    fail = false;
    result.current.refresh.onRefresh();
    await waitFor(() => expect(result.current.data?.status).toBe("FRESH"));
    expect(result.current.refresh.show).toBe(false);
    expect(urls).toHaveLength(2);
    expect(urls.every((url) => url.endsWith("/canonical-brief/freshness"))).toBe(true);
  });

  it("is not offered for a healthy answer that is not UPDATING", async () => {
    stub(() => jsonResponse({ freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) }));
    const { result } = mount("course-1");
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.refresh.show).toBe(false);
  });
});
