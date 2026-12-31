import { z } from "zod";
import { canonicalBriefStatusSchema } from "./canonicalBrief";

// Task 4. Reuses the same StageStatus-derived wire enum as
// canonicalBrief/research/strategy - an OutlineVersion's `status` follows
// the identical NOT_STARTED/IN_REVIEW/APPROVED/STALE/WAIVED lifecycle (see
// schema.prisma's StageStatus enum and OutlineVersion model).
export const outlineStatusSchema = canonicalBriefStatusSchema;
export type OutlineStatus = z.infer<typeof outlineStatusSchema>;

// Task 10 (Outline Workspace), decision 7: the lightweight per-module/
// per-lesson review state (schema.prisma's ReviewStatus enum), distinct
// from (and independent of) outlineStatusSchema above - a whole
// OutlineVersion's lifecycle status vs. one module/lesson's own "has a
// human reviewed this specific content" flag.
export const reviewStatusSchema = z.enum(["pending", "approved"]);
export type ReviewStatus = z.infer<typeof reviewStatusSchema>;

/**
 * Topic, per Task 10's decision 3: MVP shape ONLY - { id, lessonId, title,
 * order }. Deliberately no objective/duration/description/status/
 * independent versioning.
 */
export const outlineTopicSchema = z.object({
  id: z.string(),
  lessonId: z.string(),
  order: z.number().int().positive(),
  title: z.string(),
});
export type OutlineTopic = z.infer<typeof outlineTopicSchema>;

/**
 * Lesson, with this minimum field list:
 * title, objective/description, and an optional estimated duration (in
 * minutes, consistent with Module.duration/OutlineVersion.totalDuration).
 * Task 10 adds `topics` (decision 3) and `reviewStatus` (decision 7).
 */
export const outlineLessonSchema = z.object({
  id: z.string(),
  moduleId: z.string(),
  order: z.number().int().positive(),
  title: z.string(),
  objective: z.string().nullable(),
  duration: z.number().int().nonnegative().nullable(),
  reviewStatus: reviewStatusSchema,
  topics: z.array(outlineTopicSchema),
});
export type OutlineLesson = z.infer<typeof outlineLessonSchema>;

/**
 * Module, with its ordered lessons nested - same "parent carries its
 * children" shape as StrategyVersion.options. Task 10 adds `reviewStatus`
 * (decision 7).
 */
export const outlineModuleSchema = z.object({
  id: z.string(),
  outlineVersionId: z.string(),
  order: z.number().int().positive(),
  title: z.string(),
  objective: z.string().nullable(),
  duration: z.number().int().nonnegative().nullable(),
  reviewStatus: reviewStatusSchema,
  lessons: z.array(outlineLessonSchema),
});
export type OutlineModule = z.infer<typeof outlineModuleSchema>;

export const outlineVersionSchema = z.object({
  id: z.string(),
  courseId: z.string(),
  version: z.number().int().positive(),
  canonicalBriefVersionId: z.string(),
  researchRunId: z.string().nullable(),
  strategyVersionId: z.string().nullable(),
  title: z.string(),
  summary: z.string().nullable(),
  status: outlineStatusSchema,
  totalDuration: z.number().int().nonnegative().nullable(),
  createdAt: z.string().datetime(),
  modules: z.array(outlineModuleSchema),
});
export type OutlineVersion = z.infer<typeof outlineVersionSchema>;

/**
 * Starting an outline generation needs no client-supplied input - unlike
 * strategy's optional researchRunId, Task 4's requirement 1 is explicit
 * that the outline always uses "the latest approved/current versions" of
 * the upstream artifacts, resolved server-side (see
 * outline.service.ts's buildOutlineInputSnapshot), not a version the client
 * picks. Kept as an empty object schema (rather than omitting a schema
 * entirely) so the shape mirrors every other stage's start-input schema and
 * leaves room for an explicit, narrow override later without a breaking
 * change to the generation-quote request contract.
 */
/**
 * Phase 2 structured-output shape an AI provider (mock or a real adapter)
 * must return for the "outline" stage - same "validate AI output before
 * saving" convention as script.ts/slide.ts. Derived from mockProvider.ts's
 * buildOutlineOutput(): a title, summary, and an ordered list of modules,
 * each with its own ordered lessons. Deliberately not the same shape as
 * outlineVersionSchema/outlineModuleSchema/outlineLessonSchema above -
 * those describe the *persisted* rows (ids, foreign keys, `order`
 * assigned server-side); this schema describes only what the provider
 * itself supplies before outline.service.ts's stage handler assigns ids
 * and positional order.
 *
 * Task 10, decision 3: lessons may now also include an optional `topics`
 * array of plain titles - "generated outlines should produce Course ->
 * Modules -> Lessons -> Topics." Optional (not required) so a provider
 * that doesn't produce topics for a given lesson still passes validation;
 * outline.service.ts's handleOutlineSuccess persists whatever topics (if
 * any) came back, in order.
 */
export const outlineAiOutputTopicSchema = z.object({
  title: z.string().min(1),
});
export type OutlineAiOutputTopic = z.infer<typeof outlineAiOutputTopicSchema>;

export const outlineAiOutputLessonSchema = z.object({
  title: z.string().min(1),
  objective: z.string().optional(),
  duration: z.number().nonnegative().optional(),
  topics: z.array(outlineAiOutputTopicSchema).optional(),
});
export type OutlineAiOutputLesson = z.infer<typeof outlineAiOutputLessonSchema>;

export const outlineAiOutputModuleSchema = z.object({
  title: z.string().min(1),
  objective: z.string().optional(),
  duration: z.number().nonnegative().optional(),
  lessons: z.array(outlineAiOutputLessonSchema),
});
export type OutlineAiOutputModule = z.infer<typeof outlineAiOutputModuleSchema>;

export const outlineAiOutputSchema = z.object({
  title: z.string().min(1),
  summary: z.string().optional(),
  modules: z.array(outlineAiOutputModuleSchema),
});
export type OutlineAiOutput = z.infer<typeof outlineAiOutputSchema>;

export const startOutlineInputSchema = z.object({}).strict();
export type StartOutlineInput = z.infer<typeof startOutlineInputSchema>;

/**
 * Task 10, decision 8: targeted regeneration output shapes for a single
 * module or a single lesson - reuses outlineAiOutputModuleSchema/
 * outlineAiOutputLessonSchema verbatim (same per-unit shape the whole-
 * outline AI output already uses for one module/lesson) rather than
 * inventing a parallel structure, per decision 1 ("extend, don't rebuild").
 */
export const outlineModuleAiOutputSchema = outlineAiOutputModuleSchema;
export const outlineLessonAiOutputSchema = outlineAiOutputLessonSchema;

/**
 * Task 10, decision 15: manual field-edit inputs for module/lesson/topic.
 * Partial - only the fields being changed need to be sent. Consumes no AI
 * credits (decision 5); never goes through the generation/quote/job
 * pipeline.
 */
export const editOutlineModuleInputSchema = z.object({
  title: z.string().min(1).optional(),
  objective: z.string().nullable().optional(),
  duration: z.number().int().nonnegative().nullable().optional(),
});
export type EditOutlineModuleInput = z.infer<typeof editOutlineModuleInputSchema>;

export const editOutlineLessonInputSchema = z.object({
  title: z.string().min(1).optional(),
  objective: z.string().nullable().optional(),
  duration: z.number().int().nonnegative().nullable().optional(),
});
export type EditOutlineLessonInput = z.infer<typeof editOutlineLessonInputSchema>;

export const editOutlineTopicInputSchema = z.object({
  title: z.string().min(1),
});
export type EditOutlineTopicInput = z.infer<typeof editOutlineTopicInputSchema>;

export const addOutlineModuleInputSchema = z.object({
  title: z.string().min(1),
  objective: z.string().nullable().optional(),
  duration: z.number().int().nonnegative().nullable().optional(),
});
export type AddOutlineModuleInput = z.infer<typeof addOutlineModuleInputSchema>;

export const addOutlineLessonInputSchema = z.object({
  title: z.string().min(1),
  objective: z.string().nullable().optional(),
  duration: z.number().int().nonnegative().nullable().optional(),
});
export type AddOutlineLessonInput = z.infer<typeof addOutlineLessonInputSchema>;

export const addOutlineTopicInputSchema = z.object({
  title: z.string().min(1),
});
export type AddOutlineTopicInput = z.infer<typeof addOutlineTopicInputSchema>;

export const reorderInputSchema = z.object({
  orderedIds: z.array(z.string().min(1)).min(1),
});
export type ReorderInput = z.infer<typeof reorderInputSchema>;

/**
 * Task 10, decision 7: optional comment carried through to the Approval
 * record written by approveOutlineVersion/waiveOutlineVersion.
 */
export const outlineApprovalInputSchema = z.object({
  comment: z.string().optional(),
});
export type OutlineApprovalInput = z.infer<typeof outlineApprovalInputSchema>;

/**
 * Task 10, decision 10/11: the deterministic dependency-impact preview a
 * mutating/regenerating/restoring action can show before it runs - "the
 * backend should return/expose which lessons/scripts/slides would be
 * affected."
 */
export const outlineImpactSchema = z.object({
  affectedLessonIds: z.array(z.string()),
  affectedScriptVersionIds: z.array(z.string()),
  affectedSlideDeckVersionIds: z.array(z.string()),
});
export type OutlineImpact = z.infer<typeof outlineImpactSchema>;

/**
 * Task 10, decision 12: required quality-check warnings, surfaced as
 * actionable WARNINGS (never hard-blocking - see that decision). `code` is
 * a stable machine-readable key the frontend can key UI/copy off of;
 * `message` is the human-readable text; `lessonId`/`moduleId` scope the
 * warning to a specific entity when applicable (omitted for course-wide
 * warnings like overall duration tolerance).
 */
export const outlineQualityWarningSchema = z.object({
  code: z.enum([
    "missing_objective",
    "duplicate_objective",
    "duration_out_of_tolerance",
    "lesson_with_no_topics",
    "module_with_no_lessons",
  ]),
  message: z.string(),
  moduleId: z.string().optional(),
  lessonId: z.string().optional(),
});
export type OutlineQualityWarning = z.infer<typeof outlineQualityWarningSchema>;
