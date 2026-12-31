import { describe, expect, it } from "vitest";
import { LEARNING_OUTCOMES_MAX_COUNT, LEARNING_OUTCOME_MAX_LENGTH } from "@ai-course-builder/shared";
import { describeIssue, isDirty, moveItem, ordinal, splitActionPhrase, textsOf, toItems, validateItems } from "./outcomesModel";

describe("outcomesModel", () => {
  it("numbers outcomes 01, 02 ...", () => {
    expect([0, 1, 9, 10].map(ordinal)).toEqual(["01", "02", "10", "11"]);
  });

  it("moves an item and ignores out-of-range moves", () => {
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b"], 0, -1)).toEqual(["a", "b"]);
    expect(moveItem(["a", "b"], 1, 2)).toEqual(["a", "b"]);
  });

  it("detects unsaved changes by trimmed text and order", () => {
    const saved = ["A", "B"];
    expect(isDirty(toItems(saved), saved)).toBe(false);
    expect(isDirty(toItems(["A ", "B"]), saved)).toBe(false); // whitespace only
    expect(isDirty(toItems(["B", "A"]), saved)).toBe(true); // reorder is a change
    expect(isDirty(toItems(["A"]), saved)).toBe(true);
  });

  it("validates with the shared limits and never drops blanks silently", () => {
    expect(validateItems([])).toEqual([{ kind: "none" }]);
    expect(validateItems(toItems(["ok", "  "]))).toEqual([{ kind: "empty", index: 1 }]);
    expect(validateItems(toItems(["x".repeat(LEARNING_OUTCOME_MAX_LENGTH + 1)]))).toEqual([{ kind: "too_long", index: 0 }]);
    expect(validateItems(toItems(Array.from({ length: LEARNING_OUTCOMES_MAX_COUNT + 1 }, () => "o")))).toContainEqual({ kind: "too_many" });
    expect(validateItems(toItems(["x".repeat(LEARNING_OUTCOME_MAX_LENGTH)]))).toEqual([]);
  });

  it("describes issues in plain language with the outcome number", () => {
    expect(describeIssue({ kind: "empty", index: 2 })).toContain("03");
  });

  it("sends trimmed texts in order", () => {
    expect(textsOf(toItems([" a ", "b"]))).toEqual(["a", "b"]);
  });
});

describe("splitActionPhrase (render-only emphasis, F8)", () => {
  it("emphasises a leading learning verb and never changes the text", () => {
    for (const text of ["Explain how caching works", "  Apply the rule to a new case", "Plan and execute a release", "Design or review an API"]) {
      const { lead, rest } = splitActionPhrase(text);
      expect(lead + rest).toBe(text);
      expect(lead.length).toBeGreaterThan(0);
    }
    expect(splitActionPhrase("Plan and execute a release").lead).toBe("Plan and execute");
    expect(splitActionPhrase("Explain how caching works").lead).toBe("Explain");
  });
  it("does not guess: unknown first words, empty text and a non-verb after 'and' get no / limited emphasis", () => {
    expect(splitActionPhrase("Caching is useful")).toEqual({ lead: "", rest: "Caching is useful" });
    expect(splitActionPhrase("")).toEqual({ lead: "", rest: "" });
    expect(splitActionPhrase("Explain and the rest").lead).toBe("Explain");
  });
});
