import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CourseIntakeDraft } from "@ai-course-builder/shared";
import { courseFixture } from "../../../tests/studioHelpers";
import { IntakeReview, formatLanguage } from "./IntakeReview";
import { columnsFromCourse, type ColumnFields } from "./intakeModel";

/** Presentation tests for the Review step (jsdom checks structure and content, not layout, colour or responsiveness). */

const DRAFT: CourseIntakeDraft = {
  audienceAndGoals: { audienceExpertiseLevel: "intermediate", learningOutcomes: ["Write a brief", "Price a project"], commercialGoal: "Grow a mailing list" },
  styleAndConstraints: { teachingStyle: "Practical" },
};

function columns(overrides: Partial<ColumnFields> = {}): ColumnFields {
  return {
    ...columnsFromCourse(
      courseFixture({ title: "Contracts for Freelancers", description: "Learn to read client contracts.", language: "en", estimatedLengthHours: 4, destinationPlatform: "udemy", targetAudience: "Freelance designers", format: null }),
    ),
    ...overrides,
  };
}

function show(cols: ColumnFields = columns(), draft: CourseIntakeDraft = DRAFT) {
  const onEdit = vi.fn();
  const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
  render(
    <form onSubmit={onSubmit}>
      <IntakeReview columns={cols} draft={draft} onEdit={onEdit} />
    </form>,
  );
  return { onEdit, onSubmit };
}

const region = (name: string) => screen.getByRole("region", { name });

describe("course summary", () => {
  it("shows the actual draft values, with the language as a readable name", () => {
    show();
    const summary = region("Course summary");
    expect(within(summary).getByRole("heading", { level: 3, name: "Contracts for Freelancers" })).toBeInTheDocument();
    expect(within(summary).getByText("Learn to read client contracts.")).toBeInTheDocument();
    expect(within(summary).getByText("4 hours")).toBeInTheDocument();
    expect(within(summary).getByText("English")).toBeInTheDocument();
    expect(within(summary).getByText("Intermediate")).toBeInTheDocument();
    expect(within(summary).getByText("Udemy")).toBeInTheDocument();
  });

  it("formats recognised language codes and leaves everything else exactly as typed", () => {
    expect(formatLanguage("en")).toBe("English");
    expect(formatLanguage("es")).toBe("Spanish");
    expect(formatLanguage("fr")).toBe("French");
    expect(formatLanguage("English")).toBe("English");
    expect(formatLanguage("Klingon (tlh)")).toBe("Klingon (tlh)");
    expect(formatLanguage("  Español  ")).toBe("Español");
  });

  it("does not change the stored language: only the displayed text is formatted", () => {
    const cols = columns({ language: "es" });
    show(cols);
    expect(within(region("Course summary")).getByText("Spanish")).toBeInTheDocument();
    expect(cols.language).toBe("es");
  });

  it("shows a custom language as typed", () => {
    show(columns({ language: "Brazilian Portuguese (casual)" }));
    expect(within(region("Course summary")).getByText("Brazilian Portuguese (casual)")).toBeInTheDocument();
  });

  it("keeps a very long title and description in full, as real text", () => {
    const title = `A long course title ${"about contracts and freelancing ".repeat(8)}`.trim();
    const description = `${"Every sentence of the description stays. ".repeat(20)}\nSecond paragraph.`;
    show(columns({ title, description }));
    expect(within(region("Course summary")).getByRole("heading", { level: 3 })).toHaveTextContent(title);
    expect(region("Course summary")).toHaveTextContent("Second paragraph.");
    expect(region("Course summary").textContent).toContain(description.split("\n")[0]!.trim());
  });

  it("keeps the custom destination platform visible", () => {
    show(columns({ destinationPlatform: "other" }), { ...DRAFT, basics: { destinationPlatformOther: "Moodle at work" } });
    expect(within(region("Course summary")).getByText("Other: Moodle at work")).toBeInTheDocument();
  });

  it("offers the optional format in an 'Additional details' disclosure, and no disclosure when there is none", () => {
    const { onSubmit } = show(columns({ format: "Self-paced video" }));
    const summary = region("Course summary");
    const toggle = within(summary).getByRole("button", { name: "Additional details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("type", "button");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toHaveTextContent("Self-paced video");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("leaves out the disclosure for an empty format and says 'Not provided' for missing required values", () => {
    show(columns({ format: "  ", estimatedLengthHours: undefined, destinationPlatform: undefined, description: "" }), {});
    const summary = region("Course summary");
    expect(within(summary).queryByRole("button", { name: "Additional details" })).toBeNull();
    expect(within(summary).getAllByText("Not provided").length).toBeGreaterThanOrEqual(3);
  });
});

describe("audience and goals", () => {
  it("lists the learning outcomes in order and in full, with duplicates and multi-line text kept", () => {
    const outcomes = ["First outcome", "Second outcome", "Second outcome", `A long outcome ${"with many words ".repeat(12)}\nand a second line`];
    show(columns(), { ...DRAFT, audienceAndGoals: { ...DRAFT.audienceAndGoals, learningOutcomes: outcomes } });
    const items = within(region("Audience & Goals")).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent("01First outcome");
    expect(items[1]).toHaveTextContent("02Second outcome");
    expect(items[2]).toHaveTextContent("03Second outcome");
    expect(items[3].textContent).toContain("04");
    expect(items[3].textContent).toContain("with many words with many words");
    expect(items[3].textContent).toContain("and a second line");
  });

  it("shows the target audience, and keeps the commercial goal in a disclosure", () => {
    show();
    const card = region("Audience & Goals");
    expect(within(card).getByText("Freelance designers")).toBeInTheDocument();
    const toggle = within(card).getByRole("button", { name: "Additional details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(within(card).getByText("Grow a mailing list")).toBeInTheDocument();
  });

  it("has no disclosure without a commercial goal, and says 'Not provided' for missing answers", () => {
    show(columns({ targetAudience: "" }), { audienceAndGoals: { learningOutcomes: [] } });
    const card = region("Audience & Goals");
    expect(within(card).queryByRole("button", { name: "Additional details" })).toBeNull();
    expect(within(card).getAllByText("Not provided")).toHaveLength(2);
  });
});

describe("teaching style", () => {
  it("shows a custom style prominently and does not claim anything is missing when extras exist", () => {
    show(columns(), {
      ...DRAFT,
      styleAndConstraints: { teachingStyle: "Warm and a little dry", constraints: "Keep it under an hour", knownCompetitors: ["Rival A", "Rival B"], userInstructions: "Use my stories" },
    });
    const card = region("Teaching style");
    expect(within(card).getByText("Warm and a little dry")).toBeInTheDocument();
    expect(card).toHaveTextContent("Also added: constraints, 2 known competitors, additional instructions.");
    expect(card).not.toHaveTextContent("No constraints");
    expect(within(card).queryByText("Not provided")).toBeNull();
  });

  it("makes every populated value reachable through 'View details'", () => {
    show(columns(), {
      ...DRAFT,
      styleAndConstraints: { teachingStyle: "Practical", constraints: "No jargon", prohibitedContent: "No politics", knownCompetitors: ["Rival A", "Rival B"], userInstructions: "Use my stories" },
    });
    const card = region("Teaching style");
    const toggle = within(card).getByRole("button", { name: "View details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    for (const text of ["No jargon", "No politics", "Rival A", "Rival B", "Use my stories"]) expect(within(card).getByText(text)).toBeInTheDocument();
    expect(within(card).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Rival A", "Rival B"]);
  });

  it("with nothing extra, says so once, has no disclosure and no 'Not provided' rows; whitespace counts as nothing", () => {
    show(columns(), { ...DRAFT, styleAndConstraints: { teachingStyle: "Practical", constraints: "   ", userInstructions: "" } });
    const card = region("Teaching style");
    expect(card).toHaveTextContent("No constraints, prohibited content, competitors or instructions added.");
    expect(within(card).queryByRole("button", { name: "View details" })).toBeNull();
    expect(within(card).queryByText("Not provided")).toBeNull();
  });

  it("says 'Not provided' when no style was chosen", () => {
    show(columns(), {});
    expect(within(region("Teaching style")).getByText("Not provided")).toBeInTheDocument();
  });
});

describe("research and sources", () => {
  it("reports the research setting exactly, without implying anything was run", () => {
    show(columns(), { ...DRAFT, researchAndSources: { includeMarketResearch: true } });
    const card = region("Research & Sources");
    expect(within(card).getByText("Included")).toBeInTheDocument();
    expect(card).not.toHaveTextContent(/fetched|verified|analy[sz]ed|processed|generated|ready/i);
  });

  it("says 'Not included' when the setting is off or was never chosen", () => {
    show(columns(), { ...DRAFT, researchAndSources: { includeMarketResearch: false } });
    expect(within(region("Research & Sources")).getByText("Not included")).toBeInTheDocument();
  });

  it("derives the link count and note presence from the data, and shows no disclosure when there are none", () => {
    show();
    const card = region("Research & Sources");
    expect(within(card).getByText("Not included")).toBeInTheDocument();
    expect(within(card).getAllByText("None added")).toHaveLength(2);
    expect(within(card).queryByRole("button", { name: "View details" })).toBeNull();
  });

  it("counts links (singular and plural), shows notes as one note, and keeps every URL and the notes reachable and unlinked", () => {
    const notes = "Chapter 3 has the key table.\nSecond line of the notes.";
    const links = ["https://a.example/one", `https://b.example/${"very-long-path/".repeat(10)}`];
    show(columns(), { ...DRAFT, researchAndSources: { sourceLinks: links, sourceNotes: notes } });
    const card = region("Research & Sources");
    expect(within(card).getByText("2 links")).toBeInTheDocument();
    expect(within(card).getByText("Added")).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "View details" }));
    for (const link of links) expect(within(card).getByText(link)).toBeInTheDocument();
    expect(card.textContent).toContain("Second line of the notes.");
    expect(within(card).queryAllByRole("link")).toHaveLength(0);
  });

  it("uses the singular for one link", () => {
    show(columns(), { ...DRAFT, researchAndSources: { sourceLinks: ["https://a.example/one"] } });
    expect(within(region("Research & Sources")).getByText("1 link")).toBeInTheDocument();
  });
});

describe("actions", () => {
  it("each Edit action opens its own step", () => {
    const { onEdit } = show();
    fireEvent.click(screen.getByRole("button", { name: "Edit course details" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Audience & Goals" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Style & Constraints" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Research & Sources" }));
    expect(onEdit.mock.calls.map(([index]) => index)).toEqual([0, 1, 2, 3]);
  });

  it("opening and closing every disclosure neither edits nor submits anything", () => {
    const { onEdit, onSubmit } = show(columns({ format: "Video" }), {
      ...DRAFT,
      styleAndConstraints: { teachingStyle: "Practical", constraints: "No jargon" },
      researchAndSources: { sourceLinks: ["https://a.example/one"] },
    });
    const toggles = screen.getAllByRole("button", { name: /Additional details|View details/ });
    expect(toggles).toHaveLength(4);
    for (const toggle of toggles) {
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
    }
    expect(onEdit).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("uses native buttons only, with no nested interactive controls", () => {
    show(columns({ format: "Video" }), { ...DRAFT, researchAndSources: { sourceLinks: ["https://a.example/one"] } });
    for (const button of screen.getAllByRole("button")) {
      expect(button.tagName).toBe("BUTTON");
      expect(within(button).queryAllByRole("button")).toHaveLength(0);
      expect(within(button).queryAllByRole("link")).toHaveLength(0);
    }
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });
});
