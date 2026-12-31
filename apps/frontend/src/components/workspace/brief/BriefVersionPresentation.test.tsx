import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BriefAdditionalDetails } from "./BriefAdditionalDetails";
import { BriefVision } from "./BriefVision";
import { adoptedRecommendationLabel, buildBriefModel, versionStatusLabel } from "./briefModel";

/** UX-3C.5CD.R5.FIX U1/U2/U6. PREPARED, NOT RUN by the implementer. Version presentation comes from persisted metadata, never from the version number. */
const vision = { title: "T", description: null, language: "English", length: null, expertiseLevel: null };

describe("versionStatusLabel", () => {
  it("a discarded draft is labelled 'Discarded draft', never 'Out of date', whatever workflow status it kept", () => {
    expect(versionStatusLabel("stale", { discardedAt: "2026-01-01T00:00:00.000Z", role: "discarded_draft" }).label).toBe("Discarded draft");
    expect(versionStatusLabel("stale", { role: "discarded_draft" }).label).toBe("Discarded draft");
    expect(versionStatusLabel("in_review", { discardedAt: "2026-01-01T00:00:00.000Z" }).label).toBe("Discarded draft");
  });
  it("a genuinely out-of-date version is still 'Out of date'; superseded and ordinary statuses are unchanged", () => {
    expect(versionStatusLabel("stale", { role: "active_draft" }).label).toBe("Out of date");
    expect(versionStatusLabel("stale").label).toBe("Out of date");
    expect(versionStatusLabel("approved", { role: "superseded" }).label).toBe("Superseded");
    expect(versionStatusLabel("approved", { role: "current_confirmed" }).label).toBe("Confirmed");
    expect(versionStatusLabel("in_review", { role: "active_draft" }).label).toBe("In review");
  });
});

describe("BriefVision status badge", () => {
  it("shows 'Discarded draft' for a discarded version and keeps its version number as plain information", () => {
    render(<BriefVision vision={vision} version={3} status="stale" discardedAt="2026-01-01T00:00:00.000Z" role="discarded_draft" />);
    expect(screen.getByText("Discarded draft")).toBeInTheDocument();
    expect(screen.queryByText("Out of date")).not.toBeInTheDocument();
    expect(screen.getByText("Version 3")).toBeInTheDocument();
  });
});

describe("adopted recommendation labels", () => {
  it("prefers the recommendation's own summary, then a numbered human label, and never 'Rec-1'", () => {
    expect(adoptedRecommendationLabel("rec-1", { "rec-1": "Keep lessons short" }, 1)).toBe("Keep lessons short");
    expect(adoptedRecommendationLabel("rec-2", undefined, 2)).toBe("Accepted recommendation 2");
    expect(adoptedRecommendationLabel("preferredFormat", undefined, 1)).toBe("Preferred format");
  });
  it("Additional course details shows the summary (or a numbered label) as the primary label", () => {
    const model = buildBriefModel({ adoptedRecommendations: { "rec-1": { preferredLessonMinutes: 12 }, "rec-2": { x: 1 } } });
    render(<BriefAdditionalDetails model={model} recommendationSummaries={{ "rec-1": "Keep lessons short" }} />);
    fireOpen();
    expect(screen.getByText("Keep lessons short")).toBeInTheDocument();
    expect(screen.getByText("Accepted recommendation 2")).toBeInTheDocument();
    expect(screen.queryByText(/^rec[-\s]?\d/i)).not.toBeInTheDocument();
  });
});

function fireOpen() {
  const toggle = screen.queryByRole("button", { name: /additional course details/i });
  if (toggle && toggle.getAttribute("aria-expanded") === "false") toggle.click();
}
