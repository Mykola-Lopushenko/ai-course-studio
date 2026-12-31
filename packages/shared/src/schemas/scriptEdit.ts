import { z } from "zod";
import { richTextDocSchema } from "./richText";
import { extractRichTextSelection } from "./richText";

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": the new, narrow `script_edit`
 * generation stage - a sibling of the existing whole-script `script` stage
 * (which this task does not modify), reusing the exact same generic
 * quote -> reserve -> GenerationJob -> worker -> reconcile pipeline. See
 * generation.service.ts's `estimateCreditsForStage`/`resolveMaxOutputTokensForStage`
 * and scripts.service.ts's `buildScriptEditInputSnapshot`.
 */

/** The five MVP actions the Script workspace's "AI Edit" control exposes. */
export const scriptEditCommandSchema = z.enum([
  "make_simpler",
  "make_more_detailed",
  "add_example",
  "shorten",
  "custom",
]);
export type ScriptEditCommand = z.infer<typeof scriptEditCommandSchema>;

/**
 * The selection contract - see richText.ts's `RichTextSelectionRange` doc
 * comment for the full rationale (no Lexical node keys, addressed against
 * the submitted `RichTextDoc` itself, a continuous `start`/`end` block+
 * offset range that may span multiple consecutive paragraph/heading
 * blocks). Shape-level validation only (non-negative integers, canonical
 * `start` strictly before `end` in block-major order) - "does every block
 * in range actually exist and is it a supported type" requires the document
 * itself, and is checked by `scriptEditRequestInputSchema`'s own refinement
 * below (via `extractRichTextSelection`), not here.
 */
const richTextSelectionPointSchema = z
  .object({
    blockIndex: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
  })
  .strict();

export const scriptEditSelectionSchema = z
  .object({
    start: richTextSelectionPointSchema,
    end: richTextSelectionPointSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const startsBeforeEnd =
      value.start.blockIndex < value.end.blockIndex ||
      (value.start.blockIndex === value.end.blockIndex && value.start.offset < value.end.offset);
    if (!startsBeforeEnd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Selection must be non-empty, with its start preceding its end",
        path: ["end"],
      });
    }
  });
export type ScriptEditSelection = z.infer<typeof scriptEditSelectionSchema>;

/**
 * The complete client-supplied input for a `script_edit` quote/job -
 * TASK "AI-ASSISTED SCRIPT EDITING" section 2's exact shape: `lessonId`,
 * `baseScriptVersionId` (for Apply-time staleness protection only - see
 * script.ts's `editScriptInputSchema`; generation itself never reads the
 * persisted ScriptVersion's content), the current working `RichTextDoc`
 * (including any unsaved manual edits), the selection, the command, and an
 * optional custom instruction (required when `command === "custom"`).
 *
 * The backend independently resolves authoritative lesson/course/brief/
 * outline/strategy context from `lessonId` alone (see
 * `buildScriptEditInputSnapshot`) - this schema's job is only to validate
 * what the client is allowed to supply: the working document's shape, and
 * that the selection is actually valid against it. The `.superRefine` below
 * reuses the exact same `extractRichTextSelection` the backend's prompt-
 * building step calls afterward - one definition of "is this selection
 * valid", not two.
 */
export const scriptEditRequestInputSchema = z
  .object({
    lessonId: z.string().min(1),
    baseScriptVersionId: z.string().min(1),
    workingDoc: richTextDocSchema,
    selection: scriptEditSelectionSchema,
    command: scriptEditCommandSchema,
    instructions: z.string().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.command === "custom" && !(value.instructions && value.instructions.trim().length > 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A custom instruction is required when command is "custom"',
        path: ["instructions"],
      });
    }
    const extracted = extractRichTextSelection(value.workingDoc, value.selection);
    if (!extracted.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: extracted.reason, path: ["selection"] });
    }
  });
export type ScriptEditRequestInput = z.infer<typeof scriptEditRequestInputSchema>;

/**
 * The structured output Claude must return for a targeted edit - and the
 * ONLY thing it returns. Deliberately minimal: no `lessonTitle`/
 * `objectives`/`sections` (this is not `scriptAiOutputSchema` - see
 * script.ts - and must never be confused with it), no Lexical nodes, no
 * RichTextDoc blocks, no formatting metadata of any kind. `.strict()` so an
 * unexpected extra key (e.g. a model that tries to also return the whole
 * script) fails validation rather than being silently accepted.
 */
export const scriptEditAiOutputSchema = z.object({ replacementText: z.string() }).strict();
export type ScriptEditAiOutput = z.infer<typeof scriptEditAiOutputSchema>;

/**
 * The narrow, already-validated proposal exposed on `GenerationJob`'s wire
 * representation once a `script_edit` job succeeds (see generation.ts's
 * `generationJobSchema.scriptEditProposal` and generation.service.ts's
 * `toWireJob`). Carries exactly what the frontend needs to preview the
 * proposal and, on Apply, merge it into the current working document and
 * submit the existing manual-edit Save path - nothing else from the job's
 * raw `resultPayloadJson` column is ever exposed.
 */
export const scriptEditProposalSchema = z
  .object({
    baseScriptVersionId: z.string(),
    selection: scriptEditSelectionSchema,
    replacementText: z.string(),
  })
  .strict();
export type ScriptEditProposal = z.infer<typeof scriptEditProposalSchema>;
