import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CourseDetail } from "@ai-course-builder/shared";
import { COURSE_ID, courseFixture } from "../../../tests/studioHelpers";
import { CourseDetailsSummary } from "./CourseDetailsSummary";

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSummary(overrides: Partial<CourseDetail> = {}) {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  const utils = render(
    <MemoryRouter>
      <CourseDetailsSummary course={courseFixture(overrides)} />
    </MemoryRouter>,
  );
  return { ...utils, fetchSpy };
}

const FULL: Partial<CourseDetail> = {
  title: "Practical Contract Law for Freelancers",
  description: "Learn to read and write simple client contracts.",
  language: "English",
  destinationPlatform: "udemy",
  estimatedLengthHours: 6,
  format: "Video course",
  targetAudience: "Freelance designers",
  intakeDraft: {
    audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["Read a contract", "Spot risky clauses", "Negotiate terms"], commercialGoal: "Lead magnet" },
    styleAndConstraints: { teachingStyle: "Practical", constraints: "No legalese", prohibitedContent: "Tax advice", userInstructions: "Use real examples", knownCompetitors: ["Rival Academy"] },
    researchAndSources: { includeMarketResearch: false },
  },
};

describe("CourseDetailsSummary hero and primary action", () => {
  it("shows the title as a heading, the description, and the completed intake status", () => {
    renderSummary(FULL);
    expect(screen.getByRole("heading", { level: 2, name: "Practical Contract Law for Freelancers" })).toBeInTheDocument();
    expect(screen.getByText("Learn to read and write simple client contracts.")).toBeInTheDocument();
    expect(screen.getByText("Intake complete")).toBeInTheDocument();
  });

  it("offers Edit course details to the existing intake route when intake is complete", () => {
    renderSummary(FULL);
    expect(screen.getByRole("link", { name: "Edit course details" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/intake`);
    expect(screen.queryByRole("link", { name: "Continue setup" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Continue intake" })).toBeNull();
  });

  it("replaces Edit course details with a restore prompt for an archived completed course", () => {
    renderSummary({ ...FULL, status: "archived", archivedAt: "2026-02-01T00:00:00.000Z" });
    expect(screen.queryByRole("link", { name: "Edit course details" })).toBeNull();
    expect(screen.getByRole("link", { name: "Restore this course to edit it" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}`);
  });

  it("offers Continue setup, the in-progress status and the unlock note while intake is incomplete", () => {
    renderSummary({ ...FULL, intakeCompletedAt: null });
    expect(screen.getByRole("link", { name: "Continue setup" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/intake`);
    expect(screen.queryByRole("link", { name: "Continue intake" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Edit course details" })).toBeNull();
    expect(screen.getByText("Intake in progress")).toBeInTheDocument();
    expect(screen.getByText("Finish the intake to unlock Brief, Research, Strategy and Outline.")).toBeInTheDocument();
  });

  it("makes no request and shows no percentage", () => {
    const { fetchSpy } = renderSummary({ ...FULL, intakeCompletedAt: null });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/%/)).toBeNull();
  });
});

describe("CourseDetailsSummary essential groups", () => {
  it("shows the real basics (in the course summary) and the audience values immediately", () => {
    renderSummary(FULL);
    const summary = screen.getByRole("region", { name: "Course summary" });
    expect(within(summary).getByText("English")).toBeVisible();
    expect(within(summary).getByText("Udemy")).toBeVisible();
    expect(within(summary).getByText("6 hours")).toBeVisible();
    expect(within(summary).getByText("Video course")).toBeVisible();
    expect(within(summary).getByText("Beginner")).toBeVisible();

    const audience = screen.getByRole("region", { name: "Audience & goals" });
    expect(within(audience).getByText("Freelance designers")).toBeVisible();
    expect(within(audience).getByText("Lead magnet")).not.toBeVisible();
    fireEvent.click(within(audience).getByRole("button", { name: "Commercial goal" }));
    expect(within(audience).getByText("Lead magnet")).toBeVisible();
  });

  it("renders learning outcomes as a list in their saved order", () => {
    renderSummary(FULL);
    const audience = screen.getByRole("region", { name: "Audience & goals" });
    const items = within(audience)
      .getAllByRole("listitem")
      .map((li) => li.lastElementChild?.textContent);
    expect(items).toEqual(["Read a contract", "Spot risky clauses", "Negotiate terms"]);
  });

  it("shows the custom platform when Other is chosen", () => {
    renderSummary({ destinationPlatform: "other", intakeDraft: { basics: { destinationPlatformOther: "Moodle" } } });
    const summary = screen.getByRole("region", { name: "Course summary" });
    expect(within(summary).getByText("Other")).toBeVisible();
    expect(within(summary).getByText("Custom platform")).toBeVisible();
    expect(within(summary).getByText("Moodle")).toBeVisible();
  });

  it("uses a concise 'Not provided' for missing values instead of empty cards", () => {
    renderSummary({ intakeDraft: null, format: null, targetAudience: null });
    const audience = screen.getByRole("region", { name: "Audience & goals" });
    // Target audience and learning outcomes are on the surface; the commercial goal is inside its (closed) disclosure.
    expect(within(audience).getAllByText("Not provided")).toHaveLength(3);
    // The course summary says so for the expertise level, and leaves the optional format out entirely.
    const summary = screen.getByRole("region", { name: "Course summary" });
    expect(within(summary).getByText("Not provided")).toBeVisible();
    expect(within(summary).queryByText("Course format")).toBeNull();
  });

  it("keeps long text whole, behind a Show more disclosure", () => {
    const long = `${"A long description sentence that goes on. ".repeat(20)}The very end.`;
    renderSummary({ description: long });
    expect(screen.getByText(long)).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "Show more" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(long)).toBeInTheDocument();
  });

  it("shows short text without a disclosure control", () => {
    renderSummary(FULL);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});

const TEACHING_DETAILS = "View details for teaching approach";
const RESEARCH_DETAILS = "View details for research preferences";

describe("CourseDetailsSummary teaching and research cards", () => {
  it("shows the teaching style at once and keeps the other teaching fields collapsed until asked", () => {
    renderSummary(FULL);
    const teaching = screen.getByRole("button", { name: TEACHING_DETAILS });
    expect(teaching).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Practical")).toBeVisible();
    expect(screen.getByText("No legalese")).not.toBeVisible();

    fireEvent.click(teaching);
    expect(teaching).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Practical")).toBeVisible();
    expect(screen.getByText("No legalese")).toBeVisible();
    expect(screen.getByText("Tax advice")).toBeVisible();
    expect(screen.getByText("Use real examples")).toBeVisible();
  });

  it("shows an explicit 'no' research preference as 'Not included' on the surface, distinct from an absent one", () => {
    renderSummary(FULL);
    const card = screen.getByRole("region", { name: "Research preferences" });
    expect(within(card).getByText("Not included")).toBeVisible();
    expect(screen.getByText("Rival Academy")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: RESEARCH_DETAILS }));
    expect(screen.getByText("Rival Academy")).toBeVisible();
  });

  it("shows an absent research preference as Not provided", () => {
    renderSummary({ intakeDraft: { researchAndSources: {} } });
    const card = screen.getByRole("region", { name: "Research preferences" });
    expect(screen.queryByText("Not included")).toBeNull();
    expect(screen.queryByText("Included")).toBeNull();
    expect(within(card).getAllByText("Not provided").length).toBeGreaterThan(0);
    expect(within(card).getAllByText("Not provided")[0]).toBeVisible();
  });

  it("mentions saved intake references in the research details without showing them as sources", () => {
    renderSummary({ intakeDraft: { researchAndSources: { sourceLinks: ["https://a.test/x"], sourceNotes: "n" } } });
    expect(screen.getByText("1 link and notes saved in course details")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: RESEARCH_DETAILS }));
    expect(screen.getByText("1 link and notes saved in course details")).toBeVisible();
    expect(screen.queryByText("Ready")).toBeNull();
    expect(screen.queryByText("Processing")).toBeNull();
  });
});

/** UX-3C.3-R5-Fix2: the editorial layout. jsdom checks structure and content, not layout, colour or responsiveness. */
describe("CourseDetailsSummary editorial layout", () => {
  it("shows the real course status next to the intake status", () => {
    const { unmount } = renderSummary({ ...FULL, status: "in_progress" });
    const summary = screen.getByRole("region", { name: "Course summary" });
    expect(within(summary).getByText("In progress")).toBeInTheDocument();
    expect(within(summary).getByText("Intake complete")).toBeInTheDocument();
    unmount();
    renderSummary({ ...FULL, status: "completed" });
    expect(within(screen.getByRole("region", { name: "Course summary" })).getByText("Completed")).toBeInTheDocument();
  });

  it("names the language, falling back to the stored text for anything that is not a plain code", () => {
    const { unmount } = renderSummary({ language: "en" });
    expect(within(screen.getByRole("region", { name: "Course summary" })).getByText("English")).toBeInTheDocument();
    unmount();
    const second = renderSummary({ language: "es" });
    expect(within(screen.getByRole("region", { name: "Course summary" })).getByText("Spanish")).toBeInTheDocument();
    second.unmount();
    renderSummary({ language: "Brazilian Portuguese (casual)" });
    expect(within(screen.getByRole("region", { name: "Course summary" })).getByText("Brazilian Portuguese (casual)")).toBeInTheDocument();
  });

  it("writes one hour in the singular and leaves the format out when there is none", () => {
    renderSummary({ estimatedLengthHours: 1, format: null });
    const summary = screen.getByRole("region", { name: "Course summary" });
    expect(within(summary).getByText("1 hour")).toBeInTheDocument();
    expect(within(summary).queryByText("Course format")).toBeNull();
  });

  it("has the headings in order: the course title, then one heading per card", () => {
    renderSummary(FULL);
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
    const cards = screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(cards).toEqual(["Audience & goals", "Teaching approach", "Research preferences"]);
  });

  it("numbers learning outcomes 01, 02, 03 in their saved order, keeping duplicates and long or multi-line text whole", () => {
    const long = `A long outcome ${"with many words ".repeat(12)}\nand a second line`;
    renderSummary({ intakeDraft: { audienceAndGoals: { learningOutcomes: ["Same", "Same", long, "D", "E", "F", "G", "H", "I", "J"] } } });
    const items = within(screen.getByRole("region", { name: "Audience & goals" })).getAllByRole("listitem");
    expect(items).toHaveLength(10);
    expect(items[0]).toHaveTextContent("01Same");
    expect(items[1]).toHaveTextContent("02Same");
    expect(items[2].textContent).toContain("03");
    expect(items[2].textContent).toContain("with many words with many words");
    expect(items[2].textContent).toContain("and a second line");
    expect(items[9]).toHaveTextContent("10J");
  });

  it("keeps a long target audience whole behind Show more", () => {
    const audience = `${"A description of who this course is for. ".repeat(12)}The end.`;
    renderSummary({ targetAudience: audience });
    const card = screen.getByRole("region", { name: "Audience & goals" });
    expect(within(card).getByText(audience)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Show more" })).toHaveAttribute("aria-expanded", "false");
  });

  it("opens the commercial goal on request, and says 'Not provided' inside when there is none", () => {
    const { unmount } = renderSummary(FULL);
    const toggle = screen.getByRole("button", { name: "Commercial goal" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!);
    expect(panel).toHaveAttribute("hidden");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel).not.toHaveAttribute("hidden");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    unmount();
    renderSummary({ intakeDraft: { audienceAndGoals: { learningOutcomes: ["x"] } } });
    fireEvent.click(screen.getByRole("button", { name: "Commercial goal" }));
    expect(within(screen.getByRole("region", { name: "Audience & goals" })).getAllByText("Not provided").pop()).toBeVisible();
  });

  it("summarises what else the teaching card holds, from the saved values only", () => {
    const { unmount } = renderSummary(FULL);
    expect(screen.getByText("Also added: constraints, prohibited content, additional instructions.")).toBeInTheDocument();
    unmount();
    renderSummary({ intakeDraft: { styleAndConstraints: { teachingStyle: "Practical", constraints: "   " } } });
    expect(screen.getByText("No constraints, prohibited content or additional instructions added.")).toBeInTheDocument();
  });

  it("says Not provided for a missing teaching style, and keeps a custom one whole", () => {
    const { unmount } = renderSummary({ intakeDraft: null });
    expect(within(screen.getByRole("region", { name: "Teaching approach" })).getAllByText("Not provided")[0]).toBeVisible();
    unmount();
    renderSummary({ intakeDraft: { styleAndConstraints: { teachingStyle: "Warm, a little dry, and story-led" } } });
    expect(screen.getByText("Warm, a little dry, and story-led")).toBeVisible();
  });

  it("summarises competitors, links and notes in the research card without claiming anything was done", () => {
    renderSummary({
      intakeDraft: {
        styleAndConstraints: { knownCompetitors: ["Rival A", "Rival B"] },
        researchAndSources: { includeMarketResearch: true, sourceLinks: ["https://a.test/1", "https://a.test/2"], sourceNotes: "n" },
      },
    });
    const card = screen.getByRole("region", { name: "Research preferences" });
    expect(within(card).getByText("Included")).toBeVisible();
    expect(within(card).getByText("Also saved: 2 known competitors, 2 reference links, reference notes.")).toBeInTheDocument();
    expect(card).not.toHaveTextContent(/fetched|verified|analy[sz]ed|processed|generated|ready|complete/i);
    expect(within(card).getByText("This page does not start research", { exact: false })).toBeVisible();
    expect(within(card).queryAllByRole("link")).toHaveLength(0);
  });

  it("says plainly that nothing else is saved for research", () => {
    renderSummary({ intakeDraft: null });
    expect(screen.getByText("No known competitors, reference links or notes saved.")).toBeInTheDocument();
  });

  it("keeps every field the page showed before reachable, with its original label", () => {
    renderSummary(FULL);
    fireEvent.click(screen.getByRole("button", { name: "Commercial goal" }));
    fireEvent.click(screen.getByRole("button", { name: TEACHING_DETAILS }));
    fireEvent.click(screen.getByRole("button", { name: RESEARCH_DETAILS }));
    for (const label of [
      "Target duration",
      "Language",
      "Expertise level",
      "Destination platform",
      "Course format",
      "Target audience",
      "Learning outcomes",
      "Teaching style",
      "Constraints",
      "Prohibited content",
      "Additional instructions",
      "Market & competitor research",
      "Known competitors",
      "Saved reference links & notes",
    ]) {
      expect(screen.getAllByText(label).length, label).toBeGreaterThan(0);
    }
    for (const value of ["Freelance designers", "Lead magnet", "Practical", "No legalese", "Tax advice", "Use real examples", "Rival Academy", "Not included"]) {
      expect(screen.getByText(value), value).toBeVisible();
    }
  });

  it("opening and closing every disclosure sends no request and leaves the single primary link in place", () => {
    const { fetchSpy } = renderSummary(FULL);
    for (const name of ["Commercial goal", TEACHING_DETAILS, RESEARCH_DETAILS]) {
      const toggle = screen.getByRole("button", { name });
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("uses native buttons of at least 44px and never nests a control inside a control", () => {
    renderSummary(FULL);
    for (const name of ["Commercial goal", TEACHING_DETAILS, RESEARCH_DETAILS]) {
      const toggle = screen.getByRole("button", { name });
      expect(toggle.tagName).toBe("BUTTON");
      expect(toggle).toHaveAttribute("type", "button");
      expect(toggle.className).toContain("min-h-11");
    }
    for (const button of screen.getAllByRole("button")) {
      expect(within(button).queryAllByRole("button")).toHaveLength(0);
      expect(within(button).queryAllByRole("link")).toHaveLength(0);
    }
  });
});
