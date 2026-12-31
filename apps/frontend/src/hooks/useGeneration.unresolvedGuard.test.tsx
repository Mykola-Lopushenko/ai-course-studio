import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ME_QUERY_KEY } from "@/lib/auth-context";
import { resetPendingAcceptanceMemoryForTests, writePendingAcceptance } from "@/lib/pendingPaidAcceptance";
import { useStartGeneration } from "./useGeneration";

/**
 * UX-3C.5CD.FIX2 (independent review, finding 1). While an earlier paid acceptance is unresolved, a NEW estimate or a different quote is never requested or accepted, and the stored
 * record (the only pointer to the possibly-reserved job) is never overwritten. Authored without execution (Vitest unavailable).
 */
/** Every request as "METHOD url". The mount recovery CHECK (a read-only GET by quoteId) is expected; no POST (quote, job) may ever be sent. */
const calls: string[] = [];
const posts = () => calls.filter((c) => c.startsWith("POST "));
afterEach(() => {
  vi.restoreAllMocks();
  calls.length = 0;
  resetPendingAcceptanceMemoryForTests();
});
function setup(opts: { signedIn?: boolean } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(JSON.stringify({ quote: { id: "Q2", estimatedCredits: 5, expiresAt: new Date(Date.now() + 60_000).toISOString() } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (opts.signedIn !== false) client.setQueryData(ME_QUERY_KEY, { id: "U1" });
  writePendingAcceptance("U1", "C1", "learning_outcomes_edit", { quoteId: "Q1", idempotencyKey: "K1", startedAt: Date.now() });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { wrapper, client };
}

describe("unresolved paid acceptance blocks a second paid attempt", () => {
  it("requestQuote makes no request and reports the unresolved state", async () => {
    const { result } = renderHook(() => useStartGeneration("C1", "learning_outcomes_edit"), { wrapper: setup().wrapper });
    let q: unknown = "unset";
    await act(async () => {
      q = await result.current.requestQuote({ x: 1 });
    });
    expect(q).toBeNull();
    expect(posts()).toEqual([]);
    expect(result.current.pendingAcceptance.phase).toBe("unresolved");
  });

  it("start() makes no request at all", async () => {
    const { result } = renderHook(() => useStartGeneration("C1", "learning_outcomes_edit"), { wrapper: setup().wrapper });
    await act(async () => {
      await result.current.start({ x: 1 });
    });
    expect(posts()).toEqual([]);
  });

  it("recovery runs as soon as the session user becomes known after mount (read-only check, no POST)", async () => {
    const { wrapper, client } = setup({ signedIn: false });
    const { result } = renderHook(() => useStartGeneration("C1", "learning_outcomes_edit"), { wrapper });
    await act(async () => {});
    expect(calls.filter((c) => c.includes("quoteId=Q1"))).toEqual([]); // the owner is unknown: nothing is read, nothing is guessed
    await act(async () => {
      client.setQueryData(ME_QUERY_KEY, { id: "U1" });
    });
    await waitFor(() => expect(calls.some((c) => c.startsWith("GET ") && c.includes("quoteId=Q1"))).toBe(true));
    expect(posts()).toEqual([]);
    expect(result.current.pendingAcceptance.phase).not.toBe("none");
  });
});
