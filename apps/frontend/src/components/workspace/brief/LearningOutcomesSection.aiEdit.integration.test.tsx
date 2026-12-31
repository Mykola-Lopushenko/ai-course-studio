import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CanonicalBriefVersion } from "@ai-course-builder/shared";

/**
 * UX-3C.5CD.R5.FIX3. PREPARED, NOT RUN by the implementer (Vitest is unavailable in the authoring environment).
 * Integration of the REAL parent LearningOutcomesSection with the REAL AI Edit panel: the saved, authoritative outcomes of the Brief (audienceAndGoals.learningOutcomes) are what
 * AI Edit offers, numbers and targets. Only the generation hook (no request, reservation or provider call is possible), the balance and the pending-acceptance notice are replaced.
 */
const gen = {
  quote: null as unknown,
  job: undefined as unknown,
  startFailure: null as unknown,
  error: null as string | null,
  isPolling: false,
  isStarting: false,
  isQuoting: false,
  isCancelling: false,
  cancelNotice: null,
  pendingAcceptance: { phase: "none", lastDefinitive: null },
  requestQuote: vi.fn(),
  confirmQuote: vi.fn(),
  clearQuote: vi.fn(),
  cancel: vi.fn(),
  reset: vi.fn(),
};
vi.mock("@/hooks/useGeneration", () => ({ useStartGeneration: () => gen }));
vi.mock("@/hooks/useBilling", () => ({ useWorkspaceBalance: () => ({ data: { balance: { availableCredits: 500 } } }) }));
vi.mock("./PendingAcceptanceNotice", () => ({ PendingAcceptanceNotice: () => null }));

const { LearningOutcomesSection } = await import("./LearningOutcomesSection");

const now = "2026-12-16T00:00:00.000Z";
function savedBrief(outcomes: string[], revision = 7): CanonicalBriefVersion {
  return {
    id: "brief-9",
    courseId: "course-1",
    version: 4,
    status: "in_review",
    basisBriefVersionId: "snap-1",
    contentJson: { audienceAndGoals: { learningOutcomes: outcomes } },
    aiAnalysisJson: [],
    recommendationDecisions: [],
    clarificationQuestions: [],
    confirmedAt: null,
    createdAt: now,
    revision,
    seedProvenance: null,
    discardedAt: null,
  } as unknown as CanonicalBriefVersion;
}
function mount(brief: CanonicalBriefVersion) {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ jobs: [] }) }) as Response));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LearningOutcomesSection courseId="course-1" brief={brief} readOnly={{ reason: null }} aiAvailable busy={false} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  Object.assign(gen, { quote: null, job: undefined, startFailure: null, error: null });
  for (const fn of [gen.requestQuote, gen.confirmQuote, gen.clearQuote, gen.cancel, gen.reset]) fn.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("LearningOutcomesSection -> AI Edit receives the saved outcomes", () => {
  it("lists every saved outcome, numbered, as an individual target, and never reports zero outcomes", () => {
    mount(savedBrief(["Explain A", "Apply B", "Evaluate C"]));
    fireEvent.click(screen.getByRole("button", { name: "AI Edit" }));
    const scope = screen.getByRole("group", { name: /apply to/i });
    expect(within(scope).getByRole("radio", { name: /the whole list.*3 outcomes/i })).toBeChecked();
    expect(within(scope).getAllByRole("radio")).toHaveLength(4);
    expect(within(scope).getByRole("radio", { name: /outcome 1.*explain a/i })).toBeInTheDocument();
    expect(within(scope).getByRole("radio", { name: /outcome 2.*apply b/i })).toBeInTheDocument();
    expect(within(scope).getByRole("radio", { name: /outcome 3.*evaluate c/i })).toBeInTheDocument();
    expect(screen.queryByText(/\b0 outcomes/i)).toBeNull();
    // Opening the panel and choosing options asks for nothing.
    expect(gen.requestQuote).not.toHaveBeenCalled();
    expect(gen.confirmQuote).not.toHaveBeenCalled();
  });

  it("an estimate for one outcome carries that outcome's index and the Brief's exact id and revision", () => {
    mount(savedBrief(["Explain A", "Apply B", "Evaluate C"], 7));
    fireEvent.click(screen.getByRole("button", { name: "AI Edit" }));
    fireEvent.click(screen.getByRole("radio", { name: /make measurable/i }));
    fireEvent.click(screen.getByRole("radio", { name: /outcome 3.*evaluate c/i }));
    fireEvent.click(screen.getByRole("button", { name: "Get estimate" }));
    expect(gen.requestQuote).toHaveBeenCalledTimes(1);
    expect(gen.requestQuote).toHaveBeenCalledWith({ baseVersionId: "brief-9", baseRevision: 7, operation: "make_measurable", scope: { kind: "one", index: 2 } });
  });

  it("unsaved outcome edits are never the AI target: while editing AI Edit is withdrawn and nothing is requested; after cancelling it works on the SAVED outcomes only", () => {
    mount(savedBrief(["Explain A", "Apply B"]));
    fireEvent.click(screen.getByRole("button", { name: /edit outcomes/i }));
    fireEvent.change(screen.getByLabelText("Learning outcome 1"), { target: { value: "Explain A differently" } });
    // The parent hides the AI controls for the whole editing session (the unsaved text is not an authoritative target).
    expect(screen.queryByRole("button", { name: "AI Edit" })).toBeNull();
    expect(gen.requestQuote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "AI Edit" }));
    const scope = screen.getByRole("group", { name: /apply to/i });
    expect(within(scope).getByRole("radio", { name: /outcome 1.*explain a(?! differently)/i })).toBeInTheDocument();
    expect(within(scope).queryByText(/differently/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get estimate" }));
    expect(gen.requestQuote).toHaveBeenCalledTimes(1);
    expect(gen.requestQuote).toHaveBeenCalledWith({ baseVersionId: "brief-9", baseRevision: 7, operation: "improve_clarity", scope: { kind: "all" } });
  });

  it("an empty saved outcomes list cannot produce an estimate or a paid generation, by the button or by pressing Enter in the instruction box", () => {
    mount(savedBrief([]));
    fireEvent.click(screen.getByRole("button", { name: "AI Edit" }));
    const scope = screen.getByRole("group", { name: /apply to/i });
    expect(within(scope).getByRole("radio", { name: /the whole list.*0 outcomes/i })).toBeInTheDocument();
    expect(within(scope).getAllByRole("radio")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Get estimate" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: /custom instruction/i }));
    fireEvent.change(screen.getByLabelText("Your instruction"), { target: { value: "Add outcomes" } });
    expect(screen.getByRole("button", { name: "Get estimate" })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText("Your instruction").closest("form")!); // what Enter does: the form's own handler must refuse as well
    expect(gen.requestQuote).not.toHaveBeenCalled();
    expect(gen.confirmQuote).not.toHaveBeenCalled();
  });
});
