import { z } from "zod";
import { courseLanguageRequestSchema, isEnglishCourseLanguage, UNSUPPORTED_COURSE_LANGUAGE_MESSAGE } from "./courseLanguage";

/**
 * Course status. Wire format is lowercase snake-case regardless of how the
 * database stores it (Prisma's CourseStatus enum uses SCREAMING_CASE) - the
 * backend maps between the two at the API boundary so the shared package,
 * and everything that depends on it, stays framework-agnostic.
 */
export const courseStatusSchema = z.enum([
  "draft",
  "in_progress",
  "completed",
  "archived",
]);
export type CourseStatus = z.infer<typeof courseStatusSchema>;

/**
 * Fixed destination list, plus "other" for anything not on that list.
 * Validated here rather than left freeform so both the wizard's select and
 * the backend agree on the same closed set - "other" is the one value that
 * requires an accompanying free-text note (see intakeBasicsStepSchema).
 */
export const destinationPlatformSchema = z.enum([
  "udemy",
  "skillshare",
  "teachable",
  "thinkific",
  "kajabi",
  "corporate_lms",
  "youtube_courses",
  "other",
]);
export type DestinationPlatform = z.infer<typeof destinationPlatformSchema>;

export const audienceExpertiseLevelSchema = z.enum([
  "beginner",
  "intermediate",
  "advanced",
  "mixed",
]);
export type AudienceExpertiseLevel = z.infer<typeof audienceExpertiseLevelSchema>;

/**
 * Minimal shape for list/grid views (Dashboard "recent courses", Course
 * Library grid). Deliberately smaller than courseDetailSchema - avoid
 * shipping the full intake draft to a card that just renders a summary.
 */
export const courseSummarySchema = z.object({
  id: z.string(),
  title: z.string().min(1),
  status: courseStatusSchema,
  description: z.string().nullable(),
  format: z.string().nullable(),
  estimatedLengthHours: z.number().int().nonnegative().nullable(),
  currentStage: z.string().nullable(),
  intakeCompletedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type CourseSummary = z.infer<typeof courseSummarySchema>;

/**
 * Intake content that has NO dedicated Course column. title, description,
 * language, format, destinationPlatform, and estimatedLengthHours all live
 * as real Course columns (see courseDetailSchema) - they used to also have
 * duplicate copies nested in here, which let the wizard's draft and the
 * Course Library's cards silently disagree about the same value. This
 * schema now only holds the specified intake concepts that have no
 * column: outcomes, expertise level, commercial goal, tone, constraints,
 * prohibited content, competitors, user instructions, the market-research
 * toggle, and source links/notes - plus destinationPlatformOther, the one
 * conditional field (only meaningful when destinationPlatform === "other")
 * that isn't worth a dedicated column for.
 *
 * Every field stays optional here: this shape backs `intakeDraft`, which
 * must support "save and continue later" with any subset filled in.
 * Required-ness is enforced separately, only at submit time, by
 * courseIntakeCompleteSchema below.
 *
 * Source upload/link ingestion (file parsing, security/type limits) is out
 * of scope - sourceLinks/sourceNotes capture the user's raw input for now.
 */
export const courseIntakeDraftSchema = z.object({
  basics: z
    .object({
      destinationPlatformOther: z.string().optional(),
    })
    .partial()
    .optional(),
  audienceAndGoals: z
    .object({
      audienceExpertiseLevel: audienceExpertiseLevelSchema.optional(),
      learningOutcomes: z.array(z.string().min(1)).optional(),
      commercialGoal: z.string().optional(),
    })
    .partial()
    .optional(),
  styleAndConstraints: z
    .object({
      teachingStyle: z.string().optional(),
      constraints: z.string().optional(),
      prohibitedContent: z.string().optional(),
      knownCompetitors: z.array(z.string().min(1)).optional(),
      userInstructions: z.string().optional(),
    })
    .partial()
    .optional(),
  researchAndSources: z
    .object({
      includeMarketResearch: z.boolean().optional(),
      sourceLinks: z.array(z.string().url()).optional(),
      sourceNotes: z.string().optional(),
    })
    .partial()
    .optional(),
});
export type CourseIntakeDraft = z.infer<typeof courseIntakeDraftSchema>;

/**
 * UX-3C.5A.3. Additive intake metadata carried by GET /api/courses/:id for COMPLETED courses (null for incomplete ones).
 * Discriminated by `syncState`; a writable completed intake always has a valid `revision`:
 *   - in_sync / diverged / snapshot_unreadable: `revision` (string) and the latest snapshot's metadata (version, createdAt).
 *   - no_snapshot: `revision` (string, computed with the "-" snapshot identity) and `snapshot: null`.
 *   - live_unreadable: the live projection is malformed, so NO revision can be computed (`revision: null`); the latest
 *     snapshot's metadata is included when one exists. A completed save/reconcile is rejected with INTAKE_LIVE_DATA_MALFORMED.
 */
export const courseIntakeSnapshotMetaSchema = z.object({
  version: z.number().int().positive(),
  createdAt: z.string().datetime(),
});
export type CourseIntakeSnapshotMeta = z.infer<typeof courseIntakeSnapshotMetaSchema>;

export const courseIntakeMetaSchema = z.discriminatedUnion("syncState", [
  z.object({ syncState: z.literal("in_sync"), revision: z.string().min(1), snapshot: courseIntakeSnapshotMetaSchema }),
  z.object({ syncState: z.literal("diverged"), revision: z.string().min(1), snapshot: courseIntakeSnapshotMetaSchema }),
  z.object({ syncState: z.literal("no_snapshot"), revision: z.string().min(1), snapshot: z.null() }),
  z.object({ syncState: z.literal("snapshot_unreadable"), revision: z.string().min(1), snapshot: courseIntakeSnapshotMetaSchema }),
  z.object({ syncState: z.literal("live_unreadable"), revision: z.null(), snapshot: courseIntakeSnapshotMetaSchema.nullable() }),
]);
export type CourseIntakeMeta = z.infer<typeof courseIntakeMetaSchema>;
/** The only metadata shape a successful completed-intake save/reconcile can return. */
export const courseIntakeInSyncMetaSchema = z.object({
  syncState: z.literal("in_sync"),
  revision: z.string().min(1),
  snapshot: courseIntakeSnapshotMetaSchema,
});
export type CourseIntakeInSyncMeta = z.infer<typeof courseIntakeInSyncMetaSchema>;

/** Full detail shape for the Course Detail / Edit / Create-wizard pages. */
export const courseDetailSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string().min(1),
  status: courseStatusSchema,
  language: z.string(),
  format: z.string().nullable(),
  currentStage: z.string().nullable(),
  description: z.string().nullable(),
  targetAudience: z.string().nullable(),
  estimatedLengthHours: z.number().int().nonnegative().nullable(),
  destinationPlatform: z.string().nullable(),
  intakeDraft: courseIntakeDraftSchema.nullable(),
  intakeCompletedAt: z.string().datetime().nullable(),
  archivedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  // UX-3C.5A.3: additive and optional - present (object or null) only on GET /api/courses/:id; every other CourseDetail producer omits it.
  intake: courseIntakeMetaSchema.nullable().optional(),
});
export type CourseDetail = z.infer<typeof courseDetailSchema>;

/**
 * Quick-create: only a title is required, so a user can start a course in
 * one click from the Dashboard and fill in the rest of the intake later.
 */
export const createCourseQuickSchema = z.object({
  title: z.string().min(1, "Title is required").max(200),
  // English only (R5.FIX): optional, but when present it must be the supported value (a new course always starts as "en", the column default).
  language: courseLanguageRequestSchema.optional(),
});
export type CreateCourseQuickInput = z.infer<typeof createCourseQuickSchema>;

/**
 * Autosave payload for the intake wizard: every field optional, since
 * "Save & continue later" must never be blocked by incomplete data.
 * title/description/targetAudience/estimatedLengthHours/destinationPlatform
 * /format/language map directly onto Course columns; intakeDraft is the
 * JSON blob for everything else (see courseIntakeDraftSchema above).
 */
export const updateCourseIntakeSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(5000).optional(),
  targetAudience: z.string().max(2000).optional(),
  estimatedLengthHours: z.number().int().nonnegative().optional(),
  destinationPlatform: destinationPlatformSchema.optional(),
  format: z.string().max(200).optional(),
  language: courseLanguageRequestSchema.optional(), // English only (R5.FIX): any other value is a 400
  intakeDraft: courseIntakeDraftSchema.optional(),
});
export type UpdateCourseIntakeInput = z.infer<typeof updateCourseIntakeSchema>;

/**
 * Submitting intake is "one last autosave, then validate strictly, then
 * snapshot" - so the request body accepts the same optional patch shape as
 * a normal autosave (covers anything typed in the last few seconds that
 * hasn't autosaved yet). The strictness lives entirely in
 * courseIntakeCompleteSchema, applied server-side to the MERGED result
 * (existing Course row + this patch), not to this request body itself.
 */
export const completeCourseIntakeSchema = updateCourseIntakeSchema;
export type CompleteCourseIntakeInput = z.infer<typeof completeCourseIntakeSchema>;

// ---------------------------------------------------------------------------
// Step-level validation (shared by the wizard's per-step "Next" checks and
// the backend's final submit gate) - see the Task 2 refinement's field
// mapping for which fields are required/optional/conditional and why.
// Each schema validates one wizard step's worth of data as a UNIFIED
// object, even though at rest some of those fields are Course columns and
// others live in the intakeDraft JSON blob - callers (the wizard component,
// and courses.service.ts) are responsible for assembling that merged view
// before validating; keeping the schemas shaped like the steps, not like
// storage, is what lets the same definition serve both the frontend and
// backend without either side reimplementing the split.
// ---------------------------------------------------------------------------

export const intakeBasicsStepSchema = z
  .object({
    title: z.string().min(1, "Title is required").max(200),
    // English only (R5.FIX). The MERGED view may carry a legacy stored value ("English"); another language is refused.
    language: z.string().min(1, "Language is required").max(50).refine(isEnglishCourseLanguage, UNSUPPORTED_COURSE_LANGUAGE_MESSAGE),
    estimatedLengthHours: z
      .number({ invalid_type_error: "Enter an estimated length" })
      .int()
      .positive("Enter an estimated length greater than 0"),
    destinationPlatform: destinationPlatformSchema,
    destinationPlatformOther: z.string().max(200).optional(),
    format: z.string().max(200).optional(),
    description: z.string().min(1, "Description is required").max(5000),
  })
  .superRefine((data, ctx) => {
    if (data.destinationPlatform === "other" && !data.destinationPlatformOther?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["destinationPlatformOther"],
        message: "Tell us which platform",
      });
    }
  });
export type IntakeBasicsStep = z.infer<typeof intakeBasicsStepSchema>;

export const intakeAudienceStepSchema = z.object({
  targetAudience: z.string().min(1, "Target audience is required").max(2000),
  audienceExpertiseLevel: audienceExpertiseLevelSchema,
  learningOutcomes: z.array(z.string().min(1)).min(1, "Add at least one learning outcome"),
  commercialGoal: z.string().max(1000).optional(),
});
export type IntakeAudienceStep = z.infer<typeof intakeAudienceStepSchema>;

export const intakeStyleStepSchema = z.object({
  teachingStyle: z.string().min(1, "Choose or describe a teaching style").max(200),
  constraints: z.string().max(2000).optional(),
  prohibitedContent: z.string().max(2000).optional(),
  knownCompetitors: z.array(z.string().min(1)).optional(),
  userInstructions: z.string().max(2000).optional(),
});
export type IntakeStyleStep = z.infer<typeof intakeStyleStepSchema>;

export const intakeResearchStepSchema = z.object({
  includeMarketResearch: z.boolean().optional(),
  sourceLinks: z.array(z.string().url("Enter a valid URL")).optional(),
  sourceNotes: z.string().max(2000).optional(),
});
export type IntakeResearchStep = z.infer<typeof intakeResearchStepSchema>;

/**
 * The full, strict gate run server-side before a CourseBriefVersion is
 * created and status flips to IN_PROGRESS - authoritative regardless of
 * what the frontend already checked. Frontend step validation uses the
 * individual step schemas above for immediate per-step feedback; this
 * composes all four so "Submit" (and the backend) validate everything at
 * once.
 */
export const courseIntakeCompleteSchema = z.object({
  basics: intakeBasicsStepSchema,
  audienceAndGoals: intakeAudienceStepSchema,
  styleAndConstraints: intakeStyleStepSchema,
  researchAndSources: intakeResearchStepSchema,
});
export type CourseIntakeComplete = z.infer<typeof courseIntakeCompleteSchema>;

export const listCoursesQuerySchema = z.object({
  status: courseStatusSchema.optional(),
  search: z.string().optional(),
  sort: z.enum(["createdAt", "title", "updatedAt"]).optional(),
  order: z.enum(["asc", "desc"]).optional(),
});
export type ListCoursesQuery = z.infer<typeof listCoursesQuerySchema>;
