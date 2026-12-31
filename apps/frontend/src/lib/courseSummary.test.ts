import { describe, expect, it } from "vitest";
import type { CourseDetail } from "@ai-course-builder/shared";
import { courseFixture } from "../../tests/studioHelpers";
import { buildCourseSummary, formatDuration, type SummaryGroupKey, type SummaryRow } from "./courseSummary";

function rowOf(course: CourseDetail, group: SummaryGroupKey, key: string): SummaryRow {
  const found = buildCourseSummary(course).groups.find((g) => g.key === group)?.rows.find((r) => r.key === key);
  if (!found) throw new Error(`No row ${group}/${key}`);
  return found;
}

const text = (course: CourseDetail, group: SummaryGroupKey, key: string) => {
  const value = rowOf(course, group, key).value;
  return value?.kind === "text" ? value.text : value;
};

describe("buildCourseSummary structure", () => {
  it("returns the four groups in order, the first two essential and the last two secondary", () => {
    const summary = buildCourseSummary(courseFixture());
    expect(summary.groups.map((g) => [g.key, g.essential])).toEqual([
      ["basics", true],
      ["audience", true],
      ["teaching", false],
      ["research", false],
    ]);
  });

  it("reports intake status from intakeCompletedAt and carries the title and description", () => {
    expect(buildCourseSummary(courseFixture()).intakeComplete).toBe(true);
    expect(buildCourseSummary(courseFixture({ intakeCompletedAt: null })).intakeComplete).toBe(false);
    const summary = buildCourseSummary(courseFixture({ title: "My course", description: "About it" }));
    expect(summary.title).toBe("My course");
    expect(summary.description).toBe("About it");
    expect(buildCourseSummary(courseFixture({ description: null })).description).toBeNull();
    expect(buildCourseSummary(courseFixture({ description: "   " })).description).toBeNull();
  });
});

describe("buildCourseSummary values", () => {
  it("reads the column-backed basics", () => {
    const course = courseFixture({ language: "Spanish", destinationPlatform: "udemy", estimatedLengthHours: 5, format: "Cohort" });
    expect(text(course, "basics", "language")).toBe("Spanish");
    expect(text(course, "basics", "destinationPlatform")).toBe("Udemy");
    expect(text(course, "basics", "estimatedLengthHours")).toBe("5 hours");
    expect(text(course, "basics", "format")).toBe("Cohort");
  });

  it("formats duration, including the singular and a stored zero", () => {
    expect(formatDuration(1)).toBe("1 hour");
    expect(formatDuration(12)).toBe("12 hours");
    expect(text(courseFixture({ estimatedLengthHours: 0 }), "basics", "estimatedLengthHours")).toBe("0 hours");
    expect(rowOf(courseFixture({ estimatedLengthHours: null }), "basics", "estimatedLengthHours").value).toBeNull();
  });

  it("maps the known platform values to their labels and shows an unknown historical one readably", () => {
    expect(text(courseFixture({ destinationPlatform: "corporate_lms" }), "basics", "destinationPlatform")).toBe("Corporate LMS");
    expect(text(courseFixture({ destinationPlatform: "youtube_courses" }), "basics", "destinationPlatform")).toBe("YouTube Courses");
    expect(text(courseFixture({ destinationPlatform: "some_new_lms" }), "basics", "destinationPlatform")).toBe("Some new lms");
    expect(rowOf(courseFixture({ destinationPlatform: null }), "basics", "destinationPlatform").value).toBeNull();
  });

  it("adds the custom platform only when the platform is Other", () => {
    const other = courseFixture({ destinationPlatform: "other", intakeDraft: { basics: { destinationPlatformOther: "Moodle" } } });
    expect(text(other, "basics", "destinationPlatform")).toBe("Other");
    expect(text(other, "basics", "destinationPlatformOther")).toBe("Moodle");

    const otherWithoutText = courseFixture({ destinationPlatform: "other", intakeDraft: null });
    expect(rowOf(otherWithoutText, "basics", "destinationPlatformOther").value).toBeNull();

    const udemy = courseFixture({ destinationPlatform: "udemy", intakeDraft: { basics: { destinationPlatformOther: "Moodle" } } });
    expect(() => rowOf(udemy, "basics", "destinationPlatformOther")).toThrow();
  });

  it("reads audience, teaching and research values from the intake draft", () => {
    const course = courseFixture({
      targetAudience: "Freelancers",
      intakeDraft: {
        audienceAndGoals: { audienceExpertiseLevel: "intermediate", learningOutcomes: ["Draft a contract", "Price a project"], commercialGoal: "Grow the list" },
        styleAndConstraints: {
          teachingStyle: "Practical",
          constraints: "No jargon",
          prohibitedContent: "Legal advice",
          userInstructions: "Use examples",
          knownCompetitors: ["Acme Academy", "Course Co"],
        },
        researchAndSources: { includeMarketResearch: true },
      },
    });
    expect(text(course, "audience", "targetAudience")).toBe("Freelancers");
    expect(text(course, "audience", "audienceExpertiseLevel")).toBe("Intermediate");
    expect(rowOf(course, "audience", "learningOutcomes").value).toEqual({ kind: "list", items: ["Draft a contract", "Price a project"] });
    expect(text(course, "audience", "commercialGoal")).toBe("Grow the list");
    expect(text(course, "teaching", "teachingStyle")).toBe("Practical");
    expect(text(course, "teaching", "constraints")).toBe("No jargon");
    expect(text(course, "teaching", "prohibitedContent")).toBe("Legal advice");
    expect(text(course, "teaching", "userInstructions")).toBe("Use examples");
    expect(rowOf(course, "research", "knownCompetitors").value).toEqual({ kind: "list", items: ["Acme Academy", "Course Co"] });
  });

  it("keeps an explicit false distinct from an absent research preference", () => {
    const yes = courseFixture({ intakeDraft: { researchAndSources: { includeMarketResearch: true } } });
    const no = courseFixture({ intakeDraft: { researchAndSources: { includeMarketResearch: false } } });
    const absent = courseFixture({ intakeDraft: { researchAndSources: {} } });
    expect(rowOf(yes, "research", "includeMarketResearch").value).toEqual({ kind: "flag", label: "Included" });
    expect(rowOf(no, "research", "includeMarketResearch").value).toEqual({ kind: "flag", label: "Not included" });
    expect(rowOf(absent, "research", "includeMarketResearch").value).toBeNull();
  });
});

describe("buildCourseSummary with missing and historical data", () => {
  it("shows every draft-backed value as not provided when there is no draft", () => {
    const course = courseFixture({ intakeDraft: null, targetAudience: null, format: null, description: null });
    for (const [group, key] of [
      ["audience", "targetAudience"],
      ["audience", "audienceExpertiseLevel"],
      ["audience", "learningOutcomes"],
      ["audience", "commercialGoal"],
      ["teaching", "teachingStyle"],
      ["teaching", "constraints"],
      ["research", "includeMarketResearch"],
      ["research", "knownCompetitors"],
      ["basics", "format"],
    ] as const) {
      expect(rowOf(course, group, key).value, `${group}/${key}`).toBeNull();
    }
  });

  it("survives malformed persisted JSON without throwing", () => {
    const malformed = {
      basics: "not an object",
      audienceAndGoals: { learningOutcomes: "one string", audienceExpertiseLevel: 7 },
      styleAndConstraints: { knownCompetitors: { a: 1 }, constraints: 12 },
      researchAndSources: { includeMarketResearch: "yes", sourceLinks: "https://x.test", sourceNotes: 3 },
    } as unknown as CourseDetail["intakeDraft"];
    const course = courseFixture({ intakeDraft: malformed });
    expect(() => buildCourseSummary(course)).not.toThrow();
    expect(rowOf(course, "audience", "learningOutcomes").value).toBeNull();
    expect(rowOf(course, "audience", "audienceExpertiseLevel").value).toBeNull();
    expect(rowOf(course, "teaching", "constraints").value).toBeNull();
    expect(rowOf(course, "research", "includeMarketResearch").value).toBeNull();
    expect(rowOf(course, "research", "knownCompetitors").value).toBeNull();
    expect(buildCourseSummary(course).legacyReferences).toEqual({ links: [], notes: null });
  });

  it("treats blank strings as not provided and drops blank list items, but never trims real content", () => {
    const course = courseFixture({
      intakeDraft: { audienceAndGoals: { learningOutcomes: ["  ", "Real outcome", ""], commercialGoal: "   " }, styleAndConstraints: { constraints: "  keep spacing  " } },
    });
    expect(rowOf(course, "audience", "learningOutcomes").value).toEqual({ kind: "list", items: ["Real outcome"] });
    expect(rowOf(course, "audience", "commercialGoal").value).toBeNull();
    expect(text(course, "teaching", "constraints")).toBe("  keep spacing  ");
  });

  it("preserves a very long value exactly", () => {
    const long = `${"Long constraint sentence. ".repeat(300)}END`;
    const course = courseFixture({ intakeDraft: { styleAndConstraints: { constraints: long } } });
    expect(text(course, "teaching", "constraints")).toBe(long);
  });
});

describe("buildCourseSummary legacy references", () => {
  it("surfaces saved intake reference links and notes separately, with a short note on the research group", () => {
    const course = courseFixture({
      intakeDraft: { researchAndSources: { sourceLinks: ["https://a.test/x", "https://b.test/y"], sourceNotes: "Read chapter 3" } },
    });
    const summary = buildCourseSummary(course);
    expect(summary.legacyReferences).toEqual({ links: ["https://a.test/x", "https://b.test/y"], notes: "Read chapter 3" });
    expect(text(course, "research", "legacyReferences")).toBe("2 links and notes saved in course details");
  });

  it("describes only links, only notes, or nothing", () => {
    expect(text(courseFixture({ intakeDraft: { researchAndSources: { sourceLinks: ["https://a.test"] } } }), "research", "legacyReferences")).toBe(
      "1 link saved in course details",
    );
    expect(text(courseFixture({ intakeDraft: { researchAndSources: { sourceNotes: "n" } } }), "research", "legacyReferences")).toBe("notes saved in course details");
    expect(rowOf(courseFixture({ intakeDraft: null }), "research", "legacyReferences").value).toBeNull();
  });
});
