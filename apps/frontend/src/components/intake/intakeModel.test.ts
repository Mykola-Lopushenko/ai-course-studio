import { describe, expect, it } from "vitest";
import { courseFixture } from "../../../tests/studioHelpers";
import {
  buildIntakePayload,
  clearableText,
  columnsFromCourse,
  composeDraft,
  errorsFromIssues,
  firstInvalidStep,
  friendlyMessage,
  intakeModeOf,
  normalizeRows,
  persistedColumns,
  rowIdForIndex,
  rowsFromValues,
  snapshotOf,
  stepOfField,
  unsupportedClears,
  validateSavePayload,
  validateStepAt,
  type IntakeLists,
} from "./intakeModel";

const lists = (partial: Partial<Record<keyof IntakeLists, string[]>> = {}): IntakeLists => ({
  learningOutcomes: rowsFromValues(partial.learningOutcomes, 1),
  knownCompetitors: rowsFromValues(partial.knownCompetitors, 0),
  sourceLinks: rowsFromValues(partial.sourceLinks, 0),
});

describe("list rows", () => {
  it("gives every row its own stable id and pads to the minimum", () => {
    const rows = rowsFromValues(["a", "b"], 1);
    expect(rows.map((row) => row.value)).toEqual(["a", "b"]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    expect(rowsFromValues(undefined, 1)).toHaveLength(1);
    expect(rowsFromValues(undefined, 0)).toHaveLength(0);
  });

  it("normalizes to trimmed, non-empty values in order", () => {
    expect(normalizeRows([{ id: "1", value: " a " }, { id: "2", value: "  " }, { id: "3", value: "b" }])).toEqual(["a", "b"]);
  });

  it("finds the row behind an error index that counts only non-empty entries", () => {
    const rows = [
      { id: "x", value: "https://a.example" },
      { id: "y", value: "  " },
      { id: "z", value: "bad" },
    ];
    expect(rowIdForIndex(rows, 0)).toBe("x");
    expect(rowIdForIndex(rows, 1)).toBe("z");
    expect(rowIdForIndex(rows, 2)).toBeUndefined();
  });
});

describe("composeDraft", () => {
  it("writes a list when it has entries, replacing any stale copy in the draft", () => {
    const draft = composeDraft({ audienceAndGoals: { learningOutcomes: ["old"] } }, lists({ learningOutcomes: ["new "] }), null);
    expect(draft.audienceAndGoals?.learningOutcomes).toEqual(["new"]);
  });

  it("leaves out a list that was never saved and is still empty, and creates no empty section for it", () => {
    const draft = composeDraft({}, lists(), null);
    expect(draft).toEqual({});
  });

  it("writes an emptied list as [] when it had been saved, so the removal persists", () => {
    const saved = { researchAndSources: { sourceLinks: ["https://a.example"] } };
    const draft = composeDraft(saved, lists(), saved);
    expect(draft.researchAndSources?.sourceLinks).toEqual([]);
  });

  it("keeps every other draft field untouched", () => {
    const draft = composeDraft(
      { styleAndConstraints: { teachingStyle: "Practical", constraints: "x" }, researchAndSources: { includeMarketResearch: false, sourceNotes: "n" } },
      lists({ knownCompetitors: ["Rival"] }),
      null,
    );
    expect(draft.styleAndConstraints).toEqual({ teachingStyle: "Practical", constraints: "x", knownCompetitors: ["Rival"] });
    expect(draft.researchAndSources).toEqual({ includeMarketResearch: false, sourceNotes: "n" });
  });
});

describe("payload", () => {
  const course = courseFixture({ format: "Video", description: "Saved description", targetAudience: null });

  it("has exactly the existing request fields", () => {
    const payload = buildIntakePayload(columnsFromCourse(course), {}, course);
    expect(Object.keys(JSON.parse(JSON.stringify(payload))).sort()).toEqual(
      ["description", "destinationPlatform", "estimatedLengthHours", "format", "intakeDraft", "title"].sort(), // R5.FIX: the language is never sent
    );
  });

  it("clears a saved optional value with an empty string and leaves a never-saved one out", () => {
    expect(clearableText("", "Saved")).toBe("");
    expect(clearableText("", null)).toBeUndefined();
    expect(clearableText("", "")).toBeUndefined();
    expect(clearableText("New", "Saved")).toBe("New");
    const cleared = buildIntakePayload({ ...columnsFromCourse(course), format: "", targetAudience: "" }, {}, course);
    expect(cleared.format).toBe("");
    expect(cleared.targetAudience).toBeUndefined();
  });
});

describe("validation", () => {
  const full = courseFixture({
    description: "d",
    targetAudience: "t",
    intakeDraft: { audienceAndGoals: { audienceExpertiseLevel: "mixed", learningOutcomes: ["o"] }, styleAndConstraints: { teachingStyle: "Friendly" } },
  });

  it("accepts complete answers on every step", () => {
    expect(firstInvalidStep(columnsFromCourse(full), full.intakeDraft ?? {})).toBeNull();
  });

  it("reports the first invalid step with friendly messages", () => {
    const course = courseFixture({ description: "d", estimatedLengthHours: null, destinationPlatform: null });
    const result = firstInvalidStep(columnsFromCourse(course), {});
    expect(result?.step).toBe(0);
    expect(result?.errors.estimatedLengthHours).toBe("Enter an estimated length");
    expect(result?.errors.destinationPlatform).toBeDefined();
  });

  it("asks for a teaching style with the style step's own message, not a generic 'Required'", () => {
    const errors = validateStepAt(2, columnsFromCourse(full), {});
    expect(errors?.teachingStyle).toBe("Choose or describe a teaching style");
  });

  it("rewords generic messages and leaves specific ones alone", () => {
    expect(friendlyMessage("estimatedLengthHours", "Expected integer, received float")).toBe("Enter a whole number of hours.");
    expect(friendlyMessage("sourceLinks.2", "Enter a valid URL")).toContain("https://example.com");
    expect(friendlyMessage("commercialGoal", "String must contain at most 1000 character(s)")).toBe("Use 1000 characters or fewer.");
    expect(friendlyMessage("targetAudience", "Target audience is required")).toBe("Target audience is required");
  });

  it("keeps the first message per field", () => {
    expect(errorsFromIssues([{ path: ["a"], message: "first" }, { path: ["a"], message: "second" }])).toEqual({ a: "first" });
  });

  it("checks a save payload against the shared request schema and reports intake-draft errors by field", () => {
    expect(validateSavePayload({ title: "ok", language: "en" })).toBeNull();
    expect(validateSavePayload({ title: "", language: "en" })?.title).toBe("Enter a course title.");
    // R5.FIX (English only): any other language is refused by the shared request schema, with a plain explanation.
    expect(validateSavePayload({ title: "ok", language: "es" } as never)?.language).toBe("English is the only supported course language right now.");
    const links = validateSavePayload({ intakeDraft: { researchAndSources: { sourceLinks: ["https://ok.example", "nope"] } } });
    expect(Object.keys(links ?? {})).toEqual(["sourceLinks.1"]);
  });

  it("maps every field to the step that owns it", () => {
    expect(stepOfField("title")).toBe(0);
    expect(stepOfField("destinationPlatformOther")).toBe(0);
    expect(stepOfField("learningOutcomes")).toBe(1);
    expect(stepOfField("teachingStyle")).toBe(2);
    expect(stepOfField("knownCompetitors.1")).toBe(2);
    expect(stepOfField("sourceLinks.0")).toBe(3);
    expect(stepOfField("sourceNotes")).toBe(3);
  });
});

describe("intake mode", () => {
  it("tells new, continuing and editing apart from the loaded course alone", () => {
    const base = { description: null, targetAudience: null, estimatedLengthHours: null, destinationPlatform: null, format: null, intakeDraft: null, intakeCompletedAt: null };
    expect(intakeModeOf(courseFixture(base))).toBe("new");
    expect(intakeModeOf(courseFixture({ ...base, description: "x" }))).toBe("continue");
    expect(intakeModeOf(courseFixture({ ...base, intakeDraft: {} }))).toBe("continue");
    expect(intakeModeOf(courseFixture({ ...base, intakeCompletedAt: "2026-01-01T00:00:00.000Z" }))).toBe("edit");
  });
});

describe("whitespace and unsaved-change tracking (UX-3C.3-B)", () => {
  const course = courseFixture({ description: "Saved", targetAudience: "Saved audience", estimatedLengthHours: 4, destinationPlatform: "udemy" });

  it("treats whitespace-only text as empty: it clears a saved value and is never sent as an answer", () => {
    expect(clearableText("   ", "Saved")).toBe("");
    expect(clearableText("  ", null)).toBeUndefined();
    const payload = buildIntakePayload({ ...columnsFromCourse(course), title: "  ", language: " ", description: "   ", targetAudience: "\n" }, {}, course);
    expect(payload.title).toBe("");
    expect(payload).not.toHaveProperty("language"); // R5.FIX: never part of a request body, whatever the local column holds
    expect(payload.description).toBe("");
    expect(payload.targetAudience).toBe("");
  });

  it("does not let whitespace pass a required answer on any step", () => {
    const blank = { ...columnsFromCourse(course), description: "  ", targetAudience: "  " };
    expect(validateStepAt(0, blank, {})?.description).toBe("Description is required");
    expect(validateStepAt(1, blank, { audienceAndGoals: { audienceExpertiseLevel: "mixed", learningOutcomes: ["o"] } })?.targetAudience).toBe("Target audience is required");
    expect(validateStepAt(2, blank, { styleAndConstraints: { teachingStyle: "   " } })?.teachingStyle).toBe("Choose or describe a teaching style");
  });

  it("words a negative length like the other length messages", () => {
    expect(friendlyMessage("estimatedLengthHours", "Number must be greater than or equal to 0")).toBe("Enter an estimated length greater than 0");
    expect(validateSavePayload({ estimatedLengthHours: -3 })?.estimatedLengthHours).toBe("Enter an estimated length greater than 0");
  });

  it("ignores empty strings when comparing snapshots, but not real changes", () => {
    const columns = columnsFromCourse(course);
    expect(snapshotOf(columns, { audienceAndGoals: { commercialGoal: "" } })).toBe(snapshotOf(columns, { audienceAndGoals: {} }));
    expect(snapshotOf({ ...columns, format: "" }, {})).toBe(snapshotOf(columns, {}));
    expect(snapshotOf({ ...columns, format: "x" }, {})).not.toBe(snapshotOf(columns, {}));
    expect(snapshotOf(columns, { audienceAndGoals: { commercialGoal: "x" } })).not.toBe(snapshotOf(columns, {}));
  });

  it("keeps the stored length and platform when they were emptied, because the endpoint cannot clear them", () => {
    const emptied = { ...columnsFromCourse(course), estimatedLengthHours: undefined, destinationPlatform: undefined, description: "" };
    const persisted = persistedColumns(emptied, course);
    expect(persisted.estimatedLengthHours).toBe(4);
    expect(persisted.destinationPlatform).toBe("udemy");
    expect(persisted.description).toBe("");
    expect(snapshotOf(persisted, {})).not.toBe(snapshotOf(emptied, {}));
    const changed = persistedColumns({ ...emptied, estimatedLengthHours: 9, destinationPlatform: "kajabi" }, course);
    expect(changed.estimatedLengthHours).toBe(9);
    expect(changed.destinationPlatform).toBe("kajabi");
  });
});

describe("partial drafts versus completion, field by field (UX-3C.3-B.1)", () => {
  const NEVER_SET = courseFixture({ description: null, targetAudience: null, format: null, estimatedLengthHours: null, destinationPlatform: null, intakeDraft: null });
  const SAVED = courseFixture({ description: "Saved", targetAudience: "Saved audience", format: "Video", estimatedLengthHours: 4, destinationPlatform: "udemy", intakeDraft: null });
  /** The request the wizard would send, and whether the endpoint's own schema accepts it. */
  const save = (course: ReturnType<typeof courseFixture>, edit: Partial<ReturnType<typeof columnsFromCourse>>, draft = {}) => {
    const payload = buildIntakePayload({ ...columnsFromCourse(course), ...edit }, draft, course);
    return { payload, rejected: validateSavePayload(payload) };
  };

  it("description and target audience: an unset one is omitted, a saved one cleared to an empty string; both are valid partial drafts but never valid completion", () => {
    for (const [course, key] of [[NEVER_SET, "unset"], [SAVED, "saved"]] as const) {
      for (const blank of ["", "   "]) {
        const { payload, rejected } = save(course, { description: blank, targetAudience: blank });
        expect(rejected, `${key} / ${JSON.stringify(blank)}`).toBeNull();
        expect(payload.description).toBe(key === "saved" ? "" : undefined);
        expect(payload.targetAudience).toBe(key === "saved" ? "" : undefined);
      }
    }
    const columns = { ...columnsFromCourse(SAVED), description: "", targetAudience: "  " };
    expect(validateStepAt(0, columns, {})?.description).toBe("Description is required");
    expect(validateStepAt(1, columns, { audienceAndGoals: { audienceExpertiseLevel: "mixed", learningOutcomes: ["o"] } })?.targetAudience).toBe("Target audience is required");
  });

  it("title: blank (empty or whitespace) is sent as an empty string, which the endpoint rejects, so it is explained and never stored; the language is never sent (English only)", () => {
    for (const blank of ["", "   "]) {
      const { payload, rejected } = save(SAVED, { title: blank });
      expect(payload.title).toBe("");
      expect(payload).not.toHaveProperty("language");
      expect(rejected?.title).toBe("Enter a course title.");
      expect(rejected).not.toHaveProperty("language");
    }
  });

  it("format: optional everywhere; clearing a saved one sends an empty string that both the endpoint and completion accept", () => {
    expect(save(NEVER_SET, { format: "" }).payload.format).toBeUndefined();
    const cleared = save(SAVED, { format: "" });
    expect(cleared.payload.format).toBe("");
    expect(cleared.rejected).toBeNull();
    expect(validateStepAt(0, { ...columnsFromCourse(SAVED), format: "" }, {})).toBeNull();
  });

  it("target length and platform: unset is a valid partial draft (omitted) but not valid completion; a SAVED one cannot be removed", () => {
    const unset = save(NEVER_SET, {});
    expect(unset.rejected).toBeNull();
    expect("estimatedLengthHours" in JSON.parse(JSON.stringify(unset.payload))).toBe(false);
    expect("destinationPlatform" in JSON.parse(JSON.stringify(unset.payload))).toBe(false);
    expect(unsupportedClears(columnsFromCourse(NEVER_SET), NEVER_SET)).toBeNull();
    expect(validateStepAt(0, columnsFromCourse(NEVER_SET), {})).toMatchObject({ estimatedLengthHours: "Enter an estimated length", destinationPlatform: "Choose an option." });

    const removed = { ...columnsFromCourse(SAVED), estimatedLengthHours: undefined, destinationPlatform: undefined };
    expect(unsupportedClears(removed, SAVED)).toEqual({
      estimatedLengthHours: "A saved target length can't be removed. Enter a new length to save.",
      destinationPlatform: "A saved platform can't be removed. Choose a platform to save.",
    });
    expect(unsupportedClears({ ...removed, estimatedLengthHours: 6 }, SAVED)).toHaveProperty("destinationPlatform");
    expect(unsupportedClears(columnsFromCourse(SAVED), SAVED)).toBeNull();
  });

  it("learning outcomes: an unsaved empty list is left out, a saved one emptied is sent as [], and completion needs at least one", () => {
    const columns = columnsFromCourse(SAVED);
    const empty = lists();
    expect(composeDraft({}, empty, null)).toEqual({});
    const savedDraft = { audienceAndGoals: { learningOutcomes: ["Old"] } };
    const emptied = composeDraft(savedDraft, empty, savedDraft);
    expect(emptied.audienceAndGoals?.learningOutcomes).toEqual([]);
    expect(validateSavePayload(buildIntakePayload(columns, emptied, SAVED))).toBeNull();
    expect(validateStepAt(1, columns, emptied)?.learningOutcomes).toBe("Add at least one learning outcome");
  });
});

describe("target length wording (UX-3C.3-R2-Fix1)", () => {
  const columns = columnsFromCourse(courseFixture({ description: "d", estimatedLengthHours: 4, destinationPlatform: "udemy" }));
  const lengthError = (value: number | undefined) => validateStepAt(0, { ...columns, estimatedLengthHours: value }, {})?.estimatedLengthHours;

  it("tells a fraction from a missing value on the step check, although the schema words both the same", () => {
    expect(lengthError(2.5)).toBe("Enter a whole number of hours.");
    expect(lengthError(undefined)).toBe("Enter an estimated length");
    expect(lengthError(0)).toBe("Enter an estimated length greater than 0");
    expect(lengthError(-3)).toBe("Enter an estimated length greater than 0");
    expect(lengthError(4)).toBeUndefined();
  });

  it("uses the same wording when the save payload is checked", () => {
    expect(validateSavePayload({ estimatedLengthHours: 2.5 })?.estimatedLengthHours).toBe("Enter a whole number of hours.");
    expect(validateSavePayload({ estimatedLengthHours: -3 })?.estimatedLengthHours).toBe("Enter an estimated length greater than 0");
    expect(validateSavePayload({ estimatedLengthHours: 3 })).toBeNull();
  });
});
