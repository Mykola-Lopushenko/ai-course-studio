import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceBalance, workspaceBalanceKey } from "./useBilling";

/**
 * UX-3C.5CD.R5.FIX F4. PREPARED, NOT RUN by the implementer. Tab 2 kept showing 840 credits after tab 1 spent down to 760 until a manual refresh.
 * The balance now re-reads from the server when the tab regains focus (bounded by staleTime), never from another tab's value.
 */
function client() {
  // The app's real defaults: refetchOnWindowFocus is OFF globally, so only the balance query's own opt-in can make this pass.
  return new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
}
const wrapper = (c: QueryClient) => ({ children }: { children: ReactNode }) => <QueryClientProvider client={c}>{children}</QueryClientProvider>;
const body = (available: number) => ({ balance: { availableCredits: available, reservedCredits: 0 } });
let available = 840;
let calls = 0;

beforeEach(() => {
  available = 840;
  calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => body(available), text: async () => JSON.stringify(body(available)), headers: new Headers({ "content-type": "application/json" }) } as Response;
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  focusManager.setFocused(undefined);
});

describe("workspace balance freshness across tabs", () => {
  it("re-reads the server balance when the tab regains focus after the cached value went stale", async () => {
    const c = client();
    const { result } = renderHook(() => useWorkspaceBalance(true), { wrapper: wrapper(c) });
    await waitFor(() => expect(result.current.data?.balance.availableCredits).toBe(840));
    available = 760; // another tab spent credits
    c.setQueryData(workspaceBalanceKey, result.current.data, { updatedAt: Date.now() - 60_000 }); // older than staleTime
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(result.current.data?.balance.availableCredits).toBe(760));
  });

  it("returning to the tab INSIDE the 10 s stale window still re-reads the server (the 840 -> 760 case: the value is fresh by age but stale by content)", async () => {
    const c = client();
    const { result } = renderHook(() => useWorkspaceBalance(true), { wrapper: wrapper(c) });
    await waitFor(() => expect(result.current.data?.balance.availableCredits).toBe(840));
    expect(Date.now() - (c.getQueryState(workspaceBalanceKey)?.dataUpdatedAt ?? 0)).toBeLessThan(10_000); // genuinely inside staleTime
    available = 760;
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(result.current.data?.balance.availableCredits).toBe(760));
  });

  it("rapid tab switching while a read is in flight reuses that read (deduplicated, no request storm, no loop)", async () => {
    const c = client();
    const { result } = renderHook(() => useWorkspaceBalance(true), { wrapper: wrapper(c) });
    await waitFor(() => expect(result.current.data).toBeDefined());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const before = calls;
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      calls += 1;
      await gate;
      return { ok: true, status: 200, json: async () => body(available), text: async () => JSON.stringify(body(available)), headers: new Headers({ "content-type": "application/json" }) } as Response;
    });
    await act(async () => {
      for (let i = 0; i < 6; i += 1) {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      }
    });
    expect(calls - before).toBe(1);
    await act(async () => release());
    await waitFor(() => expect(result.current.isFetching).toBe(false));
    expect(calls - before).toBe(1); // settling does not trigger another read
  });

  it("the configured query itself opts in with \"always\" (guards against a silent revert to the app default of no focus refetch)", () => {
    const c = client();
    renderHook(() => useWorkspaceBalance(true), { wrapper: wrapper(c) });
    const options = c.getQueryCache().find({ queryKey: workspaceBalanceKey })?.observers[0]?.options;
    expect(options?.refetchOnWindowFocus).toBe("always");
  });

  it("does not fetch at all while disabled (no balance for a signed-out or not-yet-ready session)", async () => {
    const c = client();
    renderHook(() => useWorkspaceBalance(false), { wrapper: wrapper(c) });
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(calls).toBe(0);
  });

  it("clearing the cache (logout / account switch) leaves no balance behind for the next session", async () => {
    const c = client();
    const { result, unmount } = renderHook(() => useWorkspaceBalance(true), { wrapper: wrapper(c) });
    await waitFor(() => expect(result.current.data).toBeDefined());
    unmount();
    c.clear();
    expect(c.getQueryData(workspaceBalanceKey)).toBeUndefined();
  });
});
