import { z } from "zod";
import { canonicalBriefStatusSchema } from "./canonicalBrief";
import { slidePlanSchema } from "./slidePlan";

// Task 6. Reuses the same StageStatus-derived wire enum as every other
// stage's version row - a SlideDeckVersion's `status` follows the identical
// NOT_STARTED/IN_REVIEW/APPROVED/STALE/WAIVED lifecycle (see
// schema.prisma's StageStatus enum and SlideDeckVersion model). APPROVED
// and WAIVED both qualify a deck as "usable downstream" (narration/video in
// a later task); STALE does not.
export const slideDeckStatusSchema = canonicalBriefStatusSchema;
export type SlideDeckStatus = z.infer<typeof slideDeckStatusSchema>;

/**
 * Ties one slide to the exact portion of the approved ScriptVersion it was
 * built from (Task 6 section "SLIDE-TO-SCRIPT MAPPING" - a core
 * requirement, not optional metadata). References a script section by its
 * stable `id` (see script.ts's scriptSectionSchema `id` field, added by
 * Task 6 for exactly this purpose) rather than a character offset, which
 * would silently drift the moment the script is edited. `scriptVersionId`
 * is carried on the mapping itself (not just implied by the deck's own
 * `scriptVersionId`) so a mapping is self-describing and a validator can
 * catch a mapping that was built against the wrong script version without
 * needing the enclosing deck for context. `excerpt` preserves a short,
 * non-authoritative copy of the referenced section's text at generation
 * time - not for display as truth (the section's own content is that), but
 * so a human or a validator can sanity-check "does this excerpt still look
 * like it belongs to the section this mapping claims" even if the
 * underlying script section is later edited out from under it (at which
 * point the mapping becomes invalid and the deck should be treated as
 * stale - see slides.service.ts's staleness handling).
 */
export const slideScriptMappingSchema = z.object({
  scriptVersionId: z.string().min(1),
  scriptSectionId: z.string().min(1),
  excerpt: z.string().optional(),
});
export type SlideScriptMapping = z.infer<typeof slideScriptMappingSchema>;

/**
 * One slide's structured content - a pragmatic MVP shape (per the Task 6
 * spec: "do not over-engineer a free-form design system"). `bullets` is a
 * concise, ordered list of content elements rather than a single opaque
 * body string, since that is what a later PPTX/narration/video consumer
 * will actually need to iterate over. `notes` is optional speaker/
 * presentation notes - not every generation produces them. `mapping` is
 * required on every slide (Task 6: "every generated slide must have a
 * valid mapping... no orphan slides").
 */
// Task 7. The small, reusable set of slide layouts the PPTX renderer knows
// how to draw (providers/presentation/*) - deliberately a closed enum
// rather than a free-form "design system" (per Task 7's own "do not
// overengineer the schema" instruction). Optional and defaulted at render
// time (see slides.service.ts's layout inference) rather than required, so
// Task 6's already-persisted slide rows (which predate this field) remain
// valid without a data migration.
export const slideLayoutSchema = z.enum([
  "title",
  "title_body",
  "title_bullets",
  "section_divider",
  "callout",
  "two_column",
  "summary",
]);
export type SlideLayout = z.infer<typeof slideLayoutSchema>;

/**
 * A non-authoritative visual direction a slide can carry (Task 7 section
 * "VISUAL PLACEHOLDERS") - e.g. "Suggested visual: Timeline showing the
 * leave process". Deliberately just a kind + free-text description, not an
 * actual image/diagram/chart: no image-generation pipeline exists in this
 * repository yet, so the renderer draws this as an editable placeholder
 * box rather than fetching or generating real media. Preserved on the
 * slide so a future task can replace it with generated/sourced media
 * without touching this schema.
 */
export const slideVisualSchema = z.object({
  kind: z.enum(["image", "diagram", "chart", "icon"]),
  description: z.string().min(1),
});
export type SlideVisual = z.infer<typeof slideVisualSchema>;

/**
 * The original v1 slide contract. This is what every LIVE path uses (Claude/mock
 * generation output, manual edit input, the wire deck shape). It deliberately has
 * no `plan` key: because the object is non-strict, an unexpected `plan` from a
 * provider or a client is stripped, never validated or persisted, and a malformed
 * one can never fail a generation. Do not add Slide Plan v2 fields here.
 */
export const slideCoreSchema = z.object({
  id: z.string().min(1),
  order: z.number().int().positive(),
  title: z.string().min(1),
  // Optional, Task 7 addition - a short subtitle/kicker line (title slide,
  // section dividers). Absent for ordinary content slides.
  subtitle: z.string().optional(),
  layout: slideLayoutSchema.optional(),
  // Relaxed from Task 6's "min(1) required" to optional: a title,
  // section-divider, or callout slide legitimately has no bullet content
  // (its message lives in title/subtitle/notes instead). Every slide
  // produced by the mock provider and every existing Task 6 test still
  // supplies bullets, so this is a backward-compatible loosening, not a
  // behavior change for existing data.
  bullets: z.array(z.string().min(1)).optional(),
  notes: z.string().optional(),
  visual: slideVisualSchema.optional(),
  mapping: slideScriptMappingSchema,
});
export type SlideCore = z.infer<typeof slideCoreSchema>;

/**
 * Pre-15C Milestone P1. v1 slide plus an OPTIONAL structured, source-grounded
 * `plan` (see slidePlan.ts). Used only by the P1 validator and future (P2+)
 * workflows. It is NOT connected to any live ingestion path: generation output,
 * edit input and the wire deck shape all use `slideCoreSchema`. The plan itself is
 * strict and untrusted.
 */
export const slideSchema = slideCoreSchema.extend({
  plan: slidePlanSchema.optional(),
});
export type Slide = z.infer<typeof slideSchema>;

/**
 * Structured shape an AI provider (mock or real) must return for a lesson
 * slide deck, per the same "do not accept arbitrary free-form provider
 * output directly" convention as scriptAiOutputSchema (script.ts). Parsed
 * with `.safeParse` in slides.service.ts's stage-success handler; a parse
 * failure (or a domain-invariant violation checked afterward - duplicate
 * slide ids, non-sequential order, a mapping pointing at a section that
 * doesn't exist in the approved script) is surfaced as a
 * GenerationValidationError, exactly like outline/script output
 * validation. The lesson/course/upstream-ScriptVersion identity is never
 * taken from the AI's own output - it is resolved server-side from the
 * job's input snapshot, so this schema only describes the slides
 * themselves.
 */
export const slideDeckAiOutputSchema = z.object({
  slides: z.array(slideCoreSchema).min(1),
});
export type SlideDeckAiOutput = z.infer<typeof slideDeckAiOutputSchema>;

/**
 * Wire representation of a persisted SlideDeckVersion row, returned from
 * every slides.* endpoint (list/get/current/generate/edit/approve/
 * restore).
 */
// Task 7. Metadata about this version's rendered .pptx, if any has been
// rendered yet - null until the first successful render. Deliberately
// carries no storageKey (an internal StorageAdapter implementation detail
// - see lib/storage/StorageAdapter.ts) and no raw bytes; the file itself is
// retrieved through the dedicated download endpoint, never inlined here.
export const slideDeckPptxFileSchema = z.object({
  artifactId: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative().nullable(),
  renderedAt: z.string().datetime(),
});
export type SlideDeckPptxFile = z.infer<typeof slideDeckPptxFileSchema>;

export const slideDeckVersionSchema = z.object({
  id: z.string(),
  lessonId: z.string(),
  courseId: z.string(),
  scriptVersionId: z.string(),
  generationJobId: z.string().nullable(),
  version: z.number().int().positive(),
  slides: z.array(slideCoreSchema),
  instructions: z.string().nullable(),
  status: slideDeckStatusSchema,
  pptxFile: slideDeckPptxFileSchema.nullable(),
  approvedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type SlideDeckVersion = z.infer<typeof slideDeckVersionSchema>;

/**
 * Starting a slide generation is always scoped to one lesson, with
 * optional free-text instructions reused for both the initial generation
 * and any later regeneration - same shape as script.ts's
 * generateScriptInputSchema one stage further down the pipeline. The
 * backend resolves the lesson's approved ScriptVersion, canonical brief,
 * and all other context server-side; the client never supplies or
 * overrides which script version is used (Task 6's generation gate: "Do
 * not use merely the latest script").
 */
export const generateSlideDeckInputSchema = z.object({
  lessonId: z.string().min(1),
  instructions: z.string().optional(),
});
export type GenerateSlideDeckInput = z.infer<typeof generateSlideDeckInputSchema>;

/**
 * Manual edit of a lesson's current slide deck (Task 6 "MANUAL EDITING").
 * Always forks a new SlideDeckVersion rather than mutating one in place -
 * same convention as script.ts's editScriptInputSchema. The full replacement
 * slide array is required (not a partial patch) so that if the user
 * reorders, adds, or deletes slides, the whole resulting structure -
 * including every slide's mapping - is validated together rather than
 * trying to reconcile a partial diff against the previous version.
 */
export const editSlideDeckInputSchema = z.object({
  slides: z.array(slideCoreSchema).min(1),
});
export type EditSlideDeckInput = z.infer<typeof editSlideDeckInputSchema>;
