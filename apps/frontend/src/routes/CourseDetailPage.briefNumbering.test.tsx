import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { COURSE_ID, stubStudioApi, type StudioApiConfig } from "../../tests/studioHelpers";
import { renderWithApp } from "../../tests/shellHelpers";

/**
 * UX-3C.5CD.R5.FIX6 (B). The reproduction of the browser defect on the real Overview: the SAME confirmed Brief (persisted version 7; the server's visible display number 1, earlier
 * versions having been removed from history) must read V1 in the Brief preview AND in the Course journey. Every request is held to the strict studio allowlist.
 */
vi.mock("@/components/workspace/CanonicalBriefPanel", () => ({ CanonicalBriefPanel: () => <div data-testid="brief-panel" /> }));
vi.mock("@/components/workspace/StrategyPanel", () => ({ StrategyPanel: () => <div data-testid="strategy-panel" /> }));
vi.mock("@/components/workspace/OutlineVersionPanel", () => ({ OutlineVersionPanel: () => <div data-testid="outline-panel" /> }));
vi.mock("@/components/workspace/ResearchPanel", () => ({ ResearchPanel: () => <div data-testid="research-panel" /> }));
vi.mock("@/components/workspace/SourcesPanel", () => ({ SourcesPanel: () => <div data-testid="sources-panel" /> }));

let api: ReturnType<typeof stubStudioApi>;
beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});
afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.unstubAllGlobals();
});

async function openOverview(config: StudioApiConfig) {
  api = stubStudioApi(config);
  renderWithApp(<App />, { route: `/app/courses/${COURSE_ID}` });
  await screen.findByRole("heading", { level: 1, name: "Intro to Machine Learning" });
}
/** Every user-facing way of writing the persisted number: v7, V7, (v7), "version 7". */
const PERSISTED_7 = /\bv(?:ersion)?\s?7\b/i;

describe("Overview: one Brief version number everywhere", () => {
  it("REGRESSION: persisted 7 / display 1 - the Brief preview and the Course journey both read v1, and v7 appears nowhere", async () => {
    await openOverview({ brief: "approved", briefNumbers: { version: 7, displayNumber: 1 } });
    expect(await screen.findByText("Confirmed brief · v1")).toBeInTheDocument(); // the preview (CSS capitalises it to "V1")
    await waitFor(() => expect(screen.getByText(/Confirmed \(v1\)/)).toBeInTheDocument()); // the journey's Brief row
    expect(document.body.textContent ?? "").not.toMatch(PERSISTED_7);
  });

  it("after a renumbering the two always agree (persisted 9 / display 3)", async () => {
    await openOverview({ brief: "approved", briefNumbers: { version: 9, displayNumber: 3 } });
    expect(await screen.findByText("Confirmed brief · v3")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Confirmed \(v3\)/)).toBeInTheDocument());
    expect(document.body.textContent ?? "").not.toMatch(/\bv(?:ersion)?\s?9\b/i);
  });

  it("when the history cannot be read, nothing invents a number: the journey says Confirmed and the persisted 7 is never shown", async () => {
    await openOverview({ brief: "approved", briefNumbers: { version: 7, displayNumber: 1 }, briefHistory: "error" });
    await waitFor(() => expect(api.requests.some((r) => r.endsWith("/canonical-brief/versions"))).toBe(true));
    await waitFor(() => expect(screen.getAllByText(/^Confirmed$/).length).toBeGreaterThan(0));
    expect(screen.queryByText(/Confirmed brief · v/)).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(PERSISTED_7);
  });

  it("a history snapshot that omits the confirmed version shows no number in either place", async () => {
    await openOverview({ brief: "approved", briefNumbers: { version: 7, displayNumber: 1 }, briefHistory: "omits_confirmed" });
    await waitFor(() => expect(screen.getAllByText(/^Confirmed$/).length).toBeGreaterThan(0));
    expect(screen.queryByText(/Confirmed brief · v/)).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(PERSISTED_7);
  });
});
