/**
 * Pure helpers for the recommendation value editor (UX-3C.4-D).
 *
 * CONTRACT (verified against packages/shared canonicalBrief.ts, canonicalBrief.service.ts and the brief-analysis
 * prompt): `suggestedValueJson` / `editedValueJson` are free-form records (`z.record(z.unknown())`). No property name has defined
 * semantics - the prompt only says "a concrete proposed value ... e.g. a suggested lesson length". An edited value REPLACES the
 * suggestion as a whole (confirm stores it under `adoptedRecommendations[key]`; nothing is merged into basics/audience fields).
 * So the editor is driven only by the JSON type of each property that is actually present - it never maps a recommendation's
 * wording to a field, never adds a property, and keeps every property it does not understand.
 */

export type EditableKind = "string" | "number" | "boolean" | "stringList" | "null" | "complex";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** How a property is edited, decided from its actual value only. */
export function editableKind(value: unknown): EditableKind {
  if (typeof value === "string") return "string";
  if (typeof value === "number" && Number.isFinite(value)) return "number";
  if (typeof value === "boolean") return "boolean";
  if (value === null) return "null";
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return "stringList";
  return "complex";
}

/** The message shown next to a number field that holds text which is not a number at all. */
export const NOT_A_NUMBER_MESSAGE = "Enter a number, for example 10 or 7.5.";

/**
 * NUMERIC GUARANTEES (what this editor can and cannot promise).
 * Values travel as JSON through JavaScript doubles (JSON.parse -> JSON.stringify). So a number is accepted ONLY when what is sent is
 * exactly what was typed or loaded:
 *  - it is finite (1e999 would parse to Infinity and be serialized as null, so it is rejected);
 *  - a whole number is within +/-9,007,199,254,740,991 (Number.MAX_SAFE_INTEGER), beyond which neighbouring integers are
 *    indistinguishable;
 *  - the typed decimal digits equal the digits JavaScript would write back for that number, so nothing is silently rounded
 *    (too many significant digits, or a value so close to zero that it underflows to 0, is rejected);
 *  - negative zero is accepted, but JSON cannot carry its sign, so it is sent as 0.
 * Not provided: arbitrary-precision integers or decimals (there is no BigInt/decimal support in this contract).
 */
const NUMBER_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** A decimal literal reduced to sign, significant digits and a power of ten, so two spellings of one value compare equal. */
function canonicalDecimal(literal: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!match) return literal;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  let digits = `${whole}${fraction}`.replace(/^0+/, "");
  if (digits === "") return "0";
  let power = Number(exponent) - fraction.length;
  const trailing = /0+$/.exec(digits);
  if (trailing) {
    digits = digits.slice(0, digits.length - trailing[0].length);
    power += trailing[0].length;
  }
  return `${sign === "-" ? "-" : ""}${digits}e${power}`;
}

/** Why a number literal cannot be stored exactly, or null when it can. The literal must already be well-formed. */
function literalProblem(literal: string): string | null {
  const parsed = Number(literal);
  if (!Number.isFinite(parsed)) return "That number is too large to store. Use a smaller number.";
  if (Number.isInteger(parsed) && Math.abs(parsed) > Number.MAX_SAFE_INTEGER) {
    return "Whole numbers can't be larger than 9,007,199,254,740,991 (or smaller than its negative) without losing exactness.";
  }
  if (parsed === 0) return canonicalDecimal(literal) === "0" ? null : "That number is too close to zero to store exactly.";
  if (canonicalDecimal(literal) !== canonicalDecimal(String(parsed))) {
    return "That number has more digits than can be stored exactly. Use at most 15 significant digits.";
  }
  return null;
}

/** What is wrong with the text typed into a number field, or null when it is a number that will be stored exactly. */
export function numberProblem(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === "" || !NUMBER_TEXT.test(trimmed)) return NOT_A_NUMBER_MESSAGE;
  return literalProblem(trimmed);
}

/** A number from what the user typed, or null. Never coerces ("", "abc", "0x10", "Infinity", "1e999") and never rounds. */
export function parseNumberText(text: string): number | null {
  return numberProblem(text) === null ? Number(text.trim()) : null;
}

/** Every numeric literal in already-valid JSON text (strings are skipped), at any depth. */
function numberLiterals(text: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i += 1;
    } else if (ch === "-" || (ch >= "0" && ch <= "9")) {
      let end = i + 1;
      while (end < text.length && /[0-9.eE+-]/.test(text[end])) end += 1;
      found.push(text.slice(i, end));
      i = end;
    } else {
      i += 1;
    }
  }
  return found;
}

/** The first number in valid JSON text that would not survive parse and serialize unchanged, as a user-facing message, else null. */
export function jsonNumberProblem(text: string): string | null {
  for (const literal of numberLiterals(text)) {
    if (!JSON_NUMBER.test(literal)) continue;
    const problem = literalProblem(literal);
    if (problem) return `The number ${literal.length > 24 ? `${literal.slice(0, 24)}…` : literal} can't be saved: ${problem}`;
  }
  return null;
}

/** The first non-finite or non-exact number inside a value, at any depth, as "path: reason", else null. */
export function valueNumberProblem(value: unknown, path = "value"): string | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return `${path} is not a finite number.`;
    if (Number.isInteger(value) && Math.abs(value) > Number.MAX_SAFE_INTEGER) return `${path} is a whole number too large to save exactly.`;
    return null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const problem = valueNumberProblem(value[index], `${path}[${index}]`);
      if (problem) return problem;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const problem = valueNumberProblem(item, `${path}.${key}`);
      if (problem) return problem;
    }
  }
  return null;
}

export type JsonObjectResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

/**
 * Syntax and root-shape validation for JSON text. No screen exposes raw JSON editing any more (UX-3C.4-D-Fix3); this validator, with
 * `jsonNumberProblem` and `formatJson`, is retained as tested internal model code. The only schema constraint is "a JSON object" (z.record).
 */
export function parseJsonObject(text: string): JsonObjectResult {
  if (text.trim() === "") return { ok: false, error: "Enter a JSON object, for example {\"key\": \"value\"}." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "";
    return { ok: false, error: `This isn't valid JSON${detail ? `: ${detail}` : "."}` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "The value must be a JSON object with named properties, not a list, text, number or empty value." };
  }
  const numeric = jsonNumberProblem(text);
  if (numeric) return { ok: false, error: numeric };
  return { ok: true, value: parsed };
}

export function formatJson(value: Record<string, unknown>): string {
  return JSON.stringify(value, null, 2);
}

/** Starting text for every numeric property of `value`, so the field shows exactly what is stored. */
export function numberTextFor(value: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) {
    if (editableKind(v) === "number") out[key] = String(v);
  }
  return out;
}

/** Which numeric properties currently hold text that is not a finite number. */
export function numberErrors(value: Record<string, unknown>, numberText: Record<string, string>): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const [key, text] of Object.entries(numberText)) {
    if (editableKind(value[key]) !== "number") continue;
    const problem = numberProblem(text);
    if (problem) errors[key] = problem;
  }
  return errors;
}

/** Order-sensitive structural equality (the draft keeps the stored key order, so this is exact for an untouched value). */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** True when at least one property can be changed with a structured control (text, number, yes/no or list of text). */
export function hasEditableField(value: Record<string, unknown>): boolean {
  return Object.values(value).some((v) => {
    const kind = editableKind(v);
    return kind === "string" || kind === "number" || kind === "boolean" || kind === "stringList";
  });
}

/**
 * Whether an Edit workflow is worth offering for this value: something in it can be changed with a structured control, and nothing the
 * editor cannot change (nested objects, mixed lists) holds a number that could not be sent back exactly - such a value could never be saved.
 * (A problem in a number the editor CAN change is fixed by typing a new number, so it does not count.)
 */
export function canEditValue(value: Record<string, unknown>): boolean {
  if (!hasEditableField(value)) return false;
  return Object.values(value).every((v) => editableKind(v) !== "complex" || valueNumberProblem(v) === null);
}

/** The value an Edit starts from: the previously saved edit, else the AI suggestion, else nothing. */
export function initialEditValue(
  suggested: Record<string, unknown> | undefined,
  saved: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  return saved ?? suggested ?? {};
}
