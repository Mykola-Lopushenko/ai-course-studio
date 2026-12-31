import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AiRecommendation, RecommendationDecision } from "@ai-course-builder/shared";
import { ClarificationRow, RecommendationRow } from "./BriefReview";

/**
 * UX-3C.5CD.R5.FIX F1/F2. Decision integrity of one recommendation row. PREPARED, NOT RUN by the implementer (Vitest unavailable in the authoring
 * environment). The browser finding: a recommendation suggested 10 minutes, the user edited it to 12 and saved, and the still-visible primary Accept
 * replaced 12 with 10. A resolved row must never offer a bare Accept; a change of decision is offered only with a label saying what it changes.
 */
const rec: AiRecommendation = { key: "rec-1", kind: "recommendation", summary: "Keep lessons short", suggestedValueJson: { preferredLessonMinutes: 10 } };
const now = "2026-01-01T00:00:00.000Z";
function decision(action: RecommendationDecision["action"], editedValueJson: Record<string, unknown> | null = null): RecommendationDecision {
  return { id: "dec-1", canonicalBriefVersionId: "brief-1", recommendationKey: "rec-1", action, editedValueJson, decidedAt: action === "pending" ? null : now, createdAt: now } as RecommendationDecision;
}
function setup(d: RecommendationDecision, over: Partial<Parameters<typeof RecommendationRow>[0]> = {}) {
  const onDecide = vi.fn().mockResolvedValue(true);
  render(
    <ul>
      <RecommendationRow recommendation={rec} decision={d} onDecide={onDecide} busy={false} pendingKind={null} error={null} onClearError={vi.fn()} {...over} />
    </ul>,
  );
  return onDecide;
}
const names = () => screen.getAllByRole("button").map((b) => b.textContent?.trim());

describe("recommendation actions follow the persisted decision", () => {
  it("pending: Accept, Edit and Dismiss", () => {
    setup(decision("pending"));
    expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeEnabled();
  });

  it("edited (10 -> 12): shows the edited value, offers NO plain Accept, and a change back to the suggestion is explicitly labelled", () => {
    const onDecide = setup(decision("edited", { preferredLessonMinutes: 12 }));
    expect(screen.getByText("Edited")).toBeInTheDocument();
    expect(screen.getByText("Your edited value")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^accept$/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit again" })).toBeEnabled();
    const replace = screen.getByRole("button", { name: /use the suggested value instead/i });
    expect(screen.getByText(/replaces it/i)).toBeInTheDocument();
    expect(onDecide).not.toHaveBeenCalled(); // rendering and focusing never decide anything
    fireEvent.click(replace);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith("accepted");
  });

  it("accepted: no Accept again; Edit and a labelled change to Dismiss remain", () => {
    setup(decision("accepted"));
    expect(screen.getByText("Accepted")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /accept/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Dismiss instead" })).toBeEnabled();
  });

  it("dismissed: no Dismiss again; the way back is labelled (Accept instead, Edit)", () => {
    setup(decision("ignored"));
    expect(screen.getByText("Dismissed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /dismiss/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Accept instead" })).toBeEnabled();
    expect(names()).toContain("Edit");
  });

  it("the editor starts from the SAVED edit (12), not the suggestion, and Save sends exactly one edit decision", async () => {
    const onDecide = setup(decision("edited", { preferredLessonMinutes: 12 }));
    fireEvent.click(screen.getByRole("button", { name: "Edit again" }));
    expect(screen.getByLabelText("Preferred lesson minutes")).toHaveValue("12");
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "14" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1));
    expect(onDecide).toHaveBeenCalledWith("edited", { preferredLessonMinutes: 14 });
  });
});

describe("in-flight protection and failure feedback", () => {
  it("while any Brief mutation is in flight every decision action is disabled (no duplicate or conflicting request)", () => {
    for (const d of [decision("pending"), decision("edited", { preferredLessonMinutes: 12 }), decision("accepted"), decision("ignored")]) {
      const { unmount } = render(
        <ul>
          <RecommendationRow recommendation={rec} decision={d} onDecide={vi.fn()} busy pendingKind={null} error={null} onClearError={vi.fn()} />
        </ul>,
      );
      for (const b of screen.getAllByRole("button")) expect(b).toBeDisabled();
      unmount();
    }
  });

  it("the row's own pending action reads Saving… and marks the row busy", () => {
    setup(decision("edited", { preferredLessonMinutes: 12 }), { busy: true, pendingKind: "accepted" });
    expect(screen.getByRole("button", { name: /saving/i })).toBeDisabled();
    expect(document.querySelector("li")).toHaveAttribute("aria-busy", "true");
  });

  it("a failed decision shows the error, keeps the persisted state, and shows no false 'Changes saved'", async () => {
    const onDecide = vi.fn().mockResolvedValue(false);
    setup(decision("edited", { preferredLessonMinutes: 12 }), { onDecide, error: "Could not save your decision." });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save your decision.");
    fireEvent.click(screen.getByRole("button", { name: /use the suggested value instead/i }));
    await waitFor(() => expect(onDecide).toHaveBeenCalled());
    expect(screen.queryByText("Changes saved")).not.toBeInTheDocument();
    expect(screen.getByText("Your edited value")).toBeInTheDocument();
  });
});

describe("clarification Answered state", () => {
  it("shows a labelled Answered state with the saved answer and no editable field", () => {
    render(
      <ul>
        <ClarificationRow
          question={{ id: "q-1", canonicalBriefVersionId: "brief-1", question: "Platform?", reasonContext: null, answerText: "Udemy", status: "answered", answeredAt: now, createdAt: now } as never}
          onAnswer={vi.fn()}
          busy={false}
          pendingKind={null}
          error={null}
        />
      </ul>,
    );
    expect(screen.getByText("Answered")).toBeInTheDocument();
    expect(screen.getByText("Your answer")).toBeInTheDocument();
    expect(screen.getByText("Udemy")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });
});
