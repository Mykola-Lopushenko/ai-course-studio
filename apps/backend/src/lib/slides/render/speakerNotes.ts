import type { SlidePlan } from "@ai-course-builder/shared";
import type { PlanValidationResult } from "../slidePlanValidator";
import { findSection, sectionText, type ApprovedScriptInput } from "../sourceSpanResolver";

/**
 * Pre-15C P2. Speaker notes are VERBATIM slices of the approved script, selected by the P1 narration spans that the
 * application's own validator resolved (never offsets from the plan). No generative model, no paraphrase, no transition
 * text. Multiple ranges are joined with a blank line, which is a separator, not narration.
 */
export interface ResolvedNotes {
  text: string;
  sourceSpans: { sectionId: string; startOffset: number; endOffset: number }[];
  /** True if any narration reference was declared `reuse: true`. */
  reused: boolean;
}

export function resolveSpeakerNotes(
  script: ApprovedScriptInput,
  validation: PlanValidationResult,
  slideId: string,
  plan: SlidePlan,
): ResolvedNotes | null {
  const declared = plan.narration ?? [];
  if (declared.length === 0) return null;
  const spans = validation.resolved[slideId]?.narration ?? [];
  // The validator pushes one resolved span per declared narration ref that resolved; a mismatch means incomplete data.
  if (spans.length !== declared.length) return null;
  const parts: string[] = [];
  const sourceSpans: ResolvedNotes["sourceSpans"] = [];
  for (const sp of spans) {
    if (sp.status !== "unique" || sp.startOffset === null || sp.endOffset === null) return null;
    const found = findSection(script, sp.sectionId);
    if (typeof found !== "object") return null;
    parts.push(sectionText(found.section).slice(sp.startOffset, sp.endOffset));
    sourceSpans.push({
      sectionId: sp.sectionId,
      startOffset: sp.startOffset,
      endOffset: sp.endOffset,
    });
  }
  return { text: parts.join("\n\n"), sourceSpans, reused: declared.some((d) => d.reuse === true) };
}
