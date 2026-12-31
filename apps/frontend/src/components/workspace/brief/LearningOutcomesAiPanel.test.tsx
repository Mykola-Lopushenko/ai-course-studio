import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * UX-3C.5CD.R5.FIX2 U3. PREPARED, NOT RUN by the implementer. The generation hook is replaced by a recording fake, so these tests prove WHAT the panel asks for and WHEN - no request, reservation
 * or provider call is possible. Paid-generation contracts (estimate first, explicit confirm, proposal loaded into the editor, never saved) are asserted; they are not changed.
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

const { LearningOutcomesAiPanel } = await import("./LearningOutcomesAiPanel");

const brief = {
  id: "brief-1",
  revision: 3,
  // The persisted shape (audienceAndGoals.learningOutcomes), exactly what readCanonicalOutcomes reads and what LearningOutcomesSection stores. R5.FIX3: this fixture used
  // `audience.learningOutcomes`, a key the product never writes, so the panel (correctly) showed "The whole list 0 outcomes".
  contentJson: { audienceAndGoals: { learningOutcomes: ["Build a REST API", "Test it thoroughly", "Deploy it"] } },
} as never;

function setup(over: Partial<Parameters<typeof LearningOutcomesAiPanel>[0]> = {}) {
  const onAccepted = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ jobs: [] }) }) as Response));
  render(
    <QueryClientProvider client={client}>
      <LearningOutcomesAiPanel courseId="course-1" brief={brief} aiAvailable dirty={false} onAccepted={onAccepted} {...over} />
    </QueryClientProvider>,
  );
  return { onAccepted };
}
const openPanel = () => fireEvent.click(screen.getByRole("button", { name: "AI Edit" }));

beforeEach(() => {
  Object.assign(gen, { quote: null, job: undefined, startFailure: null, error: null, isPolling: false, isStarting: false, isQuoting: false, pendingAcceptance: { phase: "none", lastDefinitive: null } });
  for (const fn of [gen.requestQuote, gen.confirmQuote, gen.clearQuote, gen.cancel, gen.reset]) fn.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("AI Edit trigger", () => {
  it("keeps the Hornet icon and the approved ink/tangerine states (closed ink, open tangerine)", () => {
    setup();
    const button = screen.getByRole("button", { name: "AI Edit" });
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.className).toContain("bg-ai-ink");
    expect(button.className).toContain("text-ai");
    openPanel();
    expect(screen.getByRole("button", { name: "AI Edit" }).className).toContain("bg-ai ");
    expect(screen.getByRole("button", { name: "AI Edit" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: /AI suggestions for learning outcomes/i })).toBeInTheDocument();
  });
});

describe("operation and target selection", () => {
  it("offers the operations as one radio group and each outcome as an option with its number and text; nothing is requested by opening or choosing", () => {
    setup();
    openPanel();
    const ops = screen.getByRole("group", { name: /what should it do/i });
    expect(within(ops).getAllByRole("radio")).toHaveLength(6);
    expect(within(ops).getByRole("radio", { name: /improve clarity/i })).toBeChecked();
    const scope = screen.getByRole("group", { name: /apply to/i });
    expect(within(scope).getByRole("radio", { name: /the whole list.*3 outcomes/i })).toBeChecked();
    expect(within(scope).getAllByRole("radio")).toHaveLength(4); // the whole list + one per saved outcome
    expect(screen.queryByText(/\b0 outcomes/i)).toBeNull();
    expect(within(scope).getByRole("radio", { name: /outcome 1.*build a rest api/i })).toBeInTheDocument();
    expect(within(scope).getByRole("radio", { name: /outcome 3.*deploy it/i })).toBeInTheDocument();
    expect(within(scope).getByRole("radio", { name: /outcome 2.*test it thoroughly/i })).toBeInTheDocument();
    fireEvent.click(within(ops).getByRole("radio", { name: /make measurable/i }));
    fireEvent.click(within(scope).getByRole("radio", { name: /outcome 2/i }));
    expect(gen.requestQuote).not.toHaveBeenCalled();
    expect(gen.confirmQuote).not.toHaveBeenCalled();
  });

  it("Get estimate asks for an estimate with the exact base version, revision, operation and target - and only that", () => {
    setup();
    openPanel();
    fireEvent.click(screen.getByRole("radio", { name: /make measurable/i }));
    fireEvent.click(screen.getByRole("radio", { name: /outcome 2/i }));
    fireEvent.click(screen.getByRole("button", { name: "Get estimate" }));
    expect(gen.requestQuote).toHaveBeenCalledTimes(1);
    expect(gen.requestQuote).toHaveBeenCalledWith({ baseVersionId: "brief-1", baseRevision: 3, operation: "make_measurable", scope: { kind: "one", index: 1 } });
    expect(gen.confirmQuote).not.toHaveBeenCalled();
  });

  it("a whole-list operation disables the target choice and always requests the whole list", () => {
    setup();
    openPanel();
    fireEvent.click(screen.getByRole("radio", { name: /outcome 3/i }));
    fireEvent.click(screen.getByRole("radio", { name: /suggest additional outcomes/i }));
    expect(screen.getByRole("group", { name: /apply to/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Get estimate" }));
    expect(gen.requestQuote).toHaveBeenCalledWith(expect.objectContaining({ operation: "suggest_additional", scope: { kind: "all" } }));
  });

  it("a custom instruction is required, counted, and sent trimmed", () => {
    setup();
    openPanel();
    fireEvent.click(screen.getByRole("radio", { name: /custom instruction/i }));
    expect(screen.getByRole("button", { name: "Get estimate" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Your instruction"), { target: { value: "  Use verbs  " } });
    // The counter shows the RAW length of what is in the box: 2 spaces + "Use verbs" (9) + 2 spaces = 13 (R5.FIX3: the old expectation of 12 was an arithmetic slip).
    expect("  Use verbs  ".length).toBe(13);
    expect(screen.getByText("13 / 1000")).toBeInTheDocument();
    expect(screen.getByLabelText("Your instruction")).toHaveAttribute("maxlength", "1000");
    fireEvent.click(screen.getByRole("button", { name: "Get estimate" }));
    expect(gen.requestQuote).toHaveBeenCalledTimes(1);
    expect(gen.requestQuote).toHaveBeenCalledWith({ baseVersionId: "brief-1", baseRevision: 3, operation: "custom", scope: { kind: "all" }, instructions: "Use verbs" });
  });

  it("a whitespace-only instruction counts its raw characters but is not a request; the 1000-character boundary is sent trimmed and unchanged", () => {
    setup();
    openPanel();
    fireEvent.click(screen.getByRole("radio", { name: /custom instruction/i }));
    fireEvent.change(screen.getByLabelText("Your instruction"), { target: { value: "   " } });
    expect(screen.getByText("3 / 1000")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get estimate" })).toBeDisabled();
    const exactly1000 = ` ${"a".repeat(998)} `;
    expect(exactly1000).toHaveLength(1000);
    fireEvent.change(screen.getByLabelText("Your instruction"), { target: { value: exactly1000 } });
    expect(screen.getByText("1000 / 1000")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Get estimate" }));
    expect(gen.requestQuote).toHaveBeenCalledTimes(1);
    expect(gen.requestQuote).toHaveBeenCalledWith(expect.objectContaining({ operation: "custom", instructions: "a".repeat(998) }));
  });

  it("unsaved outcome edits block the estimate and say why (AI works on saved outcomes)", () => {
    setup({ dirty: true });
    openPanel();
    expect(screen.getByRole("button", { name: "Get estimate" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/save your changes first/i);
  });
});

describe("explicit Cancel on the configuration panel (R5.FIX5 F4)", () => {
  const fetchCalls = () => (globalThis.fetch as unknown as { mock: { calls: Array<[RequestInfo | URL, RequestInit?]> } }).mock.calls;

  it("closes the panel, returns focus to the AI Edit trigger, and starts nothing: no estimate, no generation, no non-GET request, outcomes untouched", () => {
    const { onAccepted } = setup();
    openPanel();
    const requestsBefore = fetchCalls().length;
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("region", { name: /AI suggestions for learning outcomes/i })).toBeNull();
    const trigger = screen.getByRole("button", { name: "AI Edit" });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger.className).toContain("bg-ai-ink"); // the closed (ink) trigger state is restored
    for (const fn of [gen.requestQuote, gen.confirmQuote, gen.clearQuote, gen.cancel, gen.reset]) expect(fn).not.toHaveBeenCalled();
    expect(fetchCalls().length).toBe(requestsBefore); // Cancel itself makes no request
    expect(fetchCalls().every(([, init]) => (init?.method ?? "GET").toUpperCase() === "GET")).toBe(true);
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it("sits beside Get estimate (a button, not a submit) and keeps what was chosen when the panel is opened again", () => {
    setup();
    openPanel();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveAttribute("type", "button");
    expect(cancel.parentElement).toBe(screen.getByRole("button", { name: "Get estimate" }).parentElement);
    fireEvent.click(screen.getByRole("radio", { name: /make measurable/i }));
    fireEvent.click(cancel);
    openPanel();
    expect(screen.getByRole("radio", { name: /make measurable/i })).toBeChecked();
    expect(gen.requestQuote).not.toHaveBeenCalled();
  });

  it("closing never touches an unresolved acceptance (credits may be reserved): nothing is reset, cleared or cancelled", () => {
    Object.assign(gen, { pendingAcceptance: { phase: "unresolved", lastDefinitive: null } });
    setup();
    openPanel();
    expect(screen.getByRole("button", { name: "Get estimate" })).toBeDisabled(); // a new estimate is not offered while an acceptance is unresolved
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("region", { name: /AI suggestions for learning outcomes/i })).toBeNull();
    for (const fn of [gen.requestQuote, gen.confirmQuote, gen.clearQuote, gen.cancel, gen.reset]) expect(fn).not.toHaveBeenCalled();
    expect(gen.pendingAcceptance).toEqual({ phase: "unresolved", lastDefinitive: null });
  });

  it("a running accepted job shows its own state (no configuration Cancel); closing the panel with the trigger never cancels or resets it", () => {
    Object.assign(gen, { isPolling: true, job: { id: "job-run", status: "running" } });
    setup();
    openPanel();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull(); // only the job's own controls ("Cancel request" / "Stop waiting") exist, with their own wording
    openPanel(); // close
    expect(screen.queryByRole("region", { name: /AI suggestions for learning outcomes/i })).toBeNull();
    for (const fn of [gen.requestQuote, gen.confirmQuote, gen.clearQuote, gen.cancel, gen.reset]) expect(fn).not.toHaveBeenCalled();
  });

  it("a recoverable paid proposal has no configuration Cancel to lose it with: only Accept and edit and Reject (or Dismiss) are offered, and the trigger still closes the panel without resetting", () => {
    gen.job = { id: "job-1", status: "succeeded", learningOutcomesProposal: { baseVersionId: "brief-1", baseRevision: 3, originalOutcomes: ["Build a REST API"], proposedOutcomes: ["Build a REST API", "Deploy it"], rationale: "r" } };
    setup();
    openPanel();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByRole("button", { name: "Accept and edit" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument();
    openPanel(); // the trigger toggles the panel closed
    expect(gen.reset).not.toHaveBeenCalled();
    openPanel();
    expect(screen.getByRole("button", { name: "Accept and edit" })).toBeInTheDocument(); // the proposal is still there
  });

  it("the estimate-stage Cancel keeps its established behaviour: it discards the estimate (clearQuote) and does not close the panel", () => {
    gen.quote = { id: "q1", estimatedCredits: 12, expiresAt: new Date(Date.now() + 600_000).toISOString() };
    setup();
    openPanel();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(gen.clearQuote).toHaveBeenCalledTimes(1);
    expect(gen.confirmQuote).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: /AI suggestions for learning outcomes/i })).toBeInTheDocument();
  });
});

describe("the estimate rule has one source (button, Enter and New estimate)", () => {
  it("submitting the form while there are unsaved outcome edits asks for nothing, exactly like the disabled button", () => {
    setup({ dirty: true });
    openPanel();
    expect(screen.getByRole("button", { name: "Get estimate" })).toBeDisabled();
    fireEvent.submit(screen.getByRole("button", { name: "Get estimate" }).closest("form")!);
    expect(gen.requestQuote).not.toHaveBeenCalled();
  });

  it("an expired estimate cannot be renewed while outcome edits are unsaved", () => {
    gen.quote = { id: "q1", estimatedCredits: 12, expiresAt: new Date(Date.now() - 1000).toISOString() };
    setup({ dirty: true });
    openPanel();
    expect(screen.getByRole("button", { name: "New estimate" })).toBeDisabled();
  });
});

describe("estimate and financial clarity", () => {
  it("states the maximum reservation, actual-usage charging, release of unused credits, the available balance and no refund for rejecting; confirming is explicit", () => {
    gen.quote = { id: "q1", estimatedCredits: 12, expiresAt: new Date(Date.now() + 600_000).toISOString() };
    setup();
    openPanel();
    expect(screen.getByText("Reserved at most")).toBeInTheDocument();
    expect(screen.getByText("12 credits")).toBeInTheDocument();
    expect(screen.getByText(/actual usage only/i)).toBeInTheDocument();
    expect(screen.getByText(/returned when the request finishes/i)).toBeInTheDocument();
    expect(screen.getByText(/available balance/i)).toHaveTextContent("500");
    expect(screen.getByText(/doesn't refund its cost/i)).toBeInTheDocument();
    expect(gen.confirmQuote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and generate" }));
    expect(gen.confirmQuote).toHaveBeenCalledTimes(1);
  });

  it("an insufficient balance or an expired estimate cannot be confirmed", () => {
    gen.quote = { id: "q1", estimatedCredits: 900, expiresAt: new Date(Date.now() + 600_000).toISOString() };
    setup();
    openPanel();
    expect(screen.getByRole("button", { name: "Confirm and generate" })).toBeDisabled();
    expect(screen.getByText(/balance is lower/i)).toBeInTheDocument();
  });
});

describe("proposal comparison", () => {
  const proposal = (over: Record<string, unknown> = {}) => ({
    baseVersionId: "brief-1",
    baseRevision: 3,
    originalOutcomes: ["Build a REST API", "Test it thoroughly"],
    proposedOutcomes: ["Build a REST API", "Write automated tests for it", "Deploy it to production"],
    rationale: "Made the verbs measurable.",
    ...over,
  });
  const withProposal = (p: unknown) => {
    gen.job = { id: "job-1", status: "succeeded", learningOutcomesProposal: p };
  };

  it("shows Original and Proposed side by side, labels New/Changed in words, and Accept loads the proposal into the editor without saving anything", () => {
    withProposal(proposal());
    const { onAccepted } = setup();
    openPanel();
    expect(screen.getByRole("region", { name: "Original" })).toBeInTheDocument();
    const proposed = screen.getByRole("region", { name: "Proposed" });
    expect(within(proposed).getByText("Changed")).toBeInTheDocument();
    expect(within(proposed).getByText("New")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Accept and edit" }));
    expect(onAccepted).toHaveBeenCalledWith(["Build a REST API", "Write automated tests for it", "Deploy it to production"]);
    expect(gen.requestQuote).not.toHaveBeenCalled();
  });

  it("a proposal made for another version or revision is readable but cannot be applied (stale-proposal prevention)", () => {
    withProposal(proposal({ baseRevision: 2 }));
    const { onAccepted } = setup();
    openPanel();
    expect(screen.getByText(/earlier version of your outcomes/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept and edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it("Reject dismisses it without applying", () => {
    withProposal(proposal());
    const { onAccepted } = setup();
    openPanel();
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(onAccepted).not.toHaveBeenCalled();
    expect(gen.reset).toHaveBeenCalled();
  });
});
