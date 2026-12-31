import { z } from "zod";
import { canonicalBriefStatusSchema } from "./canonicalBrief";
import { richTextDocSchema, richTextDocsEquivalent, richDocHasVisibleText, type RichTextDoc } from "./richText";

// Task 5. Reuses the same StageStatus-derived wire enum as
// canonicalBrief/research/strategy/outline - a ScriptVersion's `status`
// follows the identical NOT_STARTED/IN_REVIEW/APPROVED/STALE/WAIVED
// lifecycle (see schema.prisma's StageStatus enum and ScriptVersion model).
// APPROVED and WAIVED both qualify a script as "usable downstream"; STALE
// does not (see outline.service.ts's isScriptGenerationReady for the
// one-level-up precedent this mirrors).
export const scriptStatusSchema = canonicalBriefStatusSchema;
export type ScriptStatus = z.infer<typeof scriptStatusSchema>;

/**
 * One structured block of the script, per Task 5 section 4 ("relevant
 * sections/structured blocks (useful to downstream slide generation)").
 * Deliberately minimal - an ordered label + the block's own text - rather
 * than a speaker/timing/visual-cue model that nothing downstream needs yet.
 *
 * `id` (Task 6 addition): a stable identifier for this section within its
 * ScriptVersion, used by slide-to-script mapping (see slide.ts's
 * slideScriptMappingSchema) so a slide can reference "the section this
 * slide was built from" by a durable id rather than a fragile character
 * offset or the section's own (editable) heading text. Optional here for
 * backward compatibility with ScriptVersion rows written before Task 6 -
 * scripts.service.ts assigns a deterministic `section-<n>` id to any
 * section that doesn't already have one (generated output, a manual edit,
 * or an older persisted version) before it is used as a mapping target, so
 * every section a slide can map to always has a concrete id in practice.
 */
export const scriptSectionSchema = z.object({
  id: z.string().optional(),
  heading: z.string(),
  content: z.string(),
});
export type ScriptSection = z.infer<typeof scriptSectionSchema>;

/**
 * Minimal, non-fabricated source/reference metadata carried through from
 * the generation context (Task 5 section 13: "preserve useful source
 * metadata... do NOT invent citations"). Kept intentionally narrow - a
 * label plus an optional pointer back to where it came from - so it is
 * compatible with adding richer source-level mapping later without a
 * breaking change, per that section's explicit "keep minimal" guidance.
 */
export const scriptSourceReferenceSchema = z.object({
  label: z.string(),
  detail: z.string().optional(),
});
export type ScriptSourceReference = z.infer<typeof scriptSourceReferenceSchema>;

/**
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE": the AI-facing
 * section shape is intentionally STRICTER than the persisted
 * `scriptSectionSchema` above (which keeps `heading`/`content` as plain,
 * possibly-empty strings for backward compatibility with manual edits and
 * historical ScriptVersions - see that schema's doc comment). A section
 * Claude generates, specifically, must have real content in both fields -
 * an empty heading or empty content here is exactly the signal that Claude
 * tried to represent "no content for this section" rather than genuinely
 * writing it, which is unacceptable for the one and only place narration
 * now comes from.
 */
const scriptAiSectionSchema = z.object({
  heading: z.string().min(1),
  content: z.string().min(1),
});

/**
 * Structured shape an AI provider (mock or real) must return for a lesson
 * script, per Task 5 section 4: "Do not accept arbitrary free-form provider
 * output directly... validate AI output before saving; invalid output must
 * fail safely without replacing a valid previous version." This is parsed
 * with `.safeParse` in scripts.service.ts's stage-success handler (and,
 * identically, by claudeProvider.ts's own schema.safeParse(parsed) right
 * after the real SDK call - the exact same STAGE_OUTPUT_SCHEMAS entry
 * drives both); a parse/validation failure is surfaced as a
 * GenerationValidationError (mapped to FAILED_VALIDATION by the existing
 * worker, same convention as outline.service.ts's manual field checks)
 * rather than persisted.
 *
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE": `sections` is
 * now the ONLY AI-generated narration surface - there is deliberately no
 * standalone `content` field here anymore. An audited real truncation
 * (10-minute lesson, ~1,500-word target, confirmed truncated at the
 * then-current 4,500-token budget) traced to the previous shape asking
 * Claude for BOTH a flat `content` ("the full script text") AND, separately,
 * `sections[].content` - with nothing defining their relationship, a
 * plausible invitation to write the same narration twice. Requiring exactly
 * one narration surface removes that ambiguity structurally rather than
 * relying on prompt wording alone to prevent duplication. `sections` is
 * required and non-empty (never optional) for the same reason - an AI
 * response with no sections now has no narration at all, which must fail
 * validation exactly like empty `content` always did. The flattened,
 * persisted `ScriptVersion.content` (unchanged, see scriptVersionSchema
 * below) is now always DERIVED from these sections server-side -
 * scripts.service.ts's handleScriptSuccess joins `sections[].content` in
 * order, deterministically, after this schema has already validated them -
 * never requested from or trusted to the AI itself.
 *
 * `wordCount`/`estimatedDurationSeconds` are intentionally NOT part of this
 * schema - Task 5 section 12 is explicit that these must be computed
 * deterministically server-side from the (now section-derived) content,
 * never trusted from the AI ("Do NOT ask AI for authoritative duration when
 * it can be calculated deterministically").
 */
export const scriptAiOutputSchema = z.object({
  lessonTitle: z.string().min(1),
  objectives: z.array(z.string().min(1)).min(1),
  sections: z.array(scriptAiSectionSchema).min(1),
  sourceReferences: z.array(scriptSourceReferenceSchema).optional(),
});
export type ScriptAiOutput = z.infer<typeof scriptAiOutputSchema>;

/**
 * Wire representation of a persisted ScriptVersion row, returned from every
 * scripts.* endpoint (list/get/current/generate/edit/approve/restore).
 */
export const scriptVersionSchema = z.object({
  id: z.string(),
  lessonId: z.string(),
  courseId: z.string(),
  outlineVersionId: z.string(),
  generationJobId: z.string().nullable(),
  version: z.number().int().positive(),
  lessonTitle: z.string(),
  objectives: z.array(z.string()),
  content: z.string(),
  sections: z.array(scriptSectionSchema),
  sourceReferences: z.array(scriptSourceReferenceSchema),
  // TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT": the
  // optional, closed structured formatting representation (see richText.ts)
  // stored inside the same `contentJson` blob - additive, so every
  // ScriptVersion written before this task simply has `richText: null`
  // (see toWireScriptVersion's `?? null` default), no migration required.
  // Never the source of truth for narration/word count/duration/Slides -
  // those all continue to read `content`/`sections` exactly as before; see
  // this field's own doc comment in richText.ts (`resolveEffectiveRichTextDoc`)
  // for how it, `sections`, and `content` relate.
  richText: richTextDocSchema.nullable(),
  instructions: z.string().nullable(),
  status: scriptStatusSchema,
  wordCount: z.number().int().nonnegative().nullable(),
  durationSeconds: z.number().int().nonnegative().nullable(),
  approvedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ScriptVersion = z.infer<typeof scriptVersionSchema>;

/**
 * Starting a script generation (Task 5 section 6) is always scoped to one
 * lesson, with optional free-text instructions reused for both the initial
 * generation and any later regeneration (section 7's "Add more beginner
 * examples" style prompts) - the backend resolves the approved outline,
 * brief, and all other context server-side (section 6: "do not trust client
 * for outline/brief content"), so this is the entire client-supplied input.
 */
export const generateScriptInputSchema = z.object({
  lessonId: z.string().min(1),
  instructions: z.string().optional(),
});
export type GenerateScriptInput = z.infer<typeof generateScriptInputSchema>;

/**
 * Manual edit of a lesson's current script (Task 5 section 8). Always
 * forks a new ScriptVersion rather than mutating one in place (see
 * scripts.service.ts), so this is the full replacement content for that
 * new version - not a partial patch. `lessonTitle`/`objectives`/`sections`
 * are optional so a plain content-only edit doesn't require re-sending
 * everything.
 *
 * "The script must not be blanked out" (section 8's "at minimum, empty
 * script is invalid") is enforced by the `.superRefine` below rather than a
 * plain `.min(1)` on `content`, because of a TASK "IMPLEMENT LIGHTWEIGHT
 * RICH-TEXT EDITING FOR LESSON SCRIPT" interaction: `richDocToPlainText`
 * deliberately EXCLUDES heading-block text from derived narration (see
 * richText.ts), so a document that is entirely heading block(s) - e.g. the
 * user converts their one body line to a Heading - legitimately derives an
 * EMPTY `content` even though the user has plainly typed visible text. That
 * must still be a valid, saveable edit (it's a real, required round-trip
 * case), so emptiness is judged on the submitted `richText` (any visible
 * text anywhere, headings included) when one is present, and on `content`
 * itself only for older callers that never send `richText` at all.
 */
export const editScriptInputSchema = z
  .object({
    content: z.string(),
    lessonTitle: z.string().min(1).optional(),
    objectives: z.array(z.string().min(1)).optional(),
    sections: z.array(scriptSectionSchema).optional(),
    // TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT":
    // optional structured formatting for this edit. When present, the
    // backend derives the persisted `content` from THIS document
    // (richDocToPlainText) rather than trusting `content` above - the two
    // can never diverge in practice (the editor computes `content` from
    // this exact document before submitting), but deriving server-side
    // rather than trusting a separately-submitted pair is the explicit
    // requirement.
    richText: richTextDocSchema.nullable().optional(),
    // TASK "AI-ASSISTED SCRIPT EDITING": optional - supplied only by the
    // "Apply AI proposal" flow (never by the plain manual-edit form, which
    // omits it entirely, exactly as before this task). When present, the
    // backend verifies it still matches the lesson's actual
    // `currentScriptVersionId` before persisting (scripts.service.ts's
    // editScriptVersion) and rejects with 409 if the script has changed
    // since the proposal was generated, rather than silently overwriting a
    // newer version. Every existing caller that never sends this field is
    // completely unaffected - the check only runs when it's present.
    baseVersionId: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    const hasVisibleText = value.richText
      ? richDocHasVisibleText(value.richText)
      : value.content.trim().length > 0;
    if (!hasVisibleText) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Script content cannot be empty",
        path: ["content"],
      });
    }
  });
export type EditScriptInput = z.infer<typeof editScriptInputSchema>;

/**
 * TASK "COMPLETE SCRIPT VERSION HISTORY UX": the exact set of fields that
 * make two ScriptVersions *meaningfully* the same script, for no-op Restore
 * protection (section 4 of that task's spec). Deliberately just the
 * restorable narration/content fields a Restore actually copies - never
 * `id`/`version`/`createdAt`/`updatedAt`/`status`/`approvedAt`/
 * `generationJobId`/`instructions`/`wordCount`/`durationSeconds` (the last
 * two are always derived from `content` - see scripts.service.ts's
 * wordCountOf/durationSecondsOf - so comparing `content` already implies
 * they'd match; comparing them directly would be redundant, not additional
 * safety).
 */
export interface ScriptRestorableContent {
  lessonTitle: string;
  objectives: string[];
  content: string;
  sections: ScriptSection[];
  sourceReferences: ScriptSourceReference[];
  /**
   * TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT": the
   * resolved EFFECTIVE rich-text document (see richText.ts's
   * `resolveEffectiveRichTextDoc` - richText field if stored, else derived
   * from `sections`, else derived from `content`), not necessarily a raw
   * stored field. Callers always pass this already-resolved - never the raw
   * `richText` column value - so "an AI-generated version with real
   * sections but no stored richText" and "the same structure, freshly
   * derived from those sections for editing" compare as equal, which is
   * exactly what makes a true no-op edit (nothing changed) continue to be a
   * no-op even though this version never had a `richText` value stored.
   */
  richText: RichTextDoc;
}

/**
 * Strips each section down to `heading`/`content` only - `id` is a
 * persistence-only concern (see scriptSectionSchema's doc comment on
 * `id`/assignSectionIds) that must NOT make two narratively identical
 * scripts compare as different (task section 4's explicit requirement).
 * Order is preserved (not sorted) - section order is meaningful (task
 * section 4: "sections order matters").
 */
function normalizeSectionsForComparison(sections: ScriptSection[]): { heading: string; content: string }[] {
  return sections.map((section) => ({ heading: section.heading, content: section.content }));
}

/**
 * `detail` defaults to `null` (rather than being left `undefined`) purely so
 * JSON.stringify-based comparison below treats "no detail given" the same
 * way for both sides being compared, regardless of whether a particular
 * object literal happened to omit the key or set it to `undefined`
 * explicitly - both serialize identically once normalized here.
 */
function normalizeSourceReferencesForComparison(
  refs: ScriptSourceReference[],
): { label: string; detail: string | null }[] {
  return refs.map((ref) => ({ label: ref.label, detail: ref.detail ?? null }));
}

/**
 * TASK "DISABLE SCRIPT SAVE UNTIL THERE ARE MEANINGFUL EDITS": the single
 * rule for whether a manual edit's `sections` carry forward unchanged or
 * clear to `[]` (see scripts.service.ts's editScriptVersion doc comment for
 * the full rationale) - extracted here, once, so the frontend's Save-button
 * dirty check and the backend's actual persistence logic can never drift
 * apart into two different definitions of "did this edit change the
 * narration." Sections are carried forward ONLY when the submitted
 * narration text is byte-identical to the previous version's own `content`
 * - the moment the narration itself changes, the old sections no longer
 * reliably describe it, so they clear to `[]` rather than being
 * heuristically re-split or regenerated.
 */
export function deriveManualEditSections(
  previousContent: string,
  previousSections: ScriptSection[],
  submittedContent: string,
): ScriptSection[] {
  return submittedContent === previousContent ? previousSections : [];
}

/**
 * TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 4: deterministic,
 * structural equality between two ScriptVersions' *meaningful* restorable
 * content - lessonTitle, objectives (order-sensitive), content, sections
 * (order-sensitive, heading+content only - ids ignored), and
 * sourceReferences (order-sensitive - Restore currently copies
 * `contentJson` verbatim, which includes sourceReferences, so they are part
 * of what "the same script" means here; see restoreScriptVersion's own doc
 * comment for the full rationale). Deliberately NOT fuzzy/semantic (the task
 * explicitly forbids that) - plain exact-value comparison via JSON
 * serialization of the normalized shapes, after stripping exactly the
 * fields above that are persistence-only noise rather than actual content.
 *
 * This single implementation is shared, verbatim, by BOTH
 * scripts.service.ts's backend no-op-Restore check (mandatory) and
 * LessonScriptPanel.tsx's optional frontend "Same as current" hint -
 * exactly so there is never a second, parallel equality implementation to
 * keep in sync (the task's explicit "do not create a second complicated
 * equality implementation in the frontend" instruction).
 */
export function isScriptContentMeaningfullyEquivalent(
  a: ScriptRestorableContent,
  b: ScriptRestorableContent,
): boolean {
  if (a.lessonTitle !== b.lessonTitle) return false;
  if (a.content !== b.content) return false;
  if (JSON.stringify(a.objectives) !== JSON.stringify(b.objectives)) return false;
  if (
    JSON.stringify(normalizeSectionsForComparison(a.sections)) !==
    JSON.stringify(normalizeSectionsForComparison(b.sections))
  ) {
    return false;
  }
  if (
    JSON.stringify(normalizeSourceReferencesForComparison(a.sourceReferences)) !==
    JSON.stringify(normalizeSourceReferencesForComparison(b.sourceReferences))
  ) {
    return false;
  }
  // TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT":
  // formatting-only changes (e.g. plain "Important" -> bold "Important")
  // must still count as a meaningful edit even though `content` above
  // compares equal in that exact case - this is the one additional
  // dimension of "meaningfully the same script" rich text introduces.
  // `richText` on both sides is always an already-RESOLVED effective
  // document (see ScriptRestorableContent's own doc comment), so two
  // untouched versions compare equal here even when neither has a raw
  // stored `richText` value at all.
  if (!richTextDocsEquivalent(a.richText, b.richText)) return false;
  return true;
}
