import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ME_QUERY_KEY } from "@/lib/auth-context";
import { resetPendingAcceptanceMemoryForTests, writePendingAcceptance } from "@/lib/pendingPaidAcceptance";
import { useStartGeneration } from "./useGeneration";

/**
 * UX-3C.5CD.R6.FIX3. `ownerOf` is now a stable useCallback and every callback / effect lists it as an ordinary dependency (no suppression comments). These tests pin the behaviour that
 * change must not alter: the callbacks keep their identity across re-renders, the owner is still read LIVE at call time (a late user change is observed by the SAME callback), pending
 * records stay isolated per user and per course, and the read-only mount recovery runs exactly once per (owner, course, stage). Authored without execution (Vitest unavailable in the
 * authoring environment).
 */
const calls: string[] = [];
const posts = () => calls.filter((c) => c.startsWith("POST "));
const lookups = (quoteId: string) => calls.filter((c) => c.startsWith("GET ") && c.includes(`quoteId=${quoteId}`));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  calls.length = 0;
  resetPendingAcceptanceMemoryForTests();
  window.localStorage.clear(); // records for a KNOWN owner are persisted there; no test may inherit another's record
});

const STAGE = "learning_outcomes_edit";
function setup(owner: string | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(JSON.stringify({ quote: { id: "Q2", estimatedCredits: 5, expiresAt: new Date(Date.now() + 60_000).toISOString() } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (owner) client.setQueryData(ME_QUERY_KEY, { id: owner });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { wrapper, client };
}

describe("ownerOf stability (R6.FIX3)", () => {
  it("the paid-flow callbacks keep their identity across re-renders with the same course and stage", async () => {
    const { wrapper } = setup("U1");
    const { result, rerender } = renderHook(() => useStartGeneration("C1", STAGE, { onSucceeded: () => undefined }), { wrapper });
    await act(async () => {});
    const first = { start: result.current.start, requestQuote: result.current.requestQuote, confirmQuote: result.current.confirmQuote, check: result.current.checkPendingAcceptance, retry: result.current.retryPendingAcceptance, adopt: result.current.adoptJob };
    rerender();
    rerender();
    expect(result.current.start).toBe(first.start);
    expect(result.current.requestQuote).toBe(first.requestQuote);
    expect(result.current.confirmQuote).toBe(first.confirmQuote);
    expect(result.current.checkPendingAcceptance).toBe(first.check);
    expect(result.current.retryPendingAcceptance).toBe(first.retry);
    expect(result.current.adoptJob).toBe(first.adopt);
  });

  it("a late user change is observed by the SAME callback: user U1's unresolved acceptance blocks U1 but never U2 (cross-user isolation, read live at call time)", async () => {
    const { wrapper, client } = setup("U1");
    writePendingAcceptance("U1", "C1", STAGE, { quoteId: "Q1", idempotencyKey: "K1", startedAt: Date.now() });
    const { result } = renderHook(() => useStartGeneration("C1", STAGE), { wrapper });
    const requestQuote = result.current.requestQuote;
    let blocked: unknown = "unset";
    await act(async () => {
      blocked = await result.current.requestQuote({ x: 1 });
    });
    expect(blocked).toBeNull(); // U1: refused, nothing sent
    expect(posts()).toEqual([]);
    await act(async () => {
      client.setQueryData(ME_QUERY_KEY, { id: "U2" });
    });
    expect(result.current.requestQuote).toBe(requestQuote); // the callback was not re-created ...
    await act(async () => {
      await result.current.requestQuote({ x: 1 });
    });
    expect(posts().some((c) => c.includes("/quotes"))).toBe(true); // ... yet it now acts for U2, whose record does not exist
    expect(posts().some((c) => c.includes("/jobs"))).toBe(false); // and nothing was ever accepted
  });

  it("a record is isolated per course: C2 has no pending record, so no lookup and no block", async () => {
    const { wrapper } = setup("U1");
    writePendingAcceptance("U1", "C1", STAGE, { quoteId: "Q1", idempotencyKey: "K1", startedAt: Date.now() });
    const { result } = renderHook(() => useStartGeneration("C2", STAGE), { wrapper });
    await act(async () => {});
    expect(lookups("Q1")).toEqual([]);
    expect(result.current.pendingAcceptance.phase).toBe("none");
  });

  it("the mount recovery looks the pending acceptance up exactly ONCE per (owner, course, stage), however often the hook re-renders or the session cache is touched", async () => {
    const { wrapper, client } = setup("U1");
    writePendingAcceptance("U1", "C1", STAGE, { quoteId: "Q1", idempotencyKey: "K1", startedAt: Date.now() });
    const { rerender } = renderHook(({ cb }: { cb: () => void }) => useStartGeneration("C1", STAGE, { onSucceeded: cb }), { wrapper, initialProps: { cb: () => undefined } });
    await waitFor(() => expect(lookups("Q1").length).toBe(1));
    rerender({ cb: () => undefined }); // a fresh inline callback each render must not re-trigger the lookup
    await act(async () => {
      client.setQueryData(ME_QUERY_KEY, { id: "U1" }); // same user written again: the owner did not change
    });
    rerender({ cb: () => undefined }); // props must be passed on EVERY rerender: renderHook hands `undefined` to the callback otherwise
    await act(async () => {});
    expect(lookups("Q1").length).toBe(1);
    expect(posts()).toEqual([]); // recovery is read-only
  });

  it("a different user becoming known for the SAME course and stage triggers that user's own lookup, and only theirs", async () => {
    const { wrapper, client } = setup("U1");
    writePendingAcceptance("U1", "C1", STAGE, { quoteId: "Q1", idempotencyKey: "K1", startedAt: Date.now() });
    writePendingAcceptance("U2", "C1", STAGE, { quoteId: "Q9", idempotencyKey: "K9", startedAt: Date.now() });
    renderHook(() => useStartGeneration("C1", STAGE), { wrapper });
    await waitFor(() => expect(lookups("Q1").length).toBe(1));
    expect(lookups("Q9")).toEqual([]);
    await act(async () => {
      client.setQueryData(ME_QUERY_KEY, { id: "U2" });
    });
    await waitFor(() => expect(lookups("Q9").length).toBe(1));
    expect(lookups("Q1").length).toBe(1);
    expect(posts()).toEqual([]);
  });
});
