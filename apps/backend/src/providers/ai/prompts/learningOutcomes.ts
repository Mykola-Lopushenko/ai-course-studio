import type { GenerationInput } from "../types";
import { asRecord, asString, getStageInput, jsonSection, joinSections, section, withBaseSystemPrompt, type StagePrompt } from "./shared";

/**
 * UX-3C.5C/5D: "learning_outcomes_edit" stage prompt. Unreachable for a real provider while learningOutcomesGate.ts is closed; kept complete so the contract (strict
 * `{outcomes, rationale?}`, the COMPLETE resulting list) is reviewable now.
 */
const OPERATION_INSTRUCTIONS: Record<string, string> = {
  improve_clarity: "Rewrite so each outcome is clear and unambiguous, without changing what the learner will achieve.",
  make_specific: "Rewrite so each outcome names a specific, concrete capability instead of a vague one.",
  make_measurable: "Rewrite so each outcome states an observable, assessable result using a measurable action verb.",
  suggest_additional: "Keep every existing outcome exactly as written and ADD new outcomes that fill genuine gaps for this audience.",
  remove_overlap: "Merge or remove outcomes that substantially overlap, keeping the strongest wording.",
  custom: "Apply the course author's custom instruction below.",
};

const STAGE_INSTRUCTIONS = `
Your task: revise the course's learning outcomes below according to the requested operation.
Requirements:
- Reply with the COMPLETE resulting list of outcomes in "outcomes" (one plain-text sentence each, no numbering, no markdown).
- When the scope is a single outcome, change ONLY that outcome and return every other outcome byte-for-byte unchanged.
- Never include commentary inside outcomes; put a short explanation (optional) in "rationale".
`.trim();

export function buildLearningOutcomesPrompt(input: GenerationInput): StagePrompt {
  const s = getStageInput(input.payload);
  const operation = asString(s.operation) ?? "custom";
  const scope = asRecord(s.scope);
  const scopeText = scope && scope.kind === "one" && typeof scope.index === "number" ? `Only outcome number ${scope.index + 1}.` : "The whole list.";
  const outcomes = Array.isArray(s.outcomes) ? (s.outcomes as unknown[]).map((o, i) => `${i + 1}. ${String(o)}`).join("\n") : "";
  const user = joinSections(
    "# Learning outcomes revision",
    section("Requested operation", OPERATION_INSTRUCTIONS[operation] ?? OPERATION_INSTRUCTIONS.custom),
    section("Scope", scopeText),
    section("Custom instruction", asString(s.instructions)),
    section("Current learning outcomes", outcomes),
    jsonSection("Course brief (context only)", asRecord(s.canonicalBriefContent)),
  );
  return { system: withBaseSystemPrompt(STAGE_INSTRUCTIONS), user };
}
