import type { z } from "zod";
import { learningOutcomesAiOutputSchema } from "@ai-course-builder/shared";
import type Anthropic from "@anthropic-ai/sdk";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  briefAnalysisAiOutputSchema,
  outlineAiOutputSchema,
  outlineModuleAiOutputSchema,
  outlineLessonAiOutputSchema,
  researchAiOutputSchema,
  scriptAiOutputSchema,
  scriptEditAiOutputSchema,
  slideDeckAiOutputSchema,
  strategyAiOutputSchema,
} from "@ai-course-builder/shared";
import { env } from "../../config/env";
import {
  GenerationValidationError,
  type AiProvider,
  type FailedOutputDiagnostics,
  type GenerationInput,
  type GenerationResult,
} from "./types";
import { buildStagePrompt } from "./prompts";
import { getStageInput } from "./prompts/shared";
import { normalizeSchemaForAnthropic } from "./anthropicSchemaNormalizer";
import { usageToCredits } from "./pricing";

/**
 * Real AI provider adapter (see registry.ts's doc comment for the
 * intended pattern: gate on this provider's own env var, mirroring
 * providers/auth/registry.ts). Calls the Anthropic Claude SDK with a real,
 * stage-specific prompt (see ./prompts), parses the response, validates it
 * against the matching Zod schema for `stage`, throws
 * GenerationValidationError on a schema mismatch, and returns
 * {output, actualCreditsUsed, usageMetadata} in the exact shape
 * generation.worker.ts/AiProvider already expect.
 *
 * This replaces the earlier OpenAI-backed provider (openaiProvider.ts,
 * removed) - same contract, same per-stage schema/prompt dispatch tables,
 * different vendor SDK and response shape underneath. The "slides" stage
 * is never actually routed here in production (see
 * generation.service.ts's resolveProviderForStage, which always pins
 * slides jobs to provider="mock" because Gamma, the designated
 * production slide provider, is not yet implemented) - this provider still
 * supports the "slides" stage structurally (schema + prompt builder both
 * exist for it) purely for parity/testability, exactly as the prior
 * OpenAI provider did.
 */

/**
 * Per-stage Zod schema the provider's JSON response must satisfy. A stage
 * with no entry here (any future/unknown stage) is not yet supported by
 * the real provider and fails fast as a validation error rather than
 * silently returning unvalidated provider output.
 */
const STAGE_OUTPUT_SCHEMAS: Record<string, z.ZodTypeAny> = {
  brief_analysis: briefAnalysisAiOutputSchema,
  research: researchAiOutputSchema,
  strategy: strategyAiOutputSchema,
  outline: outlineAiOutputSchema,
  // Task 10 (Outline Workspace), decision 8: targeted module/lesson
  // regeneration - same per-stage schema/prompt dispatch pattern, new
  // entries only.
  outline_module: outlineModuleAiOutputSchema,
  outline_lesson: outlineLessonAiOutputSchema,
  script: scriptAiOutputSchema,
  // TASK "AI-ASSISTED SCRIPT EDITING": a sibling of "script" above for a
  // targeted edit of one selection - deliberately a much narrower schema
  // (`replacementText` only, see scriptEdit.ts) so Claude is never asked
  // to (and structurally cannot) return the whole script when only a
  // selection is changing.
  script_edit: scriptEditAiOutputSchema,
  slides: slideDeckAiOutputSchema,
  // UX-3C.5C/5D: strict `{outcomes, rationale?}`. Real execution is additionally closed by learningOutcomesGate.ts at quote, acceptance and execution.
  learning_outcomes_edit: learningOutcomesAiOutputSchema,
};

/**
 * Lazily constructed - importing this module (registry.ts always imports
 * it, regardless of which provider is actually selected) must never throw
 * just because ANTHROPIC_API_KEY happens to be unset; "mock" could still be
 * the active provider in that process. The client is only ever constructed
 * inside generate(), the one place this provider is actually invoked, and
 * only once ANTHROPIC_API_KEY is known to be present (see the guard at the
 * top of generate()).
 */
let cachedClient: import("@anthropic-ai/sdk").default | undefined;

async function getClient(): Promise<import("@anthropic-ai/sdk").default> {
  if (!cachedClient) {
    // Dynamic import (not a static top-level import of the SDK's default
    // export instantiation) keeps module load side-effect-free; the SDK
    // package itself is fine to statically import for types (see the
    // top-level type import above), only *constructing a client instance*
    // is deferred.
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    cachedClient = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  }
  return cachedClient;
}

/**
 * Thin, explicitly-typed wrapper around `zodToJsonSchema()`. Calling
 * `zodToJsonSchema(schema, "stage_output")` directly at the call site
 * inside generate() (with `schema: z.ZodTypeAny` - a broad, recursive
 * type) hits TypeScript's type-instantiation depth limit (TS2589):
 * zod-to-json-schema's own generic signature tries to structurally infer
 * the precise shape of whichever concrete schema `z.ZodTypeAny` could be,
 * which is unboundedly deep for Zod's recursive schema types. Giving this
 * wrapper an explicit, non-generic parameter type (`z.ZodTypeAny`) and an
 * explicit return type (`Record<string, unknown>`, the only shape
 * anything downstream - normalizeSchemaForAnthropic() - actually needs)
 * caps the inference at this one boundary instead of suppressing checking
 * for the whole file.
 *
 * The explicit param/return types alone turned out not to be enough -
 * TypeScript still hit the same TS2589 *inside* this function body, while
 * checking the `as Record<string, unknown>` assertion against
 * zodToJsonSchema's own inferred return type for a `z.ZodTypeAny` input.
 * The one remaining narrow step is casting just the `schema` ARGUMENT to
 * `any` at this single call (not the function's public signature, not the
 * file, not the return type) - that's the smallest point that stops
 * TypeScript from trying to structurally instantiate zodToJsonSchema's
 * generic against the recursive `ZodTypeAny` type. Every caller of
 * `toWireJsonSchema` still only ever sees `(schema: z.ZodTypeAny) =>
 * Record<string, unknown>` - fully typed in and out. Runtime behavior is
 * identical to calling zodToJsonSchema() directly.
 */
function toWireJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  // See the doc comment above: narrows a TS2589 (excessive
  // type-instantiation depth), not a real type-safety gap - this
  // function's own signature stays fully typed in and out.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return zodToJsonSchema(schema as any, "stage_output") as Record<string, unknown>;
}

/**
 * Narrow shape of the token-usage fields the Claude Messages API response
 * includes, used to populate GenerationResult.usageMetadata. Claude's
 * usage object uses `input_tokens`/`output_tokens` (NOT OpenAI's
 * `prompt_tokens`/`completion_tokens`), plus optional prompt-caching
 * counters. Intentionally loose (not imported from the SDK's own response
 * types) since only these fields are ever read here.
 */
interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/**
 * Reasonable default for this MVP's structured, single-object JSON
 * responses (course outline/brief/research/strategy/script/slide-deck
 * objects are all comfortably under this). Not tuned per-stage - every
 * stage's expected output shape is small relative to this budget.
 */
// Exported so generation.service.ts's quote-time ceiling estimate can use
// the exact same worst-case output-token bound this provider actually
// enforces on the request, rather than duplicating the number.
export const DEFAULT_MAX_TOKENS = 4096;

/**
 * TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS" /
 * "CORRECT SCRIPT OUTPUT BUDGET AFTER CONFIRMED TRUNCATION":
 * Script is the one stage whose expected output length genuinely varies
 * (a 5-minute lesson vs. a 45-minute one) and whose narration content can
 * legitimately run well past DEFAULT_MAX_TOKENS above - the prior audit
 * found this flat, stage-agnostic ceiling as a plausible contributor to a
 * real non-JSON-output failure, and the FIRST real post-diagnostics
 * generation then confirmed it directly: a normal 10-minute lesson
 * (targetWordCount ~1500) hit stop_reason="max_tokens" against the
 * then-current formula's ~2,600-token ceiling (ceil(1500*1.4)+500). Every
 * OTHER stage keeps DEFAULT_MAX_TOKENS completely unchanged
 * (brief/research/strategy/outline/outline_module/outline_lesson/slides
 * all produce compact, bounded-size structured output - neither audit
 * found evidence they need a different budget).
 *
 * Why the ORIGINAL constants were too tight (reasoning from the confirmed
 * failure, since the exact raw failed text is a bounded diagnostic
 * snippet, not the full response - see FailedOutputDiagnostics):
 *  - 1500 words * 1.4 tokens/word = 2,100 tokens for raw narration ALONE,
 *    assuming the model's `content` field lands at almost exactly the
 *    target word count. But the Script prompt (prompts/script.ts)
 *    deliberately tells the model "natural coverage matters more than
 *    hitting this number exactly" and to actually teach the material with
 *    a concrete example and practice/application - i.e. the prompt itself
 *    invites the model to write MORE than the bare target when the
 *    material calls for it, not less. A real response landing meaningfully
 *    above the target word count is expected behavior, not a bug.
 *  - A flat +500-token structural allowance does not scale with content
 *    size: this schema's `sections[]` re-partitions the SAME narration
 *    into multiple headed blocks (so section headings/JSON punctuation are
 *    genuinely additional bytes on top of `content`, not a fixed tax), plus
 *    `objectives[]` and optional `sourceReferences[]` on top of that, plus
 *    JSON string-escaping (quotes/newlines) throughout a multi-paragraph
 *    narration block. For a ~1500-word lesson this is comfortably more
 *    than 500 tokens once sections exist.
 * Together, a response that is actually ~1,800-2,200 words once sections/
 * examples are written out, tokenizing at ~1.4 tokens/word, plus real
 * structural overhead, easily exceeds the old ~2,600-token ceiling - fully
 * consistent with the observed stop_reason="max_tokens" truncation.
 *
 * NEW formula: `ceil(targetWords * SCRIPT_TOKENS_PER_WORD) +
 * SCRIPT_JSON_STRUCTURE_OVERHEAD_TOKENS`, with both constants raised:
 *  - SCRIPT_TOKENS_PER_WORD: 1.4 -> 2.0. This is no longer meant as a pure
 *    tokens-per-word tokenization ratio (that part alone is still ~1.3-1.4)
 *    - it now also absorbs the realistic "the model writes somewhat more
 *      than the bare target" margin the prompt's own wording invites,
 *      folded into one coefficient rather than a second, harder-to-reason-
 *      about multiplier.
 *  - SCRIPT_JSON_STRUCTURE_OVERHEAD_TOKENS: 500 -> 1,500, to actually cover
 *    `sections[]` + `objectives[]` + `sourceReferences[]` + escaping for a
 *    lesson in the normal supported range, not just a token-shaped rounding
 *    allowance.
 * For the 1,500-word lesson that just failed: ceil(1500*2.0)+1500 = 4,500
 * tokens - 73% more headroom than the 2,600 that just truncated, while
 * still far below the new hard cap for a routine lesson.
 *
 * MIN is unchanged (2,048 - already comfortably covers a very short
 * lesson). MAX is raised from 8,192 to 16,384 - see that constant's own
 * doc comment for the lesson-duration-coverage reasoning and the one open
 * product question it depends on.
 */
const SCRIPT_MAX_OUTPUT_TOKENS_MIN = 2048;
/**
 * Hard ceiling so a pathological/unbounded duration can never run away
 * cost. Sized against "the longest NORMAL single lesson this product is
 * expected to support," which is still an open product question:
 * there is no specified or config-defined maximum
 * lesson/course duration anywhere in this codebase (confirmed by
 * inspection: outlineLessonSchema.duration/Module.duration/Lesson.duration
 * are all unbounded nonnegative integers, and no frontend duration input
 * enforces a max). Absent that product decision, 16,384 is chosen as a
 * generous assumption that comfortably covers what most online-course
 * platforms treat as a single lesson/video (support up to roughly a
 * 49-minute lesson: (16384-1500)/2 ≈ 7,442 target words ≈ 49.6 minutes at
 * 150 words/minute) while still being a bounded, auditable ceiling rather
 * than "whatever the model wants." A lesson authored with a duration
 * longer than that remains capped here and could still truncate. Revisit the
 * number once a maximum lesson length is decided.
 */
const SCRIPT_MAX_OUTPUT_TOKENS_MAX = 16384;
/**
 * See this constant's section of the doc comment above the MIN/MAX
 * constants for the full before/after reasoning. No longer a pure
 * tokenization ratio - it also folds in the realistic "the model may
 * write more than the bare target" margin the Script prompt's own wording
 * invites.
 */
const SCRIPT_TOKENS_PER_WORD = 2.0;
/**
 * Fixed headroom for this stage's own JSON structural overhead on top of
 * the raw narration text - the `sections[]`/`objectives[]`/
 * `sourceReferences[]` arrays, field names, and string-escaping. Raised
 * from the original 500 (see the doc comment above) after the first real
 * generation confirmed that allowance was too small for a normal lesson
 * once sections/objectives/escaping are actually accounted for.
 */
const SCRIPT_JSON_STRUCTURE_OVERHEAD_TOKENS = 1500;

/**
 * Derives a Script-stage max_tokens ceiling from the lesson's target word
 * count (itself derived from the lesson's authoritative duration via the
 * same 150-words/minute rule scripts.service.ts already uses for duration
 * math - see buildScriptInputSnapshot's `lessonTargetWordCount`), clamped
 * to [SCRIPT_MAX_OUTPUT_TOKENS_MIN, SCRIPT_MAX_OUTPUT_TOKENS_MAX]. A
 * missing/invalid word count (e.g. a lesson with no duration set) falls
 * back to 0 extra words, which clamps up to the MIN floor - never below it,
 * and never silently unbounded.
 */
export function computeScriptMaxOutputTokens(targetWordCount: number | null | undefined): number {
  const words =
    typeof targetWordCount === "number" && Number.isFinite(targetWordCount) && targetWordCount > 0
      ? targetWordCount
      : 0;
  const estimated = Math.ceil(words * SCRIPT_TOKENS_PER_WORD) + SCRIPT_JSON_STRUCTURE_OVERHEAD_TOKENS;
  return Math.min(SCRIPT_MAX_OUTPUT_TOKENS_MAX, Math.max(SCRIPT_MAX_OUTPUT_TOKENS_MIN, estimated));
}

/**
 * TASK "FIX AI EDIT GENERATION FAILURE ON LARGE SELECTIONS": the original
 * flat `SCRIPT_EDIT_MAX_OUTPUT_TOKENS = 600` (see git history) was sized
 * only for "a short selection expanding into a few sentences" - it did not
 * scale with the selection's own size at all. Root cause of the confirmed
 * failure: a large continuous multi-block selection combined with an
 * EXPANDING action ("Make more detailed"/"Add example", or a custom
 * instruction that asks for more content) legitimately needs a replacement
 * longer than 600 tokens; Claude hits `stop_reason: "max_tokens"`, the
 * response's `replacementText` string is cut off mid-string, the resulting
 * text fails `JSON.parse`, and this file's own existing truncation
 * diagnostics (see the `OUTPUT_TRUNCATED` branch below, built for the
 * identical "script" stage truncation bug) correctly - but unhelpfully -
 * report it as a generation failure. The fix is the same shape as that
 * prior "script" stage fix: derive the ceiling from the actual input size
 * instead of a flat constant, not simply raise the flat constant (which
 * would still truncate for a selection large enough, just at a higher
 * threshold).
 *
 * MIN (600) is kept EXACTLY as the old flat value, so every existing
 * small-selection request keeps the identical ceiling it already had - no
 * regression for the common case this constant was originally sized for.
 * MAX (4096) matches DEFAULT_MAX_TOKENS: a single targeted edit, however
 * large the selection, is still one passage within one lesson, not a whole
 * script - the same budget every other non-"script" stage already gets is
 * a reasonable, bounded hard ceiling, not an unbounded one.
 */
const SCRIPT_EDIT_MAX_OUTPUT_TOKENS_MIN = 600;
const SCRIPT_EDIT_MAX_OUTPUT_TOKENS_MAX = 4096;
/**
 * Same per-word token approximation already established (and tested) for
 * the "script" stage's own budget - reused for consistency rather than a
 * second, independently-tuned ratio.
 */
const SCRIPT_EDIT_TOKENS_PER_WORD = 2.0;
/**
 * The requested action can EXPAND the selection ("Make more detailed",
 * "Add example", or a custom instruction asking for more content) - there
 * is no reliable way to know in advance how much longer the replacement
 * will be relative to the original selection, so this multiplier is a
 * deliberately generous ceiling (triple the original selection's own
 * length) rather than a tight estimate. Sized to cover the expanding
 * actions with headroom; the compressing actions ("Make simpler",
 * "Shorten") will in practice use only a fraction of this budget, which is
 * fine - this is a reservation CEILING, not a target.
 */
const SCRIPT_EDIT_EXPANSION_MULTIPLIER = 3;
/**
 * Structural JSON overhead for this stage's output shape
 * (`{ replacementText: string }` only - see scriptEditAiOutputSchema) -
 * far smaller than the "script" stage's own overhead constant, which has
 * to cover `sections[]`/`objectives[]`/`sourceReferences[]` arrays. One
 * string field plus escaping needs only a small, fixed allowance.
 */
const SCRIPT_EDIT_JSON_STRUCTURE_OVERHEAD_TOKENS = 100;

/**
 * Derives a script_edit-stage max_tokens ceiling from the SELECTED TEXT's
 * own size (there is no "target length" for a targeted edit the way there
 * is a target word count for whole-script generation - see
 * computeScriptMaxOutputTokens above) - clamped to
 * [SCRIPT_EDIT_MAX_OUTPUT_TOKENS_MIN, SCRIPT_EDIT_MAX_OUTPUT_TOKENS_MAX].
 * Missing/empty selected text (should not happen in practice - the
 * selection is always non-empty by schema - but handled defensively
 * anyway) falls back to 0 extra words, which clamps up to the unchanged
 * MIN floor, exactly matching the old flat behavior for a short selection.
 */
export function computeScriptEditMaxOutputTokens(selectedText: string | null | undefined): number {
  const words =
    typeof selectedText === "string" && selectedText.trim().length > 0
      ? selectedText.trim().split(/\s+/).length
      : 0;
  const estimated =
    Math.ceil(words * SCRIPT_EDIT_TOKENS_PER_WORD * SCRIPT_EDIT_EXPANSION_MULTIPLIER) +
    SCRIPT_EDIT_JSON_STRUCTURE_OVERHEAD_TOKENS;
  return Math.min(
    SCRIPT_EDIT_MAX_OUTPUT_TOKENS_MAX,
    Math.max(SCRIPT_EDIT_MAX_OUTPUT_TOKENS_MIN, estimated),
  );
}

/**
 * Single shared entry point for "what max_tokens ceiling applies to this
 * stage" - used identically by this provider's own request (below) AND by
 * generation.service.ts's quote-time reservation estimate, so the two can
 * never drift apart (the task's explicit CRITICAL requirement: a quote
 * must never reserve for fewer output tokens than the provider is actually
 * allowed to generate). Every stage except "script"/"script_edit" is
 * untouched - DEFAULT_MAX_TOKENS, exactly as before this task.
 */
export function resolveMaxOutputTokensForStage(
  stage: string,
  stageInput: Record<string, unknown> | undefined,
): number {
  if (stage === "script") {
    const targetWordCount =
      stageInput && typeof stageInput.lessonTargetWordCount === "number" ? stageInput.lessonTargetWordCount : undefined;
    return computeScriptMaxOutputTokens(targetWordCount);
  }
  if (stage === "script_edit") {
    const selectedText =
      stageInput && typeof stageInput.selectedText === "string" ? stageInput.selectedText : undefined;
    return computeScriptEditMaxOutputTokens(selectedText);
  }
  return DEFAULT_MAX_TOKENS;
}

/**
 * Bounded size (characters) of the prefix/suffix snippet captured in
 * FailedOutputDiagnostics when a response fails to parse/validate.
 * Conservative on purpose - enough to recognize "this looks like markdown
 * fencing" or "this looks cut off mid-string" without ever approaching the
 * size of a real script response.
 */
const FAILED_OUTPUT_SNIPPET_LENGTH = 200;

function buildFailedOutputDiagnostics(text: string, stopReason: string | null): FailedOutputDiagnostics {
  return {
    stopReason,
    responseTextLength: text.length,
    responseTextPrefix: text.slice(0, FAILED_OUTPUT_SNIPPET_LENGTH),
    responseTextSuffix: text.length > FAILED_OUTPUT_SNIPPET_LENGTH ? text.slice(-FAILED_OUTPUT_SNIPPET_LENGTH) : "",
  };
}

export class ClaudeProvider implements AiProvider {
  readonly name = "claude-ai-provider";
  /**
   * No cancellation hook is wired up in this phase - the Anthropic SDK
   * does expose request-level AbortSignal cancellation, but
   * generation.worker.ts has no cancel-in-flight mechanism for any
   * provider yet (see types.ts's doc comment on supportsCancellation).
   * Revisit together if/when the worker gains one.
   */
  readonly supportsCancellation = false;

  async isAvailable(): Promise<boolean> {
    // Cheap, synchronous-ish check only - no network call. A configured
    // key that turns out to be invalid is caught at actual call time in
    // generate(), not here.
    return Promise.resolve(Boolean(env.ANTHROPIC_API_KEY));
  }

  async generate(input: GenerationInput): Promise<GenerationResult> {
    if (!env.ANTHROPIC_API_KEY) {
      // This is a request-shape/configuration problem the provider itself
      // can detect before ever calling out - matches
      // GenerationValidationError's "your request was malformed" contract
      // (here: "this deployment is not actually configured to use this
      // provider"), not a transient failure.
      throw new GenerationValidationError(
        "Claude provider is not configured (ANTHROPIC_API_KEY is unset).",
      );
    }

    const schema = STAGE_OUTPUT_SCHEMAS[input.stage];
    if (!schema) {
      throw new GenerationValidationError(
        `Claude provider has no output schema for stage "${input.stage}".`,
      );
    }

    const prompt = buildStagePrompt(input);
    if (!prompt) {
      // Defensive - every stage with an entry in STAGE_OUTPUT_SCHEMAS
      // above (the only stages that reach this point) also has a
      // dedicated prompt builder registered in ./prompts/index.ts; this
      // would only fire if those two tables ever drifted out of sync.
      throw new GenerationValidationError(
        `Claude provider has no prompt builder for stage "${input.stage}".`,
      );
    }

    const client = await getClient();
    const maxOutputTokens = resolveMaxOutputTokensForStage(input.stage, getStageInput(input.payload));

    let response;
    try {
      // Structured output via the current Claude Messages API mechanism:
      // `output_config.format` with `type: "json_schema"` and a plain JSON
      // Schema object (converted from the stage's Zod schema below), no
      // beta header required. This replaces the deprecated
      // `output_format` parameter. Best-current-knowledge of the official,
      // current Messages API surface, not independently re-verified live
      // against the SDK's source.
      //
      // No custom retry loop here - the Anthropic SDK retries safe
      // transient failures (timeouts, connection errors, 429, 5xx/529) a
      // bounded number of times by default on its own; see the SDK's
      // `maxRetries` client option. Assumption, not independently
      // re-verified against the SDK's source.
      response = await client.messages.create({
        model: env.ANTHROPIC_MODEL,
        max_tokens: maxOutputTokens,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        // `output_config` isn't modeled by this pinned SDK version's own
        // types (see the cast at the end of this call for how that's
        // handled without widening to `any`).
        output_config: {
          format: {
            type: "json_schema",
            // Anthropic's Structured Outputs API accepts a narrower JSON
            // Schema dialect than zod-to-json-schema emits (e.g. it
            // rejects `minimum`/`minLength`/etc. outright with a 400) -
            // normalizeSchemaForAnthropic() adapts the wire schema to
            // that dialect. This only ever affects what is SENT to
            // Claude; `schema` itself (the original Zod schema, used
            // below via schema.safeParse(parsed) to validate what Claude
            // actually returns) is completely untouched by this.
            schema: normalizeSchemaForAnthropic(toWireJsonSchema(schema)),
          },
        },
      // `output_config` is a newer Structured Outputs surface than this
      // pinned SDK version's own MessageCreateParamsBase type models, so
      // the request object still needs an escape hatch - but the cast
      // target matters: `Parameters<typeof client.messages.create>[0]`
      // resolves to the LAST overload of the (3-overload) `create` method
      // (MessageCreateParamsBase, the broad streaming-or-not fallback),
      // whose return type is `Stream<RawMessageStreamEvent> | Message` -
      // that broad union is exactly why `response.content`/`.usage`/
      // `.model` below previously failed to typecheck. This call never
      // sets `stream: true` - it genuinely is the non-streaming request -
      // so casting to `Anthropic.MessageCreateParamsNonStreaming` (the
      // FIRST overload) instead makes TypeScript pick that overload,
      // whose return type is plain `Message`. Zero runtime change: this
      // only moves the escape-hatch cast to the accurate overload rather
      // than the generic one.
      } as unknown as Anthropic.MessageCreateParamsNonStreaming);
    } catch (err) {
      throw mapClaudeError(err);
    }

    // TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS",
    // item 4: usage (and stop_reason) are read immediately once the SDK
    // call itself succeeds - BEFORE any parsing/validation - so real
    // provider usage is never lost just because the returned payload later
    // turns out to be malformed. `usageMetadata`'s shape here is
    // deliberately IDENTICAL to what this function has always returned on
    // success (model/inputTokens/outputTokens/cache*) - existing tests
    // assert that exact shape with .toEqual(), and the success path below
    // still returns exactly this object, unchanged. `stopReason` is kept
    // as a separate local, not added to this object, for the same reason.
    const usage = response.usage as ClaudeUsage | undefined;
    // The model actually used for this request/response, for both the
    // usage-metadata record below AND the pricing lookup - deliberately
    // NOT env.ANTHROPIC_MODEL directly, so pricing always reflects
    // whatever model this specific response actually billed against, even
    // if that ever diverges from the request's configured model string.
    const actualModel = response.model ?? env.ANTHROPIC_MODEL;
    const usageMetadata: Record<string, unknown> = {
      model: actualModel,
      inputTokens: usage?.input_tokens ?? null,
      outputTokens: usage?.output_tokens ?? null,
      cacheCreationInputTokens: usage?.cache_creation_input_tokens ?? null,
      cacheReadInputTokens: usage?.cache_read_input_tokens ?? null,
    };
    // Anthropic's own field for "why did generation stop" - "end_turn"
    // (normal completion), "max_tokens" (hit the output-token ceiling,
    // response is genuinely incomplete), "stop_sequence", etc. Never read
    // anywhere in this codebase before this task (confirmed by the prior
    // audit) - every other stop_reason is preserved/ignored exactly as
    // before; only "max_tokens" changes behavior below, and only when the
    // response ALSO fails to parse/validate (item 3: "do not assume every
    // max_tokens response is invalid - if a complete valid response somehow
    // exists, normal parsing/validation may proceed").
    const stopReason: string | null =
      typeof (response as { stop_reason?: unknown }).stop_reason === "string"
        ? (response as { stop_reason: string }).stop_reason
        : null;

    const textBlock = (response.content ?? []).find(
      (block: { type?: string }) => block?.type === "text",
    ) as { type: "text"; text: string } | undefined;

    if (!textBlock || typeof textBlock.text !== "string") {
      throw new GenerationValidationError(
        `Claude provider returned no parsable structured output for stage "${input.stage}".`,
        { usageMetadata },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(textBlock.text);
    } catch {
      // Item 3: a response that hit the max_tokens ceiling AND failed to
      // parse is specifically a truncation failure, not a generic
      // "returned non-JSON output" one - surfaced as its own error code
      // (GenerationValidationErrorCode's "OUTPUT_TRUNCATED") so
      // generation.worker.ts can record a more specific errorCode, without
      // this technical message itself becoming customer-facing copy (see
      // useGeneration.ts's user-facing error mapping - this message is
      // never shown to a normal user as-is).
      const diagnostics = buildFailedOutputDiagnostics(textBlock.text, stopReason);
      if (stopReason === "max_tokens") {
        throw new GenerationValidationError(
          `Claude provider output for stage "${input.stage}" was truncated (stop_reason="max_tokens") before it could be parsed as structured output.`,
          { code: "OUTPUT_TRUNCATED", usageMetadata, diagnostics },
        );
      }
      throw new GenerationValidationError(
        `Claude provider returned non-JSON output for stage "${input.stage}".`,
        { usageMetadata, diagnostics },
      );
    }

    const revalidated = schema.safeParse(parsed);
    if (!revalidated.success) {
      throw new GenerationValidationError(
        `Claude provider output failed schema validation for stage "${input.stage}": ${revalidated.error.message}`,
        { usageMetadata },
      );
    }

    // Real cost-based credit accounting: actual usage ->
    // provider USD cost -> customer USD price (target gross margin) ->
    // whole app credits (USD_PER_CREDIT), via providers/ai/pricing.ts.
    // This replaces the earlier flat "80% of the quoted estimate"
    // placeholder this file used to share with mockProvider.ts - the mock
    // provider still uses that placeholder deliberately (it's a
    // deterministic test fixture, not a real cost model; see its own doc
    // comment), but a real provider's charge must come from what the
    // provider actually reports, not a fraction of the quote.
    //
    // cacheTtl is "none": this request never sets `cache_control` on
    // anything it sends to the Messages API (see the request built above),
    // so Claude never creates or reads a prompt cache for it, and
    // usage.cache_creation_input_tokens/cache_read_input_tokens are
    // structurally 0 for every request this provider makes today -
    // confirmed by inspection, not assumed. If prompt caching is added to
    // this request later, the caller must decide and pass which TTL it
    // configured (pricing.ts refuses to guess a cache-write rate).
    const actualCreditsUsed = usageToCredits(
      "anthropic",
      actualModel,
      {
        inputTokens: usage?.input_tokens,
        outputTokens: usage?.output_tokens,
        cacheCreationInputTokens: usage?.cache_creation_input_tokens,
        cacheReadInputTokens: usage?.cache_read_input_tokens,
      },
      "none",
    );

    // usageMetadata was already computed above (right after the SDK call
    // succeeded, before any parsing) - reused here unchanged rather than
    // recomputed, so the success path's returned shape is byte-for-byte
    // identical to what it always has been.
    return {
      output: revalidated.data as Record<string, unknown>,
      actualCreditsUsed,
      usageMetadata,
    };
  }
}

/**
 * Maps an error thrown by the Anthropic SDK call to this provider's error
 * contract (types.ts's doc comment): GenerationValidationError for
 * "your request was malformed" (bad API key, bad request shape, the
 * account/model is misconfigured) vs. a plain Error for everything
 * transient (timeout, network failure, rate limit, overloaded, 5xx, or an
 * unexpected response shape this code doesn't otherwise handle). Never
 * forwards the API key or raw SDK internals into the thrown message - that
 * message can surface to the frontend (see generation.worker.ts's
 * errorMessage column) - full detail is logged server-side only.
 */
function mapClaudeError(err: unknown): Error {
  console.error("[claude-provider] request failed:", err);

  const status = (err as { status?: number } | undefined)?.status;
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return new GenerationValidationError(
      "Claude provider rejected the request (invalid API key, model, or request shape).",
    );
  }

  // 429 (rate limit), 5xx, and Anthropic's own 529 "overloaded" status, as
  // well as any network/timeout failure with no status code at all, are
  // all treated as transient.
  return new Error("Claude provider request failed (transient error - see server logs).");
}

export const claudeProvider = new ClaudeProvider();
