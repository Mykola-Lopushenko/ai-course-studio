import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { saveCompletedIntake } = await import("../src/modules/courses/courses.completedIntake.service");
const { createQuickCourse } = await import("../src/modules/courses/courses.service");
const { assertCourseLanguageSupported } = await import("../src/modules/generation/generation.service");
const { buildPersistedIntakeDraft, completedIntakeRequestSchema, serializeCompletedIntakeSnapshot } = await import("@ai-course-builder/shared");
const { observeIntake } = await import("../src/modules/courses/courses.intakeProjection");
import type { CompletedIntakeState } from "@ai-course-builder/shared";

/**
 * UX-3C.5CD.R5.FIX. Server-side English-only enforcement (fake-prisma, offline). PREPARED, NOT RUN by the implementer (Vitest is unavailable in the authoring environment).
 * Proves: a new course is created in English; a completed Setup cannot change the language and writes nothing when it tries; an UNCHANGED legacy value is neither
 * rejected nor rewritten; generation for a stored non-English course is refused while English spellings and rows without a language are unaffected.
 */
const WS = "ws-1";
const COURSE = "course-1";
const T0 = new Date("2026-01-01T00:00:00.000Z");
const DONE = new Date("2026-01-02T00:00:00.000Z");

function state(language: string, title = "API Basics"): CompletedIntakeState {
  return completedIntakeRequestSchema.parse({
    baseRevision: `v1.-.${"a".repeat(64)}`,
    mode: "save",
    state: {
      basics: { title, language, estimatedLengthHours: 4, destinationPlatform: "udemy", destinationPlatformOther: null, format: null, description: "Intro to APIs" },
      audienceAndGoals: { targetAudience: "Junior developers", audienceExpertiseLevel: "beginner", learningOutcomes: ["Build a REST API", "Test it", "Deploy it"], commercialGoal: "Grow" },
      styleAndConstraints: { teachingStyle: "Hands-on", constraints: "No jargon", prohibitedContent: null, knownCompetitors: ["Acme"], userInstructions: null },
      researchAndSources: { includeMarketResearch: false, sourceLinks: ["https://example.com/a"], sourceNotes: null },
    },
  }).state;
}
function seed(language: string) {
  const s = state(language);
  db.courses.push({
    id: COURSE, workspaceId: WS, title: s.basics.title, status: "IN_PROGRESS", language, format: null, currentStage: null, description: s.basics.description,
    targetAudience: s.audienceAndGoals.targetAudience, estimatedLengthHours: 4, destinationPlatform: "udemy", intakeDraft: buildPersistedIntakeDraft(null, s),
    intakeCompletedAt: DONE, approvedStrategyVersionId: null, approvedOutlineVersionId: null, archivedAt: null, createdAt: T0, updatedAt: T0,
  } as never);
  db.courseBriefVersions.push({ id: "snap-1", courseId: COURSE, version: 1, dataJson: serializeCompletedIntakeSnapshot(s), submittedAt: DONE } as never);
}
const row = () => db.courses.find((c) => c.id === COURSE)!;
const snapshots = () => db.courseBriefVersions.filter((v) => v.courseId === COURSE);
function revision(): string {
  const latest = [...snapshots()].sort((a, b) => b.version - a.version)[0] ?? null;
  const observed = observeIntake(row() as never, latest as never);
  if (observed.revision === null) throw new Error("fixture unreadable");
  return observed.revision;
}
const save = (s: CompletedIntakeState) =>
  saveCompletedIntake({ workspaceId: WS, courseId: COURSE, request: completedIntakeRequestSchema.parse({ baseRevision: revision(), mode: "save", state: s }) });

beforeEach(() => resetFakeDb());
afterEach(() => vi.restoreAllMocks());

describe("new courses are English", () => {
  it("createQuickCourse states the English default explicitly", async () => {
    const spy = vi.spyOn((await import("./helpers/fake-prisma")).prisma.course, "create");
    await createQuickCourse(WS, "New course").catch(() => undefined);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0]![0] as { data: Record<string, unknown> }).data).toMatchObject({ workspaceId: WS, title: "New course", language: "en" });
  });
});

describe("a completed Setup cannot change the course language", () => {
  it("refuses a different language with 400 COURSE_LANGUAGE_IMMUTABLE and writes nothing (no column change, no snapshot)", async () => {
    seed("en");
    const before = JSON.stringify(row());
    await expect(save(state("es"))).rejects.toMatchObject({ status: 400, errorCode: "COURSE_LANGUAGE_IMMUTABLE" });
    expect(JSON.stringify(row())).toBe(before);
    expect(snapshots()).toHaveLength(1);
  });

  it("refuses even another English spelling (the stored value is never rewritten)", async () => {
    seed("en");
    await expect(save(state("English"))).rejects.toMatchObject({ errorCode: "COURSE_LANGUAGE_IMMUTABLE" });
    expect(row().language).toBe("en");
  });

  it("an ordinary English save still works and keeps the stored language", async () => {
    seed("en");
    const res = await save(state("en", "API Basics 2"));
    expect(res.outcome).toBe("saved");
    expect(row().title).toBe("API Basics 2");
    expect(row().language).toBe("en");
    expect(snapshots()).toHaveLength(2);
  });

  it("historical data is not converted: a legacy non-English course keeps its value when other fields are saved with the UNCHANGED language", async () => {
    seed("es");
    const res = await save(state("es", "Fundamentos"));
    expect(res.outcome).toBe("saved");
    expect(row().language).toBe("es");
    await expect(save(state("en", "Fundamentos 2"))).rejects.toMatchObject({ errorCode: "COURSE_LANGUAGE_IMMUTABLE" }); // not even to English
    expect(row().language).toBe("es");
  });
});

describe("generation is refused for a course stored in another language", () => {
  it("blocks Spanish and other values with 409 COURSE_LANGUAGE_UNSUPPORTED", () => {
    for (const language of ["es", "Spanish", "fr", ""]) {
      let thrown: unknown;
      try {
        assertCourseLanguageSupported({ language });
      } catch (e) {
        thrown = e;
      }
      expect(thrown, JSON.stringify(language)).toMatchObject({ status: 409, errorCode: "COURSE_LANGUAGE_UNSUPPORTED" });
    }
  });
  it("lets every English spelling and a row without a language through (existing workflows are unaffected)", () => {
    for (const language of ["en", "En", "English", "en-US", undefined, null]) expect(() => assertCourseLanguageSupported({ language })).not.toThrow();
  });
});
