import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useWorkspaceStages } from "./StageProgress";
import { courseFixture, stubStudioApi, type StudioApiConfig } from "../../../tests/studioHelpers";

/**
 * UX-3C.5CD.R2B.FIX1. There was no dedicated StageProgress test (the requested path did not exist); the stage derivation is exercised here through the REAL hook against the strict
 * studio API allowlist, so the Brief stage status is verified from the same requests the app makes (current brief + version history). Authored without execution (Vitest unavailable).
 */
let api: ReturnType<typeof stubStudioApi>;
afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.unstubAllGlobals();
});

function stages(config: StudioApiConfig) {
  api = stubStudioApi(config);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useWorkspaceStages(courseFixture()), { wrapper });
}
const briefStage = (r: ReturnType<typeof stages>) => r.result.current.stages.find((s) => s.key === "brief")!;

describe("useWorkspaceStages - Brief stage", () => {
  it("a confirmed brief is Done and names its version", async () => {
    const r = stages({ brief: "approved" });
    await waitFor(() => expect(r.result.current.isLoading).toBe(false));
    expect(briefStage(r)).toMatchObject({ state: "done", unavailable: false });
    expect(briefStage(r).note).toContain("Confirmed (v1)");
  });

  it("a draft with unresolved review items needs attention", async () => {
    const r = stages({ brief: "needs_review" });
    await waitFor(() => expect(r.result.current.isLoading).toBe(false));
    expect(briefStage(r)).toMatchObject({ state: "attention", note: "Needs your review" });
  });

  it("no brief yet is 'Ready to start', never Done", async () => {
    const r = stages({ brief: null });
    await waitFor(() => expect(r.result.current.isLoading).toBe(false));
    expect(briefStage(r).state).not.toBe("done");
    expect(briefStage(r).unavailable).toBe(false);
  });

  it("reads only: every request is a GET", async () => {
    const r = stages({ brief: "approved" });
    await waitFor(() => expect(r.result.current.isLoading).toBe(false));
    expect(api.requests.every((q) => q.startsWith("GET "))).toBe(true);
  });
});
