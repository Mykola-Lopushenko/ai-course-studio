import { describe, expect, it } from "vitest";
import type { CourseDetail } from "@ai-course-builder/shared";
import type { StageInfo, StageKey, StageState } from "@/components/workspace/StageProgress";
import {
  CONTINUE_PARAM,
  computeContinueStage,
  computeDefaultStage,
  continuePath,
  coursePath,
  matchCourseRoute,
  SECTION_LABEL,
  STAGE_SEGMENT,
  STUDIO_SECTIONS,
} from "./courseStages";

const course = (intakeCompletedAt: string | null = "2026-01-01T00:00:00.000Z") => ({ id: "c1", intakeCompletedAt }) as unknown as CourseDetail;

function stages(states: Partial<Record<StageKey, StageState>>): StageInfo[] {
  const keys: StageKey[] = ["setup", "brief", "research", "strategy", "outline", "script"];
  return keys.map((key) => ({ key, label: key, state: states[key] ?? "not_started", note: "", compactStatus: "", unavailable: false }));
}

describe("coursePath", () => {
  it("maps every section to its URL, with Lessons on /lessons", () => {
    expect(coursePath("c1")).toBe("/app/courses/c1");
    expect(coursePath("c1", "overview")).toBe("/app/courses/c1");
    expect(coursePath("c1", "script")).toBe("/app/courses/c1/lessons");
    for (const [key, segment] of Object.entries(STAGE_SEGMENT)) {
      expect(coursePath("c1", key as StageKey)).toBe(`/app/courses/c1/${segment}`);
    }
  });

  it("encodes the id and never changes its case", () => {
    expect(coursePath("A b/c")).toBe("/app/courses/A%20b%2Fc");
    expect(coursePath("AbC")).toBe("/app/courses/AbC");
  });

  it("lists Overview first and every section once, each with a label", () => {
    expect(STUDIO_SECTIONS[0]).toBe("overview");
    expect(new Set(STUDIO_SECTIONS).size).toBe(7);
    for (const section of STUDIO_SECTIONS) expect(SECTION_LABEL[section].length).toBeGreaterThan(0);
  });
});

describe("continuePath", () => {
  it("is the Overview URL with the explicit continue parameter", () => {
    expect(CONTINUE_PARAM).toBe("continue");
    expect(continuePath("c1")).toBe("/app/courses/c1?continue=1");
  });
});

describe("matchCourseRoute", () => {
  it.each([
    ["/app/courses/c1", { courseId: "c1", section: "overview" }],
    ["/app/courses/c1/", { courseId: "c1", section: "overview" }],
    ["/app/courses/c1/setup", { courseId: "c1", section: "setup" }],
    ["/app/courses/c1/intake", { courseId: "c1", section: "setup" }],
    ["/app/courses/c1/brief", { courseId: "c1", section: "brief" }],
    ["/app/courses/c1/research", { courseId: "c1", section: "research" }],
    ["/app/courses/c1/strategy", { courseId: "c1", section: "strategy" }],
    ["/app/courses/c1/outline", { courseId: "c1", section: "outline" }],
    ["/app/courses/c1/lessons", { courseId: "c1", section: "script" }],
    ["/app/courses/c1/lessons/l9", { courseId: "c1", section: "script", lessonId: "l9" }],
    ["/APP/Courses/AbC/BRIEF", { courseId: "AbC", section: "brief" }],
    ["/app/courses/A%20b/lessons", { courseId: "A b", section: "script" }],
  ])("%s", (pathname, expected) => {
    expect(matchCourseRoute(pathname)).toEqual(expected);
  });

  it.each([
    "/",
    "/app",
    "/app/courses",
    "/app/courses/",
    "/app/courses/new",
    "/app/courses/NEW",
    "/app/billing",
    "/app/courses/c1/unknown",
    "/app/courses/c1/lessons/l9/extra",
    "/app/courses/c1/brief/extra",
    "/app/courses/%E0%A4%A",
    "/sign-in",
  ])("%s is not a course route", (pathname) => {
    expect(matchCourseRoute(pathname)).toBeNull();
  });
});

describe("computeDefaultStage / computeContinueStage", () => {
  it("starts at Setup until intake is complete", () => {
    expect(computeDefaultStage(course(null), stages({ setup: "active" }))).toBe("setup");
    expect(computeContinueStage(course(null), stages({ setup: "active" }))).toBe("setup");
  });

  it("goes to Brief until the brief is done", () => {
    expect(computeContinueStage(course(), stages({ setup: "done", brief: "active" }))).toBe("brief");
    expect(computeContinueStage(course(), stages({ setup: "done", brief: "attention" }))).toBe("brief");
  });

  it("goes to Strategy once the brief is done and the strategy is not", () => {
    expect(computeContinueStage(course(), stages({ setup: "done", brief: "done", strategy: "active" }))).toBe("strategy");
    expect(computeContinueStage(course(), stages({ setup: "done", brief: "done", strategy: "attention" }))).toBe("strategy");
  });

  it("goes to Outline while the outline exists but is not approved, or is ready to start", () => {
    const upstream = { setup: "done", brief: "done", strategy: "done" } as const;
    expect(computeContinueStage(course(), stages({ ...upstream, outline: "active" }))).toBe("outline");
    expect(computeContinueStage(course(), stages({ ...upstream, outline: "attention" }))).toBe("outline");
  });

  it("goes to Lessons only when the outline stage is done (approved or waived)", () => {
    const upstream = { setup: "done", brief: "done", strategy: "done" } as const;
    expect(computeDefaultStage(course(), stages({ ...upstream, outline: "done", script: "active" }))).toBe("outline");
    expect(computeContinueStage(course(), stages({ ...upstream, outline: "done", script: "active" }))).toBe("script");
  });
});
