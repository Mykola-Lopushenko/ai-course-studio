import { describe, expect, it } from "vitest";
import type { CourseSummary } from "@ai-course-builder/shared";
import {
  courseLinkLabel,
  deriveDashboardCourses,
  firstNameOf,
  formatUpdated,
  intakeLabel,
  RECENT_COURSE_LIMIT,
  RESPONSIVE_CARD_GRID,
  sortByUpdatedDesc,
} from "./dashboardData";

function course(id: string, over: Partial<CourseSummary> = {}): CourseSummary {
  return {
    id,
    title: `Course ${id}`,
    status: "draft",
    description: null,
    format: null,
    estimatedLengthHours: null,
    currentStage: null,
    intakeCompletedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("deriveDashboardCourses", () => {
  const list = [
    course("a", { status: "in_progress", updatedAt: "2026-03-01T00:00:00.000Z" }),
    course("b", { status: "draft", updatedAt: "2026-03-05T00:00:00.000Z" }),
    course("c", { status: "archived", updatedAt: "2026-03-09T00:00:00.000Z" }),
    course("d", { status: "completed", updatedAt: "2026-02-01T00:00:00.000Z" }),
    course("e", { status: "in_progress", updatedAt: "2026-03-03T00:00:00.000Z" }),
  ];

  it("counts by the real status enum and never counts archived courses as active", () => {
    const result = deriveDashboardCourses(list);
    expect(result).toMatchObject({ total: 5, inProgress: 2, drafts: 1, archived: 1 });
  });

  it("does not infer status from currentStage", () => {
    const result = deriveDashboardCourses([
      course("x", { status: "draft", currentStage: "in_progress" }),
      course("y", { status: "in_progress", currentStage: null }),
    ]);
    expect(result.inProgress).toBe(1);
    expect(result.drafts).toBe(1);
  });

  it("continues with the most recently updated non-archived course, even when an archived one is newer", () => {
    expect(deriveDashboardCourses(list).continueCourse?.id).toBe("b");
  });

  it("lists the remaining non-archived courses newest first and excludes the continuation course", () => {
    expect(deriveDashboardCourses(list).recent.map((c) => c.id)).toEqual(["e", "a", "d"]);
  });

  it(`caps recent courses at ${RECENT_COURSE_LIMIT}`, () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      course(`m${i}`, { status: "draft", updatedAt: `2026-04-${String(i + 1).padStart(2, "0")}T00:00:00.000Z` }),
    );
    const result = deriveDashboardCourses(many);
    expect(result.continueCourse?.id).toBe("m11");
    expect(result.recent).toHaveLength(RECENT_COURSE_LIMIT);
    expect(result.recent[0]?.id).toBe("m10");
  });

  it("handles an empty list and an archived-only list", () => {
    expect(deriveDashboardCourses([])).toMatchObject({ total: 0, continueCourse: null, recent: [], archived: 0 });
    const archivedOnly = deriveDashboardCourses([course("z", { status: "archived" })]);
    expect(archivedOnly).toMatchObject({ total: 1, archived: 1, inProgress: 0, drafts: 0, continueCourse: null, recent: [] });
  });
});

describe("sortByUpdatedDesc", () => {
  it("does not mutate its input and is deterministic for equal timestamps", () => {
    const input = [
      course("b", { updatedAt: "2026-05-01T00:00:00.000Z" }),
      course("a", { updatedAt: "2026-05-01T00:00:00.000Z" }),
      course("c", { updatedAt: "2026-06-01T00:00:00.000Z" }),
    ];
    const snapshot = input.map((c) => c.id);
    expect(sortByUpdatedDesc(input).map((c) => c.id)).toEqual(["c", "a", "b"]);
    expect(input.map((c) => c.id)).toEqual(snapshot);
  });
});

describe("display helpers", () => {
  it("takes a first name only from a real name", () => {
    expect(firstNameOf("Ada Lovelace")).toBe("Ada");
    expect(firstNameOf("  Grace  ")).toBe("Grace");
    expect(firstNameOf("")).toBeNull();
    expect(firstNameOf("   ")).toBeNull();
    expect(firstNameOf(null)).toBeNull();
    expect(firstNameOf(undefined)).toBeNull();
  });

  it("reports the real intake state from intakeCompletedAt, not currentStage", () => {
    expect(intakeLabel(course("a", { currentStage: "script" }))).toBe("Intake not completed");
    expect(intakeLabel(course("a", { intakeCompletedAt: "2026-01-02T00:00:00.000Z" }))).toBe("Intake complete");
  });

  it("formats the updated date and shows nothing for an unparsable one", () => {
    expect(formatUpdated(course("a", { updatedAt: "2026-03-05T12:00:00.000Z" }))).toMatch(/^Updated .+/);
    expect(formatUpdated(course("a", { updatedAt: "not-a-date" }))).toBe("");
  });
});

describe("courseLinkLabel", () => {
  it("combines title, status, intake state and updated date, with no id or description", () => {
    const c = course("secret-id", { title: "Intro", status: "completed", description: "hidden text", intakeCompletedAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-03-05T00:00:00.000Z" });
    expect(courseLinkLabel(c)).toBe(`Intro, Completed, Intake complete, Updated ${new Date(c.updatedAt).toLocaleDateString()}`);
  });

  it("distinguishes same-titled courses by their real metadata and drops an unparseable date", () => {
    const a = course("a", { title: "Same", updatedAt: "2026-03-05T00:00:00.000Z" });
    const b = course("b", { title: "Same", updatedAt: "2026-03-09T00:00:00.000Z" });
    expect(courseLinkLabel(a)).not.toBe(courseLinkLabel(b));
    expect(courseLinkLabel(course("c", { title: "Same", updatedAt: "not a date" }))).toBe("Same, Draft, Intake not completed");
  });
});

describe("RESPONSIVE_CARD_GRID", () => {
  it("is a content-width, auto-fill grid capped at three tracks (no viewport breakpoints, no fixed 3-up)", () => {
    expect(RESPONSIVE_CARD_GRID).toContain("auto-fill");
    expect(RESPONSIVE_CARD_GRID).not.toContain("auto-fit");
    expect(RESPONSIVE_CARD_GRID).toContain("min(100%,16rem)");
    expect(RESPONSIVE_CARD_GRID).toContain("/_3_");
    expect(RESPONSIVE_CARD_GRID).not.toMatch(/(^|\s)(sm|md|lg|xl):/);
  });
});
