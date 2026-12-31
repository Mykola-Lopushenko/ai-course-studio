import {
  intakeAudienceStepSchema,
  intakeBasicsStepSchema,
  intakeResearchStepSchema,
  intakeStyleStepSchema,
  updateCourseIntakeSchema,
} from "@ai-course-builder/shared";
import type {
  AudienceExpertiseLevel,
  CourseDetail,
  CourseIntakeDraft,
  DestinationPlatform,
  UpdateCourseIntakeInput,
} from "@ai-course-builder/shared";
import type { ZodTypeAny } from "zod";

/**
 * Pure, UI-free model of the Course Intake wizard: the option lists, the step definitions, the mapping between the form
 * state and the EXISTING request payload (`PATCH /intake` and `POST /intake/complete` share one body shape), and the
 * validation helpers. Nothing here talks to the network and no shared schema or contract is redefined: validation reuses
 * the shared step schemas that the backend also applies.
 */

export const STEPS = [
  { key: "basics", label: "Basics", short: "Basics", description: "What is the course about, and where will it live?" },
  { key: "audience", label: "Audience & Goals", short: "Audience", description: "Who is it for, and what should they be able to do?" },
  { key: "style", label: "Style & Constraints", short: "Style", description: "How should it sound, and what is off-limits?" },
  { key: "research", label: "Research & Sources", short: "Research", description: "Optional research settings and reference notes." },
  { key: "review", label: "Review", short: "Review", description: "Check your answers before you finish." },
] as const;

export const REVIEW_STEP_INDEX = STEPS.length - 1;

export const DESTINATION_PLATFORM_OPTIONS: { value: DestinationPlatform; label: string }[] = [
  { value: "udemy", label: "Udemy" },
  { value: "skillshare", label: "Skillshare" },
  { value: "teachable", label: "Teachable" },
  { value: "thinkific", label: "Thinkific" },
  { value: "kajabi", label: "Kajabi" },
  { value: "corporate_lms", label: "Corporate LMS" },
  { value: "youtube_courses", label: "YouTube Courses" },
  { value: "other", label: "Other" },
];
export const DESTINATION_PLATFORM_LABELS = Object.fromEntries(
  DESTINATION_PLATFORM_OPTIONS.map((option) => [option.value, option.label]),
) as Record<DestinationPlatform, string>;

export const AUDIENCE_EXPERTISE_OPTIONS: { value: AudienceExpertiseLevel; label: string }[] = [
  { value: "beginner", label: "Beginner" },
  { value: "intermediate", label: "Intermediate" },
  { value: "advanced", label: "Advanced" },
  { value: "mixed", label: "Mixed" },
];
export const AUDIENCE_EXPERTISE_LABELS = Object.fromEntries(
  AUDIENCE_EXPERTISE_OPTIONS.map((option) => [option.value, option.label]),
) as Record<AudienceExpertiseLevel, string>;

/** A UX layer over the single persisted `teachingStyle` string - no new field. "Custom" reveals a free-text input. */
export const TEACHING_STYLE_PRESETS = ["Professional", "Conversational", "Practical", "Academic", "Friendly", "Story-driven"] as const;
export const CUSTOM_TEACHING_STYLE = "Custom";

export const STEP_SCHEMAS: readonly ZodTypeAny[] = [
  intakeBasicsStepSchema,
  intakeAudienceStepSchema,
  intakeStyleStepSchema,
  intakeResearchStepSchema,
];

/** The columns edited by the wizard (the rest lives in `intakeDraft`). */
export interface ColumnFields {
  title: string;
  language: string;
  estimatedLengthHours: number | undefined;
  destinationPlatform: DestinationPlatform | undefined;
  format: string;
  description: string;
  targetAudience: string;
}

export function columnsFromCourse(course: CourseDetail): ColumnFields {
  return {
    title: course.title,
    language: course.language,
    estimatedLengthHours: course.estimatedLengthHours ?? undefined,
    destinationPlatform: (course.destinationPlatform as DestinationPlatform | null) ?? undefined,
    format: course.format ?? "",
    description: course.description ?? "",
    targetAudience: course.targetAudience ?? "",
  };
}

// ---------------------------------------------------------------------------
// Editable lists (learning outcomes, competitors, reference links)
// ---------------------------------------------------------------------------

/** One editable list entry. `id` is stable for the life of the row, so typing, adding and removing never remount or mix up inputs. */
export interface ListRow {
  id: string;
  value: string;
}

let rowCounter = 0;
export const newRowId = () => `row-${(rowCounter += 1)}`;

/** Rows for saved values; `minRows` guarantees an empty row to type into (a required list is never shown with no input). */
export function rowsFromValues(values: readonly string[] | undefined, minRows: number): ListRow[] {
  const rows = (values ?? []).map((value) => ({ id: newRowId(), value }));
  while (rows.length < minRows) rows.push({ id: newRowId(), value: "" });
  return rows;
}

/** The persisted form of a list: trimmed, with blank rows dropped (an empty entry is never meaningful and the schema rejects "" items). */
export function normalizeRows(rows: readonly ListRow[]): string[] {
  return rows.map((row) => row.value.trim()).filter((value) => value !== "");
}

export interface IntakeLists {
  learningOutcomes: ListRow[];
  knownCompetitors: ListRow[];
  sourceLinks: ListRow[];
}

type ListSection = "audienceAndGoals" | "styleAndConstraints" | "researchAndSources";
const LIST_SECTIONS: { key: keyof IntakeLists; section: ListSection }[] = [
  { key: "learningOutcomes", section: "audienceAndGoals" },
  { key: "knownCompetitors", section: "styleAndConstraints" },
  { key: "sourceLinks", section: "researchAndSources" },
];

/**
 * The draft to validate / send: the form's `draft` with the three list fields replaced by their normalized rows.
 * A list key is written when it has entries, or when it was already saved (so emptying a saved list persists as `[]`,
 * which the backend's per-field merge accepts); a list that was never saved and is still empty is left out entirely.
 */
export function composeDraft(draft: CourseIntakeDraft, lists: IntakeLists, saved: CourseIntakeDraft | null): CourseIntakeDraft {
  const result: CourseIntakeDraft = { ...draft };
  for (const { key, section } of LIST_SECTIONS) {
    const values = normalizeRows(lists[key]);
    const hadKey = Boolean((saved?.[section] as Record<string, unknown> | undefined)?.[key] !== undefined);
    const next: Record<string, unknown> = { ...(result[section] as Record<string, unknown> | undefined) };
    if (values.length > 0 || hadKey) next[key] = values;
    else delete next[key];
    if (Object.keys(next).length > 0 || result[section] !== undefined) {
      (result as Record<string, unknown>)[section] = next;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/**
 * Optional text columns are sent as before (omitted when empty, which leaves the stored value alone) - except when the user
 * CLEARED a value that was already saved: then `""` is sent, which the existing schema accepts and the backend writes, so a
 * cleared field really is cleared instead of silently reverting on the next load.
 */
export function clearableText(current: string, saved: string | null): string | undefined {
  // Whitespace only counts as empty: it is never stored as an "answer".
  if (current.trim() !== "") return current;
  return saved ? "" : undefined;
}

/** Whitespace-only text is no answer: required-field validation sees it as empty. */
const answer = (value: string) => (value.trim() === "" ? "" : value);

/** The request body of `PATCH /api/courses/:id/intake` and `POST /api/courses/:id/intake/complete` (one shared shape). */
export function buildIntakePayload(columns: ColumnFields, draft: CourseIntakeDraft, course: CourseDetail): UpdateCourseIntakeInput {
  return {
    // Required in the request schema (min 1): a blank value is sent as "" so it is explained instead of being stored.
    title: answer(columns.title),
    // R5.FIX (English only): the language is never part of a request body. A new course is "en" from creation, the server refuses any other value, and a stored
    // value (including a legacy one) is therefore never rewritten by an autosave or a submit.
    estimatedLengthHours: columns.estimatedLengthHours,
    destinationPlatform: columns.destinationPlatform,
    format: clearableText(columns.format, course.format),
    description: clearableText(columns.description, course.description),
    targetAudience: clearableText(columns.targetAudience, course.targetAudience),
    intakeDraft: draft,
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type FieldErrors = Record<string, string>;

/** Replaces the generic zod wording of a few messages with something a person can act on. */
export function friendlyMessage(key: string, message: string): string {
  if (key === "estimatedLengthHours" && /expected integer|received float/i.test(message)) return "Enter a whole number of hours.";
  if (key === "estimatedLengthHours" && /expected number|required/i.test(message)) return "Enter an estimated length";
  if (/^(destinationPlatform|audienceExpertiseLevel)$/.test(key) && /invalid enum|required/i.test(message)) return "Choose an option.";
  if (key.startsWith("sourceLinks")) return "Enter a full web address, for example https://example.com.";
  if (key === "estimatedLengthHours" && /greater than or equal to 0/i.test(message)) return "Enter an estimated length greater than 0";
  if (key === "title" && /at least 1 character/i.test(message)) return "Enter a course title.";
  if (key === "language") return "English is the only supported course language right now.";
  if (/String must contain at most (\d+)/i.test(message)) return `Use ${/at most (\d+)/i.exec(message)?.[1]} characters or fewer.`;
  if (message === "Required") return "This field is required.";
  return message;
}

/** The parts of a zod issue the wording depends on. */
export interface IssueLike {
  path: (string | number)[];
  message: string;
  code?: string;
  expected?: unknown;
}

/**
 * Wording for one issue. The shared step schema gives the length `.number()` its own `invalid_type_error`, and zod applies
 * that text to the `.int()` check as well (a fractional number fails as an `invalid_type` issue expecting "integer"), so for
 * "2.5" the message alone reads "Enter an estimated length". The issue's code and `expected` tell the two apart.
 */
export function friendlyIssue(key: string, issue: IssueLike): string {
  if (key === "estimatedLengthHours" && issue.code === "invalid_type" && issue.expected === "integer") return "Enter a whole number of hours.";
  return friendlyMessage(key, issue.message);
}

export function errorsFromIssues(issues: readonly IssueLike[], stripPrefix = 0): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of issues) {
    const key = issue.path.slice(stripPrefix).join(".");
    if (key !== "" && !(key in errors)) errors[key] = friendlyIssue(key, issue);
  }
  return errors;
}

export function validateWith(schema: ZodTypeAny, data: unknown): FieldErrors | null {
  const result = schema.safeParse(data);
  return result.success ? null : errorsFromIssues(result.error.issues);
}

/** The unified view each step schema validates (columns + draft, exactly as the backend assembles it). */
export function stepData(index: number, columns: ColumnFields, draft: CourseIntakeDraft) {
  const basics = draft.basics ?? {};
  const audience = draft.audienceAndGoals ?? {};
  const style = draft.styleAndConstraints ?? {};
  const research = draft.researchAndSources ?? {};
  switch (index) {
    case 0:
      return {
        title: answer(columns.title),
        language: answer(columns.language),
        estimatedLengthHours: columns.estimatedLengthHours,
        destinationPlatform: columns.destinationPlatform,
        destinationPlatformOther: basics.destinationPlatformOther,
        format: columns.format || undefined,
        description: answer(columns.description),
      };
    case 1:
      return {
        targetAudience: answer(columns.targetAudience),
        audienceExpertiseLevel: audience.audienceExpertiseLevel,
        learningOutcomes: audience.learningOutcomes ?? [],
        commercialGoal: audience.commercialGoal,
      };
    case 2:
      return {
        teachingStyle: answer(style.teachingStyle ?? ""),
        constraints: style.constraints,
        prohibitedContent: style.prohibitedContent,
        knownCompetitors: style.knownCompetitors,
        userInstructions: style.userInstructions,
      };
    default:
      return {
        includeMarketResearch: research.includeMarketResearch,
        sourceLinks: research.sourceLinks,
        sourceNotes: research.sourceNotes,
      };
  }
}

export function validateStepAt(index: number, columns: ColumnFields, draft: CourseIntakeDraft): FieldErrors | null {
  return validateWith(STEP_SCHEMAS[index]!, stepData(index, columns, draft));
}

export function firstInvalidStep(columns: ColumnFields, draft: CourseIntakeDraft): { step: number; errors: FieldErrors } | null {
  for (let index = 0; index < STEP_SCHEMAS.length; index += 1) {
    const errors = validateStepAt(index, columns, draft);
    if (errors) return { step: index, errors };
  }
  return null;
}

/** Which step edits a given error key (used to take the user to the step that needs fixing). */
export function stepOfField(key: string): number {
  const root = key.split(".")[0] ?? key;
  if (["title", "language", "estimatedLengthHours", "destinationPlatform", "destinationPlatformOther", "format", "description"].includes(root)) return 0;
  if (["targetAudience", "audienceExpertiseLevel", "learningOutcomes", "commercialGoal"].includes(root)) return 1;
  if (["teachingStyle", "constraints", "prohibitedContent", "knownCompetitors", "userInstructions"].includes(root)) return 2;
  return 3;
}

/**
 * Checks the whole save payload against the shared request schema BEFORE sending it, so a value the endpoint would refuse
 * (an empty title, an over-long field, a malformed reference link) is explained next to its field instead of failing as an
 * opaque server error. Returns `null` when the payload is acceptable.
 */
export function validateSavePayload(payload: UpdateCourseIntakeInput): FieldErrors | null {
  const result = updateCourseIntakeSchema.safeParse(payload);
  if (result.success) return null;
  const errors: FieldErrors = {};
  for (const issue of result.error.issues) {
    // Errors inside `intakeDraft.<section>.<field>[.n]` are reported as `<field>[.n]`, matching the step schemas' keys.
    const path = issue.path[0] === "intakeDraft" ? issue.path.slice(2) : issue.path;
    const key = path.join(".");
    if (key !== "" && !(key in errors)) errors[key] = friendlyIssue(key, issue);
  }
  return errors;
}

/** Maps an error keyed by the position among NON-EMPTY entries (`sourceLinks.1`) back to the id of the row that holds it. */
export function rowIdForIndex(rows: readonly ListRow[], index: number): string | undefined {
  let seen = -1;
  for (const row of rows) {
    if (row.value.trim() === "") continue;
    seen += 1;
    if (seen === index) return row.id;
  }
  return undefined;
}

export function hasAnyIntakeProgress(course: CourseDetail): boolean {
  return Boolean(
    course.description ||
      course.targetAudience ||
      course.estimatedLengthHours != null ||
      course.destinationPlatform ||
      course.format ||
      course.intakeDraft,
  );
}

export type IntakeMode = "new" | "continue" | "edit";

/** The three situations the same route serves, derived only from the loaded course. */
export function intakeModeOf(course: CourseDetail): IntakeMode {
  if (course.intakeCompletedAt) return "edit";
  return hasAnyIntakeProgress(course) ? "continue" : "new";
}

// ---------------------------------------------------------------------------
// Unsaved-change tracking
// ---------------------------------------------------------------------------

/**
 * A comparable fingerprint of the form. Empty strings are left out, so typing into an optional field and deleting it again
 * (or clearing a value that was never saved) is not an "unsaved change".
 */
export function snapshotOf(columns: ColumnFields, draft: CourseIntakeDraft): string {
  return JSON.stringify({ columns, draft }, (_key, value: unknown) => (value === "" ? undefined : value));
}

/**
 * What the server holds for the columns after a successful save of `columns`. The endpoint cannot clear the target length
 * or the platform (an omitted value keeps the stored one), so an emptied one is still stored: comparing against this keeps
 * "Unsaved changes" truthful instead of claiming the clearing was persisted. Every other column is stored as sent.
 */
export function persistedColumns(columns: ColumnFields, saved: CourseDetail): ColumnFields {
  return {
    ...columns,
    estimatedLengthHours: columns.estimatedLengthHours ?? saved.estimatedLengthHours ?? undefined,
    destinationPlatform: columns.destinationPlatform ?? ((saved.destinationPlatform as DestinationPlatform | null) ?? undefined),
  };
}

/**
 * The API cannot remove a saved target length or platform (an omitted value keeps the stored one), so a save that would
 * otherwise "succeed" while leaving the old value behind is refused and the limitation is explained next to the field.
 * Only a value that IS saved counts: a field that was never set stays optional for a partial draft.
 */
export function unsupportedClears(columns: ColumnFields, saved: CourseDetail): FieldErrors | null {
  const errors: FieldErrors = {};
  if (columns.estimatedLengthHours === undefined && saved.estimatedLengthHours != null) {
    errors.estimatedLengthHours = "A saved target length can't be removed. Enter a new length to save.";
  }
  if (columns.destinationPlatform === undefined && saved.destinationPlatform) {
    errors.destinationPlatform = "A saved platform can't be removed. Choose a platform to save.";
  }
  return Object.keys(errors).length > 0 ? errors : null;
}
