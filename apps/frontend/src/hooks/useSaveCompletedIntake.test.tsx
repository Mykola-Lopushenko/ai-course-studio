import { renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { jsonResponse, makeClient } from "../../tests/shellHelpers";
import { COMPLETED_COURSE, IN_SYNC_META, REVISION_A, REVISION_B, SNAPSHOT } from "../../tests/intakeHelpers";
import { courseKey, useSaveCompletedIntake } from "./useCourses";
import { useCanonicalBriefFreshness } from "./useCanonicalBriefFreshness";
import { freshnessFixture } from "../../tests/studioHelpers";
import { waitFor } from "@testing-library/react";

afterEach(() => vi.unstubAllGlobals());

const ID = COMPLETED_COURSE.id;
const STATE = {} as never;

it("an older detail read still in flight cannot restore the old revision after a confirmed save", async () => {
  const client = makeClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({ outcome: "saved", course: { ...COMPLETED_COURSE, description: "Edited" }, intake: { syncState: "in_sync", revision: REVISION_B, snapshot: SNAPSHOT } }),
    ),
  );

  // A read started BEFORE the save (no observer is mounted, so nothing else would cancel it); it answers with the old revision.
  let releaseStale!: () => void;
  const stale = client.fetchQuery({
    queryKey: courseKey(ID),
    queryFn: () => new Promise<unknown>((resolve) => (releaseStale = () => resolve({ course: { ...COMPLETED_COURSE, intake: IN_SYNC_META } }))),
  });
  stale.catch(() => undefined);

  const { result } = renderHook(() => useSaveCompletedIntake(ID), { wrapper });
  await result.current.mutateAsync({ baseRevision: REVISION_A, mode: "save", state: STATE });
  releaseStale();
  await stale.catch(() => undefined);

  expect(client.getQueryData(courseKey(ID))).toMatchObject({ course: { description: "Edited", intake: { revision: REVISION_B } } });
});

it("a confirmed save refreshes the Brief's advisory freshness (it never fabricates one)", async () => {
  const client = makeClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  let freshnessReads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/canonical-brief/freshness")) {
        freshnessReads += 1;
        return jsonResponse({ freshness: freshnessFixture(freshnessReads === 1 ? "FRESH" : "STALE", freshnessReads === 1 ? [] : ["INTAKE_OUTDATED"]) });
      }
      if ((init?.method ?? "GET") === "PUT") {
        return jsonResponse({ outcome: "saved", course: COMPLETED_COURSE, intake: { syncState: "in_sync", revision: REVISION_B, snapshot: SNAPSHOT } });
      }
      return jsonResponse({});
    }),
  );
  const { result } = renderHook(() => ({ save: useSaveCompletedIntake(ID), freshness: useCanonicalBriefFreshness(ID, true) }), { wrapper });
  await waitFor(() => expect(result.current.freshness.data?.status).toBe("FRESH"));
  await result.current.save.mutateAsync({ baseRevision: REVISION_A, mode: "save", state: STATE });
  await waitFor(() => expect(result.current.freshness.data?.status).toBe("STALE"));
  expect(freshnessReads).toBe(2);
});
