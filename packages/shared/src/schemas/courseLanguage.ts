import { z } from "zod";

/**
 * UX-3C.5CD.R5.FIX (approved product decision): at the current development stage English is the ONLY supported course language.
 *
 * Scope of the restriction (enforced on the SERVER as well as in the UI):
 *  - new courses default to "en" (the Course.language column default); a request carrying any other language is rejected;
 *  - a course whose intake is completed cannot change language at all;
 *  - generation for a legacy course stored with another language is refused (see COURSE_LANGUAGE_UNSUPPORTED_CODE).
 * The Course.language column, the multilingual provider infrastructure and historical rows are untouched: nothing here converts stored data, and no migration is involved.
 */
export const SUPPORTED_COURSE_LANGUAGES = ["en"] as const;
export const DEFAULT_COURSE_LANGUAGE = "en";
export const COURSE_LANGUAGE_UNSUPPORTED_CODE = "COURSE_LANGUAGE_UNSUPPORTED";
export const COURSE_LANGUAGE_IMMUTABLE_CODE = "COURSE_LANGUAGE_IMMUTABLE";
export const UNSUPPORTED_COURSE_LANGUAGE_MESSAGE = "English is the only supported course language right now.";

/** Values a request may CARRY: exactly the canonical code. Anything else is refused (400 from the schema). */
export const courseLanguageRequestSchema = z.literal(DEFAULT_COURSE_LANGUAGE, { errorMap: () => ({ message: UNSUPPORTED_COURSE_LANGUAGE_MESSAGE }) });

/**
 * Whether a STORED value denotes English. Historical rows were free text ("en", "En", "English"); they stay as stored and are only recognised, never rewritten.
 * Anything else (including other languages) is unsupported for generation.
 */
export function isEnglishCourseLanguage(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const v = value.trim().toLowerCase();
  return v === "en" || v === "english" || v === "en-us" || v === "en-gb";
}
