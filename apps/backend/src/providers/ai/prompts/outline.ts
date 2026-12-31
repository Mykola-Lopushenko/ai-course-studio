import type { GenerationInput } from "../types";
import {
  asNumber,
  asRecord,
  getStageInput,
  instructionsSection,
  jsonSection,
  joinSections,
  withBaseSystemPrompt,
  type StagePrompt,
} from "./shared";

/**
 * "outline" stage prompt - builds a coherent module/lesson curriculum from
 * the confirmed canonical brief, the approved strategy option, and
 * (optionally) research findings (outline.service.ts's
 * buildOutlineInputSnapshot: `canonicalBriefContent`, `strategyOptionsContent`,
 * `researchClaimsSummary`), producing `outlineAiOutputSchema`'s shape
 * (`title`, `summary`, ordered `modules`, each with ordered `lessons`, each
 * lesson with its own `topics`).
 *
 * Bugfix (manual browser review): a fresh whole-outline generation was
 * persisting lessons with zero topics, even though outlineAiOutputSchema's
 * `topics` field has always existed and handleOutlineSuccess has always
 * persisted whatever topics a provider supplies. The schema/persistence/API
 * layers were never the problem - `topics` is intentionally OPTIONAL at
 * the schema level (a provider that omits it must still validate), so
 * nothing there rejected its absence. The actual gap was this prompt never
 * telling the model to produce topics at all (unlike
 * buildOutlineModulePrompt/buildOutlineLessonPrompt below, which always
 * explicitly asked for "1-3 short topics" for targeted regeneration) - the
 * mock provider's hardcoded whole-outline fixture always includes topics
 * regardless of what this prompt says, which is why that gap passed every
 * existing test silently. Fixed by asking for topics explicitly, below,
 * matching the targeted-regeneration prompts' own wording.
 *
 * Context excludes `canonicalBriefVersionId`/`strategyVersionId`/
 * `researchRunId` (never referenced by this stage's output).
 */
const STAGE_INSTRUCTIONS = `
Your task for this request: design a complete course outline - a title, a short summary, and an
ordered list of modules, each with an ordered list of lessons - from the confirmed canonical brief
and approved strategy option below, informed by research findings if any are provided.

Requirements:
- The outline must respect the canonical brief's stated target audience, learning goals, target
  course length/duration, destination platform/format, and any explicit constraints - never
  contradict something the author already specified there.
- The outline must follow the approved strategy option's chosen approach, structure, emphasis, and
  depth (not some other, unselected approach).
- Modules must progress logically (each building on what came before, not a random grab-bag of
  topics), and each module's lessons must progress logically within it.
- Every module needs at least one lesson. Give every module and lesson a short, optional "duration"
  in minutes when you can reasonably estimate one. When the canonical brief states (or implies) a
  target total course duration, the lesson durations across the whole outline should reasonably sum
  toward that target - not wildly over or under it - but do not force an artificial total if the
  brief gives you no usable duration signal.
- Every lesson also needs 1-3 short "topics" (plain titles) covering what that lesson teaches - the
  same per-lesson topic breakdown used when a module or lesson is individually regenerated later.
  Do not leave a lesson's topics empty.
- Keep module/lesson titles and objectives specific to this course's actual content, not generic
  placeholders.
`.trim();

export function buildOutlinePrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const canonicalBriefContent = asRecord(stageInput.canonicalBriefContent);
  const strategyOptionsContent = asRecord(stageInput.strategyOptionsContent);
  const researchClaimsSummary = Array.isArray(stageInput.researchClaimsSummary)
    ? stageInput.researchClaimsSummary
    : null;
  const estimatedLengthHours = asNumber(
    asRecord(canonicalBriefContent?.basics)?.estimatedLengthHours,
  );

  const user = joinSections(
    "# Confirmed canonical brief and approved strategy to build this outline from",
    jsonSection("Canonical brief content", canonicalBriefContent),
    jsonSection("Approved strategy option content", strategyOptionsContent),
    jsonSection("Research findings to inform the outline (if any)", researchClaimsSummary),
    estimatedLengthHours !== null
      ? `## Target total course duration\nApproximately ${estimatedLengthHours} hour(s) total - use this to guide how many modules/lessons to propose and roughly how long each lesson should be.\n`
      : "",
    "## Output requirements",
    "Return `title`, an optional `summary`, and `modules`: an ordered, non-empty array, each with a " +
      "`title`, optional `objective`/`duration`, and a non-empty, ordered `lessons` array (each with " +
      "a `title`, optional `objective`/`duration`, and a `topics` array of 1-3 short, specific topic " +
      "titles covering what that lesson teaches).",
  );

  return {
    system: withBaseSystemPrompt(STAGE_INSTRUCTIONS),
    user,
  };
}

/**
 * Task 10 (Outline Workspace), decision 8/9: "outline_module" stage prompt
 * - targeted regeneration of ONE module (outline.service.ts's
 * buildOutlineModuleInputSnapshot: same upstream context as the
 * whole-outline prompt above, plus `currentModule` - the module's own
 * current content - and optional free-text `instructions`). Produces
 * `outlineModuleAiOutputSchema`'s shape (a single module: `title`,
 * optional `objective`/`duration`, non-empty ordered `lessons`).
 */
const MODULE_STAGE_INSTRUCTIONS = `
Your task for this request: revise ONE module of an existing course outline - its title, optional
objective/duration, and its ordered list of lessons - using the same canonical brief, approved
strategy, and research context used to build the outline originally, plus this module's own current
content as a starting point.

Requirements:
- Preserve the module's place in the overall course (do not propose an unrelated module).
- Follow the same canonical-brief/strategy constraints and logical-progression requirements as the
  whole-outline task.
- Every lesson needs a non-empty title; give lessons an optional "duration" in minutes when you can
  reasonably estimate one, and 1-3 short "topics" (plain titles) covering what that lesson teaches.
- If the author gave additional instructions below, follow them for this module specifically.
`.trim();

export function buildOutlineModulePrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const canonicalBriefContent = asRecord(stageInput.canonicalBriefContent);
  const strategyOptionsContent = asRecord(stageInput.strategyOptionsContent);
  const currentModule = asRecord(stageInput.currentModule);

  const user = joinSections(
    "# Course context and the module to revise",
    jsonSection("Canonical brief content", canonicalBriefContent),
    jsonSection("Approved strategy option content", strategyOptionsContent),
    jsonSection("This module's current content", currentModule),
    instructionsSection(stageInput.instructions),
    "## Output requirements",
    "Return `title`, optional `objective`/`duration`, and a non-empty, ordered `lessons` array " +
      "(each with a `title`, optional `objective`/`duration`, and optional `topics`).",
  );

  return { system: withBaseSystemPrompt(MODULE_STAGE_INSTRUCTIONS), user };
}

/**
 * Task 10 (Outline Workspace), decision 8/9: "outline_lesson" stage prompt
 * - same approach as buildOutlineModulePrompt above, one level down.
 * Produces `outlineLessonAiOutputSchema`'s shape (a single lesson).
 */
const LESSON_STAGE_INSTRUCTIONS = `
Your task for this request: revise ONE lesson of an existing course outline module - its title,
optional objective/duration, and 1-3 short topics - using the same canonical brief, approved
strategy, and research context used to build the outline originally, plus this lesson's own current
content as a starting point.

Requirements:
- Preserve the lesson's place in its module (do not propose an unrelated lesson).
- Follow the same canonical-brief/strategy constraints as the whole-outline task.
- If the author gave additional instructions below, follow them for this lesson specifically.
`.trim();

export function buildOutlineLessonPrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const canonicalBriefContent = asRecord(stageInput.canonicalBriefContent);
  const strategyOptionsContent = asRecord(stageInput.strategyOptionsContent);
  const currentLesson = asRecord(stageInput.currentLesson);

  const user = joinSections(
    "# Course context and the lesson to revise",
    jsonSection("Canonical brief content", canonicalBriefContent),
    jsonSection("Approved strategy option content", strategyOptionsContent),
    jsonSection("This lesson's current content", currentLesson),
    instructionsSection(stageInput.instructions),
    "## Output requirements",
    "Return `title`, optional `objective`/`duration`, and an optional `topics` array (1-3 short, " +
      "specific topic titles).",
  );

  return { system: withBaseSystemPrompt(LESSON_STAGE_INSTRUCTIONS), user };
}
