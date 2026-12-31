import { describe, expect, it } from "vitest";
import { completedIntakeStateSchema } from "@ai-course-builder/shared";
import { ApiError } from "@/lib/api-client";
import { courseFixture } from "../../../tests/studioHelpers";
import {
  COMPLETED_COURSE,
  DIVERGED_META,
  IN_SYNC_META,
  LIVE_UNREADABLE_META,
  NO_SNAPSHOT_META,
  REVISION_A,
  SNAPSHOT_UNREADABLE_META,
} from "../../../tests/intakeHelpers";
import { buildCompletedIntakeState, describeCompletedIntakeFailure, resolveCompletedEditSession } from "./completedIntakeModel";
import { columnsFromCourse } from "./intakeModel";

const columns = () => columnsFromCourse(COMPLETED_COURSE);
const draft = () => COMPLETED_COURSE.intakeDraft ?? {};

describe("buildCompletedIntakeState", () => {
  it("maps a complete form to a state the strict shared schema accepts, with every key explicit", () => {
    const built = buildCompletedIntakeState(columns(), draft());
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(completedIntakeStateSchema.safeParse(built.state).success).toBe(true);
    expect(built.state).toEqual({
      basics: {
        title: "Contracts for Freelancers",
        language: "English",
        estimatedLengthHours: 4,
        destinationPlatform: "udemy",
        destinationPlatformOther: null,
        format: null,
        description: "Learn to read client contracts.",
      },
      audienceAndGoals: {
        targetAudience: "Freelance designers",
        audienceExpertiseLevel: "beginner",
        learningOutcomes: ["Read a contract"],
        commercialGoal: null,
      },
      styleAndConstraints: { teachingStyle: "Practical", constraints: null, prohibitedContent: null, knownCompetitors: [], userInstructions: null },
      researchAndSources: { includeMarketResearch: null, sourceLinks: [], sourceNotes: null },
    });
  });

  it("keeps values the user did not touch and trims text, turning blank optional text into null", () => {
    const built = buildCompletedIntakeState(
      { ...columns(), description: "  Trimmed  ", format: "   " },
      {
        ...draft(),
        styleAndConstraints: { teachingStyle: "Practical", constraints: "Keep it short", knownCompetitors: ["Rival"] },
        researchAndSources: { includeMarketResearch: false, sourceLinks: ["https://example.com/a"], sourceNotes: "  " },
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.state.basics.description).toBe("Trimmed");
    expect(built.state.basics.format).toBeNull();
    expect(built.state.styleAndConstraints).toMatchObject({ constraints: "Keep it short", knownCompetitors: ["Rival"] });
    expect(built.state.researchAndSources).toEqual({ includeMarketResearch: false, sourceLinks: ["https://example.com/a"], sourceNotes: null });
  });

  it("keeps the 'other' platform text only for the 'other' platform", () => {
    const withOther = buildCompletedIntakeState(
      { ...columns(), destinationPlatform: "other" },
      { ...draft(), basics: { destinationPlatformOther: " My site " } },
    );
    expect(withOther.ok && withOther.state.basics.destinationPlatformOther).toBe("My site");
    const stale = buildCompletedIntakeState(columns(), { ...draft(), basics: { destinationPlatformOther: "Leftover" } });
    expect(stale.ok && stale.state.basics.destinationPlatformOther).toBeNull();
    const missing = buildCompletedIntakeState({ ...columns(), destinationPlatform: "other" }, draft());
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(Object.keys(missing.errors)).toContain("destinationPlatformOther");
  });

  it("rejects an invalid submission with field-keyed, friendly errors", () => {
    const built = buildCompletedIntakeState({ ...columns(), estimatedLengthHours: undefined, title: "" }, { ...draft(), audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: [] } });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(Object.keys(built.errors)).toEqual(expect.arrayContaining(["title", "estimatedLengthHours", "learningOutcomes"]));
    for (const message of Object.values(built.errors)) expect(message).not.toMatch(/zod|invalid_type|Required$/);
  });
});

describe("resolveCompletedEditSession", () => {
  const withIntake = (intake: unknown, extra = {}) => courseFixture({ ...COMPLETED_COURSE, intake: intake as never, ...extra });

  it("saves an in-sync intake and reconciles the three verified reconcilable states", () => {
    expect(resolveCompletedEditSession(withIntake(IN_SYNC_META))).toEqual({ status: "ready", baseRevision: REVISION_A, mutation: "save", syncState: "in_sync" });
    for (const meta of [DIVERGED_META, NO_SNAPSHOT_META, SNAPSHOT_UNREADABLE_META]) {
      expect(resolveCompletedEditSession(withIntake(meta))).toMatchObject({ status: "ready", baseRevision: REVISION_A, mutation: "reconcile" });
    }
  });

  it("fails closed for missing metadata, unreadable live data, unknown states and a missing revision", () => {
    expect(resolveCompletedEditSession(withIntake(undefined))).toEqual({ status: "unavailable", reason: "no_metadata" });
    expect(resolveCompletedEditSession(withIntake(null))).toEqual({ status: "unavailable", reason: "no_metadata" });
    expect(resolveCompletedEditSession(withIntake(LIVE_UNREADABLE_META))).toMatchObject({ status: "unavailable" });
    expect(resolveCompletedEditSession(withIntake({ syncState: "brand_new", revision: REVISION_A, snapshot: null }))).toEqual({ status: "unavailable", reason: "unknown_state" });
    expect(resolveCompletedEditSession(withIntake({ ...IN_SYNC_META, revision: null }))).toEqual({ status: "unavailable", reason: "no_revision" });
    expect(resolveCompletedEditSession(withIntake({ ...IN_SYNC_META, revision: "" }))).toEqual({ status: "unavailable", reason: "no_revision" });
  });

  it("never allows an archived course, whatever its intake says", () => {
    expect(resolveCompletedEditSession(withIntake(IN_SYNC_META, { status: "archived" }))).toEqual({ status: "archived" });
    expect(resolveCompletedEditSession(withIntake(IN_SYNC_META, { archivedAt: "2026-02-01T00:00:00.000Z" }))).toEqual({ status: "archived" });
  });
});

describe("describeCompletedIntakeFailure", () => {
  const failure = (status: number, code: string | null) => describeCompletedIntakeFailure(new ApiError(status, "raw backend text", code));

  it("explains each backend code in plain language, never with the raw message", () => {
    const codes = ["INTAKE_REVISION_CONFLICT", "INTAKE_RECONCILIATION_REQUIRED", "INTAKE_NOT_DIVERGED", "COURSE_ARCHIVED", "INTAKE_NOT_COMPLETED", "INTAKE_LIVE_DATA_MALFORMED"];
    for (const code of codes) {
      const result = failure(409, code);
      expect(result.message).not.toContain("raw backend text");
      expect(result.message).not.toContain(code);
    }
    expect(failure(409, "INTAKE_REVISION_CONFLICT")).toMatchObject({ kind: "conflict", canReload: true });
    expect(failure(409, "COURSE_ARCHIVED")).toMatchObject({ kind: "archived", canReload: false });
  });

  it("treats a network error or a server error as an uncertain outcome", () => {
    expect(describeCompletedIntakeFailure(new TypeError("Failed to fetch"))).toMatchObject({ kind: "uncertain" });
    expect(failure(500, null)).toMatchObject({ kind: "uncertain" });
    expect(failure(500, null).message).toMatch(/couldn't confirm/);
  });
});
