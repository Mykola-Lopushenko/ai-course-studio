import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CanonicalBriefVersion } from "@ai-course-builder/shared";
import { LearningOutcomesSection } from "./LearningOutcomesSection";

/** UX-3C.5C/5D. Component tests of the manual Learning Outcomes editor. The network is stubbed; nothing real is called. */
const now = "2026-12-16T00:00:00.000Z";
function brief(o: Partial<CanonicalBriefVersion> & { outcomes?: string[] } = {}): CanonicalBriefVersion {
  return {
    id: o.id ?? "v2",
    courseId: "course-1",
    version: o.version ?? 2,
    status: o.status ?? "in_review",
    basisBriefVersionId: "snap-1",
    contentJson: { audienceAndGoals: { learningOutcomes: o.outcomes ?? ["Explain A", "Apply B"] } },
    aiAnalysisJson: [],
    recommendationDecisions: [],
    clarificationQuestions: [],
    confirmedAt: null,
    createdAt: now,
    revision: o.revision ?? 3,
    seedProvenance: o.seedProvenance ?? null,
    discardedAt: null,
  } as unknown as CanonicalBriefVersion;
}

function mount(props: Partial<React.ComponentProps<typeof LearningOutcomesSection>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LearningOutcomesSection courseId="course-1" brief={brief()} readOnly={{ reason: null }} aiAvailable={false} busy={false} {...props} />
    </QueryClientProvider>,
  );
}

function stubFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: (init?.method ?? "GET").toUpperCase(), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const r = handler(url, init);
      return { ok: r.status < 400, status: r.status, json: async () => r.body } as Response;
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("LearningOutcomesSection", () => {
  it("shows numbered outcomes and an honest AI-unavailable note (no paid CTA)", () => {
    mount();
    expect(screen.getByText("01")).toBeInTheDocument();
    // The visible outcome is split for the approved leading-verb emphasis (<strong>Apply</strong><span> B</span>): assert the COMPLETE text through its semantic container, and the emphasis itself.
    const items = within(screen.getByRole("list", { name: "Learning outcomes" })).getAllByRole("listitem");
    const second = items[1]!.querySelector("p")!;
    expect(second).toHaveTextContent(/^Apply B$/);
    expect(within(second).getByText("Apply").tagName).toBe("STRONG");
    expect(screen.getByTestId("outcomes-ai-unavailable")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /ai edit/i })).toBeNull();
  });

  it("is read-only when the caller says so (archived / historical)", () => {
    mount({ readOnly: { reason: "This course is archived, so its brief is read-only." } });
    expect(screen.queryByRole("button", { name: /edit outcomes/i })).toBeNull();
    expect(screen.getByTestId("outcomes-readonly-reason")).toHaveTextContent("archived");
  });

  it("saves with the base id and revision the edit started from, and only after explicit Save", async () => {
    const calls = stubFetch(() => ({ status: 200, body: { outcome: "updated_draft", canonicalBrief: brief({ revision: 4 }) } }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: /edit outcomes/i }));
    fireEvent.change(screen.getByLabelText("Learning outcome 2"), { target: { value: "Apply B well" } });
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1));
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ baseVersionId: "v2", expectedRevision: 3, outcomes: ["Explain A", "Apply B well"] });
  });

  it("reorders with the keyboard-accessible buttons and announces it", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: /edit outcomes/i }));
    fireEvent.click(screen.getByRole("button", { name: "Move outcome 1 down" }));
    expect((screen.getByLabelText("Learning outcome 1") as HTMLTextAreaElement).value).toBe("Apply B");
    // Two live regions exist while editing, each with its own name: the editing status ("Unsaved changes") and the reorder announcement. Query the announcement region by name.
    expect(screen.getByRole("status", { name: "Outcome list announcements" })).toHaveTextContent("Outcome moved to position 2 of 2.");
    expect(screen.getByRole("status", { name: "Editing status" })).toHaveTextContent("Unsaved changes");
  });

  it("refuses to save an empty outcome and says which one", async () => {
    const calls = stubFetch(() => ({ status: 200, body: {} }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: /edit outcomes/i }));
    fireEvent.change(screen.getByLabelText("Learning outcome 1"), { target: { value: "  " } });
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    expect(await screen.findByText(/outcome 01 is empty/i)).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("keeps the local edits when a save fails", async () => {
    stubFetch(() => ({ status: 500, body: { error: { message: "boom" } } }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: /edit outcomes/i }));
    fireEvent.change(screen.getByLabelText("Learning outcome 1"), { target: { value: "Changed" } });
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    expect(await screen.findByText(/your edits are still here/i)).toBeInTheDocument();
    expect((screen.getByLabelText("Learning outcome 1") as HTMLTextAreaElement).value).toBe("Changed");
  });

  it("reports a revision conflict without overwriting or dropping the local edits", async () => {
    stubFetch(() => ({ status: 409, body: { error: { code: "CANONICAL_REVISION_CONFLICT", message: "changed" } } }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: /edit outcomes/i }));
    fireEvent.change(screen.getByLabelText("Learning outcome 1"), { target: { value: "Mine" } });
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    expect(await screen.findByText(/nothing was overwritten/i)).toBeInTheDocument();
    expect((screen.getByLabelText("Learning outcome 1") as HTMLTextAreaElement).value).toBe("Mine");
  });

  it("a confirmed brief says that saving creates a draft and leaves the confirmed brief in effect", () => {
    mount({ brief: brief({ id: "v1", version: 1, status: "approved" }) });
    expect(screen.getByText(/saving creates a draft/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /edit outcomes/i }));
    expect(screen.getByRole("button", { name: /save as draft/i })).toBeInTheDocument();
  });

  it("presents both sides of an unresolved conflict and blocks plain editing until it is resolved", () => {
    const seedProvenance = {
      outcomes: { decision: "conflict", conflict: { reason: "BOTH_CHANGED", setupOutcomes: ["From setup"], briefOutcomes: ["From brief"] }, resolution: null },
    };
    mount({ brief: brief({ seedProvenance: seedProvenance as never }) });
    expect(screen.getByText("From setup")).toBeInTheDocument();
    expect(screen.getByText("From brief")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^edit outcomes$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /use updated setup outcomes/i })).toBeInTheDocument();
  });
});
