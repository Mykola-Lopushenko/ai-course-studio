import { describe, expect, it } from "vitest";
import { courseStatusSchema, listCoursesQuerySchema, type CourseSummary } from "@ai-course-builder/shared";
import {
  buildListQuery,
  COVER_VARIANTS,
  coverVariant,
  formatDate,
  intakeLabel,
  LIBRARY_CARD_GRID,
  libraryAnnouncement,
  libraryCourseLabel,
  SEARCH_DEBOUNCE_MS,
  SORT_OPTIONS,
  STATUS_FILTERS,
  STATUS_LABEL,
  STATUS_VARIANT,
} from "./libraryData";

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
    updatedAt: "2026-03-05T00:00:00.000Z",
    ...over,
  };
}

describe("library contract constants", () => {
  it("offers exactly the statuses the shared contract supports, plus All", () => {
    expect(STATUS_FILTERS.map((f) => f.value)).toEqual(["all", ...courseStatusSchema.options]);
    expect(Object.keys(STATUS_LABEL).sort()).toEqual([...courseStatusSchema.options].sort());
    expect(Object.keys(STATUS_VARIANT).sort()).toEqual([...courseStatusSchema.options].sort());
  });

  it("offers exactly the sort fields the shared contract supports", () => {
    const supported = listCoursesQuerySchema.shape.sort.unwrap().options;
    expect(SORT_OPTIONS.map((o) => o.value).sort()).toEqual([...supported].sort());
  });

  it("debounces search by the approved 250 ms", () => {
    expect(SEARCH_DEBOUNCE_MS).toBe(250);
  });
});

describe("buildListQuery", () => {
  it("sends no search or status parameter for an empty search and All, and always the sort with order desc", () => {
    expect(buildListQuery("", "all", "updatedAt")).toEqual({ search: undefined, status: undefined, sort: "updatedAt", order: "desc" });
  });

  it("passes search text through untouched (no trimming or case change) and the chosen status and sort", () => {
    expect(buildListQuery(" Ab ", "archived", "title")).toEqual({ search: " Ab ", status: "archived", sort: "title", order: "desc" });
  });

  it("produces output the shared query schema accepts", () => {
    expect(listCoursesQuerySchema.safeParse(buildListQuery("x", "in_progress", "createdAt")).success).toBe(true);
  });
});

describe("course presentation helpers", () => {
  it("reports intake from the real timestamp only", () => {
    expect(intakeLabel(course("a", { currentStage: "script" }))).toBe("Intake not completed");
    expect(intakeLabel(course("a", { intakeCompletedAt: "2026-01-02T00:00:00.000Z" }))).toBe("Intake complete");
  });

  it("formats a date with its prefix and drops an unparseable one", () => {
    expect(formatDate("Updated", "2026-03-05T00:00:00.000Z")).toBe(`Updated ${new Date("2026-03-05T00:00:00.000Z").toLocaleDateString()}`);
    expect(formatDate("Created", "nope")).toBe("");
  });

  it("names a course link from title, status, intake and date, with no id or description", () => {
    const c = course("secret-id", { title: "Intro", status: "completed", description: "hidden", intakeCompletedAt: "2026-01-02T00:00:00.000Z" });
    const label = libraryCourseLabel(c);
    expect(label).toBe(`Intro, Completed, Intake complete, ${formatDate("Updated", c.updatedAt)}`);
    expect(label).not.toMatch(/secret-id|hidden/);
    expect(libraryCourseLabel(course("b", { updatedAt: "bad" }))).toBe("Course b, Draft, Intake not completed");
  });

  it("announces loading, the number of courses shown, and nothing otherwise", () => {
    expect(libraryAnnouncement("loading")).toBe("Loading courses…");
    expect(libraryAnnouncement("ready", 1)).toBe("1 course shown");
    expect(libraryAnnouncement("ready", 0)).toBe("0 courses shown");
    expect(libraryAnnouncement("other")).toBe("");
  });
});

describe("decorative cover", () => {
  it("is stable for an id, within range, and independent of every other field", () => {
    for (const id of ["a", "b", "course-123", "", "x".repeat(200)]) {
      const first = coverVariant(id);
      expect(coverVariant(id)).toBe(first);
      expect(first).toBeGreaterThanOrEqual(0);
      expect(first).toBeLessThan(COVER_VARIANTS.length);
    }
  });

  it("spreads ids over more than one variant", () => {
    const used = new Set(Array.from({ length: 40 }, (_, i) => coverVariant(`course-${i}`)));
    expect(used.size).toBeGreaterThan(1);
  });

  it("uses only theme-token gradients (no hard-coded colours or urls)", () => {
    for (const variant of COVER_VARIANTS) {
      expect(variant).toMatch(/^from-[a-z]+\/\d+ via-[a-z]+\/\d+ to-[a-z]+\/\d+$/);
    }
  });
});

describe("LIBRARY_CARD_GRID", () => {
  it("is a content-width, auto-fill grid capped at three tracks (no viewport breakpoints, no fixed 3-up)", () => {
    expect(LIBRARY_CARD_GRID).toContain("auto-fill");
    expect(LIBRARY_CARD_GRID).not.toContain("auto-fit");
    expect(LIBRARY_CARD_GRID).toContain("min(100%,16rem)");
    expect(LIBRARY_CARD_GRID).toContain("/_3_");
    expect(LIBRARY_CARD_GRID).not.toMatch(/(^|\s)(sm|md|lg|xl):/);
  });
});
