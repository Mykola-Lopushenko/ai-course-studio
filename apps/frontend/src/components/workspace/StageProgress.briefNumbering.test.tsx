import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useWorkspaceStages } from "./StageProgress";
import { briefVersionsKey } from "@/hooks/useCanonicalBrief";
import { COURSE_ID, courseFixture, stubStudioApi, type StudioApiConfig } from "../../../tests/studioHelpers";

/**
 * UX-3C.5CD.R5.FIX6 (B). The Course Journey's Brief note shows the SAME user-facing number as the Overview and the Brief page: the server's `displayNumber`. The persisted `version`
 * keeps counting versions removed from history (the browser defect: Overview "V1" next to Journey "Confirmed (v7)"), so these fixtures deliberately use persisted != display.
 */
let api: ReturnType<typeof stubStudioApi>;
afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.unstubAllGlobals();
});

function mount(config: StudioApiConfig) {
  api = stubStudioApi(config);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useWorkspaceStages(courseFixture()), { wrapper });
  return { ...hook, client };
}
type Mounted = ReturnType<typeof mount>;
const brief = (m: Mounted) => m.result.current.stages.find((s) => s.key === "brief")!;
const research = (m: Mounted) => m.result.current.stages.find((s) => s.key === "research")!;
/** The Brief / research queries have loaded. The VERSION HISTORY is a separate query (not part of `isLoading`), so number assertions wait for the number itself. */
const settled = (m: Mounted) => waitFor(() => expect(m.result.current.isLoading).toBe(false));
/** The history query has FINISHED (answered or failed): a "no number" assertion made before this would be vacuous. */
const historyFinished = (m: Mounted, status: "success" | "error") => waitFor(() => expect(m.client.getQueryState(briefVersionsKey(COURSE_ID))?.status).toBe(status));

describe("Course Journey: Brief note numbering", () => {
  it("REGRESSION: persisted version 7 with display number 1 reads 'Confirmed (v1)' - never v7", async () => {
    const m = mount({ brief: "approved", briefNumbers: { version: 7, displayNumber: 1 } });
    await settled(m); // the current brief (persisted version 7) is loaded here; the number must still come from the history
    await waitFor(() => expect(brief(m)).toMatchObject({ state: "done", unavailable: false, note: "Confirmed (v1)" }));
    expect(brief(m).note).not.toMatch(/7/);
  });

  it("a pinned confirmed version whose rank is neither 1 nor its persisted version shows its server rank (persisted 9, display 3)", async () => {
    const m = mount({ brief: "approved", briefNumbers: { version: 9, displayNumber: 3 } });
    await waitFor(() => expect(brief(m).note).toBe("Confirmed (v3)"));
  });

  it("renumbers after a history removal and a successful refetch of the SAME shared query; the persisted number is unchanged throughout", async () => {
    const config: StudioApiConfig = { brief: "approved", briefNumbers: { version: 7, displayNumber: 3 } };
    const m = mount(config);
    await waitFor(() => expect(brief(m).note).toBe("Confirmed (v3)"));
    config.briefNumbers = { version: 7, displayNumber: 1 }; // two earlier versions were removed; the server now ranks this one first
    await m.client.invalidateQueries({ queryKey: briefVersionsKey(COURSE_ID) });
    await waitFor(() => expect(brief(m).note).toBe("Confirmed (v1)"));
  });

  it("history unavailable (request fails): the stage is still Confirmed, with NO number and no fallback to the persisted version", async () => {
    const m = mount({ brief: "approved", briefNumbers: { version: 7, displayNumber: 1 }, briefHistory: "error" });
    await settled(m);
    await historyFinished(m, "error");
    expect(brief(m)).toMatchObject({ state: "done", unavailable: false, note: "Confirmed" });
    expect(brief(m).note).not.toMatch(/\d/);
  });

  it("a stale / incomplete history snapshot that does not list the confirmed version yields no number (never the persisted one)", async () => {
    const m = mount({ brief: "approved", briefNumbers: { version: 7, displayNumber: 1 }, briefHistory: "omits_confirmed" });
    await settled(m);
    await historyFinished(m, "success");
    expect(brief(m).note).toBe("Confirmed");
  });

  it("downstream stages keep their OWN numbering: the research run stays 'Run v4' while the Brief reads v1", async () => {
    const m = mount({ brief: "approved", briefNumbers: { version: 7, displayNumber: 1 }, research: "complete", researchVersion: 4 });
    await waitFor(() => expect(brief(m).note).toBe("Confirmed (v1)"));
    await waitFor(() => expect(research(m).note).toBe("Run v4 complete"));
  });

  it("a draft-only Brief (nothing confirmed) shows no version number in the stage note", async () => {
    const m = mount({ brief: "needs_review", briefNumbers: { version: 7, displayNumber: 1 } });
    await settled(m);
    expect(brief(m).note).toBe("Needs your review");
  });
});
