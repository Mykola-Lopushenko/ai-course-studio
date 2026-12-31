import { describe, expect, it } from "vitest";
import {
  DEFAULT_COURSE_LANGUAGE,
  SUPPORTED_COURSE_LANGUAGES,
  createCourseQuickSchema,
  completeCourseIntakeSchema,
  intakeBasicsStepSchema,
  isEnglishCourseLanguage,
  updateCourseIntakeSchema,
} from "../src/index";

/** UX-3C.5CD.R5.FIX (approved product decision): English is the only supported course language. Authored; run with the shared Vitest suite. */
describe("English-only course language (shared contracts)", () => {
  it("English is the only supported language and the default", () => {
    expect([...SUPPORTED_COURSE_LANGUAGES]).toEqual(["en"]);
    expect(DEFAULT_COURSE_LANGUAGE).toBe("en");
  });

  it("recognises stored English values (display / generation eligibility) and nothing else", () => {
    for (const v of ["en", "En", " EN ", "English", "english", "en-US", "en-GB"]) expect(isEnglishCourseLanguage(v)).toBe(true);
    for (const v of ["es", "Spanish", "Español", "fr", "", "  ", "english-ish", null, undefined, 3]) expect(isEnglishCourseLanguage(v)).toBe(false);
  });

  it("request bodies: only the canonical 'en' (or no language at all) is accepted by create, autosave and submit", () => {
    for (const schema of [updateCourseIntakeSchema, completeCourseIntakeSchema]) {
      expect(schema.safeParse({}).success).toBe(true);
      expect(schema.safeParse({ language: "en" }).success).toBe(true);
      for (const bad of ["es", "Spanish", "English", "EN", "", "x".repeat(51)]) {
        const r = schema.safeParse({ language: bad });
        expect(r.success, `language ${JSON.stringify(bad)}`).toBe(false);
      }
    }
    expect(createCourseQuickSchema.safeParse({ title: "T" }).success).toBe(true);
    expect(createCourseQuickSchema.safeParse({ title: "T", language: "en" }).success).toBe(true);
    expect(createCourseQuickSchema.safeParse({ title: "T", language: "es" }).success).toBe(false);
  });

  it("the unsupported-language refusal explains itself in plain words", () => {
    const r = updateCourseIntakeSchema.safeParse({ language: "es" });
    expect(!r.success && r.error.issues[0]!.message).toBe("English is the only supported course language right now.");
  });

  it("the merged-view step schema accepts a legacy stored English value but refuses another language (so a legacy non-English draft cannot be submitted)", () => {
    const base = { title: "T", estimatedLengthHours: 3, destinationPlatform: "udemy" as const, description: "A course." };
    expect(intakeBasicsStepSchema.safeParse({ ...base, language: "English" }).success).toBe(true);
    expect(intakeBasicsStepSchema.safeParse({ ...base, language: "en" }).success).toBe(true);
    expect(intakeBasicsStepSchema.safeParse({ ...base, language: "es" }).success).toBe(false);
  });
});
