import { describe, expect, it } from "vitest";
import {
  NOT_A_NUMBER_MESSAGE,
  canEditValue,
  editableKind,
  hasEditableField,
  initialEditValue,
  isPlainObject,
  jsonNumberProblem,
  numberErrors,
  numberProblem,
  numberTextFor,
  parseJsonObject,
  parseNumberText,
  sameValue,
  valueNumberProblem,
} from "./recommendationEditorModel";

describe("editableKind", () => {
  it("decides the control from the value's own JSON type only", () => {
    expect(editableKind("text")).toBe("string");
    expect(editableKind(0)).toBe("number");
    expect(editableKind(10.5)).toBe("number");
    expect(editableKind(false)).toBe("boolean");
    expect(editableKind(["a", "b"])).toBe("stringList");
    expect(editableKind([])).toBe("stringList");
    expect(editableKind(null)).toBe("null");
  });

  it("keeps anything it cannot edit safely as complex", () => {
    expect(editableKind({ a: 1 })).toBe("complex");
    expect(editableKind([1, 2])).toBe("complex");
    expect(editableKind(["a", 1])).toBe("complex");
    expect(editableKind(Number.NaN)).toBe("complex");
    expect(editableKind(undefined)).toBe("complex");
  });
});

describe("parseNumberText", () => {
  it("accepts finite numbers without reformatting them", () => {
    expect(parseNumberText("10")).toBe(10);
    expect(parseNumberText(" 7.5 ")).toBe(7.5);
    expect(parseNumberText("0")).toBe(0);
    expect(parseNumberText("-3")).toBe(-3);
  });

  it("rejects empty, non-numeric and non-finite entries", () => {
    for (const text of ["", "  ", "abc", "1e999", "Infinity", "NaN", "12px"]) {
      expect(parseNumberText(text)).toBeNull();
    }
  });
});

describe("parseJsonObject", () => {
  it("accepts a JSON object", () => {
    expect(parseJsonObject('{"a":1,"b":[true,null]}')).toEqual({ ok: true, value: { a: 1, b: [true, null] } });
    expect(parseJsonObject("{}")).toEqual({ ok: true, value: {} });
  });

  it("explains a syntax error", () => {
    const result = parseJsonObject("{ nope");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/isn't valid JSON/i);
  });

  it("rejects every root that is not an object", () => {
    for (const text of ["[1,2]", "null", "5", '"text"', "true", ""]) {
      const result = parseJsonObject(text);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
  });
});

describe("number helpers", () => {
  it("starts each numeric property from exactly what is stored, including 0", () => {
    expect(numberTextFor({ a: 0, b: 10.5, c: "7", d: false })).toEqual({ a: "0", b: "10.5" });
  });

  it("reports only numeric properties whose text is not a finite number", () => {
    expect(numberErrors({ a: 1, b: 2 }, { a: "x", b: "2" })).toEqual({ a: "Enter a number, for example 10 or 7.5." });
    expect(numberErrors({ a: "text" }, { a: "x" })).toEqual({});
  });
});

describe("value helpers", () => {
  it("starts an edit from the saved edit, else the suggestion, else nothing", () => {
    expect(initialEditValue({ a: 1 }, { a: 2 })).toEqual({ a: 2 });
    expect(initialEditValue({ a: 1 }, null)).toEqual({ a: 1 });
    expect(initialEditValue(undefined, undefined)).toEqual({});
  });

  it("compares structurally and recognizes plain objects", () => {
    expect(sameValue({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(sameValue({ a: 1 }, { a: "1" })).toBe(false);
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
  });
});

describe("lossless numbers in Advanced JSON", () => {
  it("rejects a number that would overflow to Infinity at any depth, in objects and in lists", () => {
    for (const text of ['{"a":1e999}', '{"a":-1e999}', '{"a":{"b":{"c":1e999}}}', '{"a":[1,2,1e999]}', '{"a":[{"b":[1e400]}]}']) {
      const result = parseJsonObject(text);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/too large/i);
    }
  });

  it("rejects whole numbers beyond the safe integer range instead of silently rounding them", () => {
    for (const text of ['{"a":9007199254740993}', '{"a":12345678901234567890}', '{"a":-9007199254740993}', '{"a":[9007199254740992]}']) {
      const result = parseJsonObject(text);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/can't be saved/i);
    }
  });

  it("rejects decimals that would be rounded and values that would underflow to zero", () => {
    expect(parseJsonObject('{"a":0.1234567890123456789}').ok).toBe(false);
    expect(parseJsonObject('{"a":1e-999}').ok).toBe(false);
  });

  it("accepts finite numbers at the safe boundaries and keeps zero, false, null, empty text and empty lists", () => {
    const text = '{"max":9007199254740991,"min":-9007199254740991,"zero":0,"negZero":-0,"tenth":0.1,"small":1.5e-7,"float":0.30000000000000004,"off":false,"none":null,"empty":"","list":[]}';
    const result = parseJsonObject(text);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.max).toBe(9007199254740991);
      expect(result.value.min).toBe(-9007199254740991);
      expect(result.value).toMatchObject({ zero: 0, tenth: 0.1, small: 1.5e-7, float: 0.30000000000000004, off: false, none: null, empty: "", list: [] });
      // Negative zero is accepted; JSON cannot carry its sign, so it is serialized as 0 (documented limit).
      expect(JSON.stringify(result.value.negZero)).toBe("0");
    }
  });

  it("does not mistake digits inside text for numbers, even with escaped quotes", () => {
    expect(parseJsonObject('{"s":"12345678901234567890 and 1e999"}').ok).toBe(true);
    expect(parseJsonObject('{"s":"say \\"1e999\\" loudly","n":1}').ok).toBe(true);
    expect(jsonNumberProblem('{"s":"no numbers here"}')).toBeNull();
  });

  it("finds a non-finite or unsafe number inside an existing value, with its path", () => {
    expect(valueNumberProblem({ a: 1, b: { c: [0, Number.NaN] } })).toBe("value.b.c[1] is not a finite number.");
    expect(valueNumberProblem({ a: Number.POSITIVE_INFINITY })).toBe("value.a is not a finite number.");
    expect(valueNumberProblem({ a: 2 ** 60 })).toMatch(/value\.a is a whole number too large/);
    expect(valueNumberProblem({ a: 0, b: false, c: null, d: "", e: [], f: [1.5, -3], g: {} })).toBeNull();
  });
});

describe("lossless numbers in a number field", () => {
  it("explains why a typed number cannot be stored exactly", () => {
    expect(numberProblem("abc")).toBe(NOT_A_NUMBER_MESSAGE);
    expect(numberProblem("")).toBe(NOT_A_NUMBER_MESSAGE);
    expect(numberProblem("0x10")).toBe(NOT_A_NUMBER_MESSAGE);
    expect(numberProblem("1e999")).toMatch(/too large/i);
    expect(numberProblem("9007199254740993")).toMatch(/can't be larger/i);
    expect(numberProblem("1e-999")).toMatch(/too close to zero/i);
    expect(numberProblem("0.1234567890123456789")).toMatch(/at most 15 significant digits/i);
  });

  it("accepts ordinary numbers and the safe boundaries", () => {
    for (const text of ["10", "7.5", "0", "-0", "-3", "7.", ".5", "1e3", "9007199254740991", "-9007199254740991", "0.30000000000000004"]) {
      expect(numberProblem(text)).toBeNull();
    }
    expect(parseNumberText("0x10")).toBeNull();
    expect(parseNumberText("9007199254740991")).toBe(9007199254740991);
  });
});

describe("which values offer an Edit workflow", () => {
  it("finds a structured control for text, numbers, yes/no values and lists of text, including false, zero and empty ones", () => {
    for (const value of [{ a: "x" }, { a: "" }, { a: 0 }, { a: false }, { a: [] }, { a: ["x"] }, { nested: { x: 1 }, a: 1 }]) {
      expect(hasEditableField(value)).toBe(true);
    }
  });

  it("finds none when everything is nested, mixed, null or absent", () => {
    for (const value of [{}, { nested: { x: 1 } }, { nothing: null }, { mixed: ["a", 1] }, { nested: { x: 1 }, nothing: null }]) {
      expect(hasEditableField(value)).toBe(false);
      expect(canEditValue(value)).toBe(false);
    }
  });

  it("refuses an Edit that could never be saved because a part it cannot change holds an inexact number, but not one the user can retype", () => {
    expect(canEditValue({ name: "x", nested: { big: 2 ** 60 } })).toBe(false);
    expect(canEditValue({ name: "x", nested: { ok: 1 } })).toBe(true);
    expect(canEditValue({ big: 2 ** 60 })).toBe(true);
  });
});
