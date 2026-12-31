import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { canonicalBriefKey, useAnswerClarificationQuestion, useConfirmCanonicalBrief, useDecideRecommendation } from "./useCanonicalBrief";

/**
 * UX-3C.5CD.FIX2 (item 1). The expected revision on the wire is EXACTLY the one the caller passes (the state the user saw), even when the query cache has meanwhile been refreshed to a
 * NEWER revision by a background refetch. Authored without execution (Vitest unavailable).
 */
const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  bodies.length = 0;
});
function setup() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      bodies.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ decision: {}, question: {}, canonicalBrief: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  // The cache already holds a NEWER revision (5) than the one the user acted on (3).
  client.setQueryData(canonicalBriefKey("C1"), { canonicalBrief: { id: "V1", revision: 5 } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return wrapper;
}

describe("revision source", () => {
  it("decide sends the caller's revision, not the cached newer one", async () => {
    const { result } = renderHook(() => useDecideRecommendation("C1", "V1"), { wrapper: setup() });
    await act(async () => {
      await result.current.mutateAsync({ decisionId: "D1", input: { action: "accepted" }, expectedRevision: 3 });
    });
    expect(bodies[0]!.body.expectedRevision).toBe(3);
  });
  it("answer sends the caller's revision (answered and skipped)", async () => {
    const { result } = renderHook(() => useAnswerClarificationQuestion("C1", "V1"), { wrapper: setup() });
    await act(async () => {
      await result.current.mutateAsync({ questionId: "Q1", input: { status: "answered", answerText: "x" }, expectedRevision: 3 });
      await result.current.mutateAsync({ questionId: "Q1", input: { status: "skipped" }, expectedRevision: 3 });
    });
    expect(bodies.map((b) => b.body.expectedRevision)).toEqual([3, 3]);
  });
  it("confirm sends the caller's revision", async () => {
    const { result } = renderHook(() => useConfirmCanonicalBrief("C1", "V1"), { wrapper: setup() });
    await act(async () => {
      await result.current.mutateAsync({ expectedRevision: 3 });
    });
    expect(bodies[0]!.url).toContain("/confirm");
    expect(bodies[0]!.body).toEqual({ expectedRevision: 3 });
  });
});
