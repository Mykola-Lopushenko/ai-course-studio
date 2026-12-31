/**
 * Phase 3: shared prompt-construction helpers used by every per-stage
 * prompt builder in this directory (briefAnalysis.ts, research.ts,
 * strategy.ts, outline.ts, script.ts, slides.ts). Centralizes the common
 * system guidance and the small serialization helpers each stage uses to
 * turn its own slice of `payload.stageInput` into clean, labeled prompt
 * text - never a raw `JSON.stringify` dump of the whole payload (see each
 * stage file's own "Context" section).
 *
 * None of this changes how the SDK is called (openaiProvider.ts) - these
 * functions only produce the `{ system, user }` strings that provider
 * passes as the `system`/`user` chat messages.
 */

export interface StagePrompt {
  system: string;
  user: string;
}

/**
 * Shared system-prompt preamble every stage extends with its own
 * stage-specific instructions (see each stage file's exported
 * `buildXPrompt`). Kept short and general - the stage-specific body is
 * where the real instructional content lives.
 */
export const BASE_SYSTEM_PROMPT =
  "You are an expert instructional designer and curriculum writer helping build an online course " +
  "through a structured, multi-stage authoring pipeline (canonical brief -> research -> strategy -> " +
  "outline -> lesson script -> slide deck). Respond only with the structured data requested, matching " +
  "the JSON schema supplied with this request exactly - do not include any commentary, markdown, or " +
  "prose outside that structured response. Do not fabricate facts, citations, URLs, or sources you " +
  "cannot support from the context you are given. Preserve the course author's stated intent; do not " +
  "invent constraints, preferences, or requirements they did not state.";

/**
 * Combines the shared preamble with one stage's own instructions into a
 * single system message.
 */
export function withBaseSystemPrompt(stageInstructions: string): string {
  return `${BASE_SYSTEM_PROMPT}\n\n${stageInstructions}`;
}

/**
 * Narrow accessor for the resolved per-stage context every
 * buildXInputSnapshot function produces - see generation.worker.ts's
 * runClaimedJob (payload = { ...job.inputSnapshot, estimatedCredits }) and
 * each stage's own buildXInputSnapshot in modules/<stage>/<stage>.service.ts.
 */
export function getStageInput(payload: Record<string, unknown>): Record<string, unknown> {
  const stageInput = payload.stageInput;
  return (stageInput && typeof stageInput === "object" ? stageInput : {}) as Record<string, unknown>;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * One labeled section of plain-text context, e.g.:
 *   ## Lesson
 *   Title: ...
 * Returns "" (omitted entirely) when `body` is empty, so optional/missing
 * context never renders as an empty, confusing heading.
 */
export function section(title: string, body: string | null | undefined): string {
  const trimmed = body?.trim();
  if (!trimmed) return "";
  return `## ${title}\n${trimmed}\n`;
}

/**
 * A labeled section whose body is a minimal, pretty-printed JSON
 * serialization of a single relevant value (not the whole payload) - used
 * where the underlying data is itself structured (e.g. the canonical
 * brief's contentJson) and plain-text labels would lose structure the
 * model should preserve.
 */
export function jsonSection(title: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value) && value.length === 0) return "";
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) return "";
  return `## ${title}\n${JSON.stringify(value, null, 2)}\n`;
}

export function bulletList(items: (string | null | undefined)[]): string {
  return items
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => `- ${item}`)
    .join("\n");
}

/**
 * Renders the course author's optional free-text regeneration
 * instructions (stageInput.instructions, "script"/"slides" stages only)
 * as a clearly scoped section - explicit that these steer tone/emphasis/
 * content choices but never override the structural/schema requirements
 * stated elsewhere in the prompt.
 */
export function instructionsSection(instructions: unknown): string {
  const text = asString(instructions);
  if (!text) return "";
  return (
    `## Additional instructions from the course author for this regeneration\n` +
    `${text}\n\n` +
    `Follow these instructions where they affect tone, emphasis, examples, or content choices. ` +
    `They do not override the structural or schema requirements described above - the output must ` +
    `still be valid, complete structured data matching the required shape.`
  );
}

/**
 * Joins non-empty prompt sections with a blank line between them, so
 * sections that resolved to "" (omitted optional context) don't leave
 * stray blank lines in the final prompt.
 */
export function joinSections(...sections: string[]): string {
  return sections.filter((s) => s.trim().length > 0).join("\n");
}
