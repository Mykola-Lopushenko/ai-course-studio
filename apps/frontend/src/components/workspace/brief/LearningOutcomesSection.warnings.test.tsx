import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CanonicalBriefVersion } from "@ai-course-builder/shared";
import { LearningOutcomesSection } from "./LearningOutcomesSection";

/**
 * UX-3C.5CD.R5.FIX2 F3/U5. PREPARED, NOT RUN by the implementer. One message per situation, local edits never discarded implicitly, and no false "changed elsewhere" while this
 * editor's OWN save is in flight (its refetch renders the new revision before the save settles).
 */
const now = "2026-12-16T00:00:00.000Z";
function brief(revision: number, outcomes = ["Explain A", "Apply B"]): CanonicalBriefVersion {
  return {
    id: "v2", courseId: "course-1", version: 2, status: "in_review", basisBriefVersionId: "snap-1",
    contentJson: { audienceAndGoals: { learningOutcomes: outcomes } }, aiAnalysisJson: [], recommendationDecisions: [], clarificationQuestions: [],
    confirmedAt: null, createdAt: now, revision, seedProvenance: null, discardedAt: null,
  } as unknown as CanonicalBriefVersion;
}
const CHANGED = /changed elsewhere while you were editing/i;

function mount(props: Partial<React.ComponentProps<typeof LearningOutcomesSection>> = {}, b = brief(3)) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (current: CanonicalBriefVersion, extra: Partial<React.ComponentProps<typeof LearningOutcomesSection>> = {}) => (
    <QueryClientProvider client={client}>
      <LearningOutcomesSection courseId="course-1" brief={current} readOnly={{ reason: null }} aiAvailable={false} busy={false} {...props} {...extra} />
    </QueryClientProvider>
  );
  const view = render(tree(b));
  return { ...view, again: (current: CanonicalBriefVersion, extra?: Partial<React.ComponentProps<typeof LearningOutcomesSection>>) => view.rerender(tree(current, extra)) };
}
const startEdit = () => {
  fireEvent.click(screen.getByRole("button", { name: /edit outcomes/i }));
  fireEvent.change(screen.getByLabelText("Learning outcome 1"), { target: { value: "Explain A clearly" } });
};
afterEach(() => vi.unstubAllGlobals());

describe("editor warnings", () => {
  it("a genuine change of the draft while editing shows ONE banner with an explicit way forward, keeps the edit, and pauses Save", () => {
    const { again } = mount();
    startEdit();
    again(brief(4));
    expect(screen.getAllByRole("alert").filter((a) => CHANGED.test(a.textContent ?? ""))).toHaveLength(1);
    expect(screen.getByLabelText("Learning outcome 1")).toHaveValue("Explain A clearly");
    expect(screen.getByRole("button", { name: /^save draft$/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /discard my edits and load the latest/i })).toBeInTheDocument();
    expect(screen.getByText(/saving is paused/i)).toBeInTheDocument();
  });

  it("when the page already shows its own external-change notice the editor adds no second banner, still pauses Save and says why", () => {
    const { again } = mount({ externalChange: true });
    startEdit();
    again(brief(4), { externalChange: true });
    expect(screen.queryByText(CHANGED)).toBeNull();
    expect(screen.getByRole("button", { name: /^save draft$/i })).toBeDisabled();
    expect(screen.getByText(/saving is paused/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Learning outcome 1")).toHaveValue("Explain A clearly");
  });

  it("the discard is explicit: only the labelled button drops the local edit", () => {
    const { again } = mount();
    startEdit();
    again(brief(4));
    fireEvent.click(screen.getByRole("button", { name: /discard my edits and load the latest/i }));
    expect(screen.queryByLabelText("Learning outcome 1")).toBeNull(); // back to the read-only list
  });
});

describe("own save ordering", () => {
  it("while this editor's save is in flight, the refetched newer revision does NOT show the 'changed elsewhere' banner; the write window is opened before the request and closed after it settles", async () => {
    const order: string[] = [];
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        order.push("request");
        await gate;
        return { ok: true, status: 200, json: async () => ({ canonicalBrief: brief(4, ["Explain A clearly", "Apply B"]) }) } as Response;
      }),
    );
    const start = vi.fn(() => {
      order.push("start");
      return () => order.push("end");
    });
    const own = vi.fn(() => order.push("own"));
    const { again } = mount({ onOwnWriteStart: start, onOwnWrite: own });
    startEdit();
    fireEvent.click(screen.getByRole("button", { name: /^save draft$/i }));
    await act(async () => {});
    again(brief(4, ["Explain A clearly", "Apply B"]), { onOwnWriteStart: start, onOwnWrite: own }); // the refetch lands first
    expect(screen.queryByText(CHANGED)).toBeNull();
    await act(async () => finish());
    expect(order.indexOf("start")).toBeLessThan(order.indexOf("request"));
    expect(order.indexOf("own")).toBeLessThan(order.indexOf("end")); // acknowledged before the window closes
  });

  it("a refused save (revision conflict) shows its own single explanation, not a second banner", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ error: { code: "CANONICAL_REVISION_CONFLICT", message: "conflict" } }) }) as Response),
    );
    const { again } = mount();
    startEdit();
    fireEvent.click(screen.getByRole("button", { name: /^save draft$/i }));
    await act(async () => {});
    again(brief(4));
    const alerts = screen.getAllByRole("alert").map((a) => a.textContent ?? "");
    expect(alerts.filter((t) => /changed somewhere else|changed elsewhere/i.test(t))).toHaveLength(1);
    expect(screen.getByLabelText("Learning outcome 1")).toHaveValue("Explain A clearly"); // never discarded implicitly
  });
});
