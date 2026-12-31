import { sha256Hex } from "../reviewItems";
import { validateSlidePlans, type PlanValidationResult } from "../slidePlanValidator";
import type { ApprovedScriptInput } from "../sourceSpanResolver";
import type { Slide } from "@ai-course-builder/shared";
import { PlannerCallLimitError, type OfflineClaudeAdapter } from "./offlineClaudeAdapter";
import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";
import { buildRepairPrompt, type SlidePlanPrompt } from "./slidePlanPrompt";
import { assembleSlidePlans, type SourceMapEntry } from "./slidePlanAssembler";
import { parseClaudeDraft, type SlidePlanDraft } from "./slidePlanDraftSchema";
import { scriptFingerprint, type SentenceIndex } from "./sentenceIndexer";

/**
 * Pre-15C Milestone P3A (OFFLINE). Runs: plan -> parse -> assemble -> REAL P1 validation, with at most ONE targeted
 * repair that is revalidated in full. Never a third attempt, never an approval, never a changed script.
 *
 * FAIL (and any parse/assembly failure) is repairable once; INCONCLUSIVE is not (it is an application/script condition,
 * not something a model can fix).
 */
export type PlanningStatus =
  | "PLAN_READY"
  | "STOPPED_INVALID_DRAFT"
  | "STOPPED_P1_FAIL"
  | "STOPPED_AFTER_REPAIR"
  | "STOPPED_INCONCLUSIVE"
  | "STOPPED_REPAIR_UNAVAILABLE"
  | "STOPPED_CALL_LIMIT";

export interface PlanAttempt {
  kind: "plan" | "repair";
  /** Where the attempt ended: parse | assemble | validate | accepted. */
  endedAt: "parse" | "assemble" | "validate" | "accepted";
  diagnostics: PlannerDiagnostic[];
  validationState: PlanValidationResult["state"] | null;
  rawResponseSha256: string;
}

export interface AcceptedPlan {
  draft: SlidePlanDraft;
  rawText: string;
  slides: Slide[];
  sourceMap: SourceMapEntry[];
  validation: PlanValidationResult;
}

export interface PlanningOutcome {
  status: PlanningStatus;
  attempts: PlanAttempt[];
  adapterCalls: number;
  paidCalls: 0;
  networkCalls: 0;
  accepted: AcceptedPlan | null;
  scriptFingerprintBefore: string;
  scriptFingerprintAfter: string;
  /** Raw responses, in order, for the artifact bundle. */
  rawResponses: string[];
}

const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v);
  }
  return o;
};

type AttemptResult =
  | { ok: true; attempt: PlanAttempt; accepted: AcceptedPlan }
  | { ok: false; attempt: PlanAttempt; repairable: boolean };

function evaluateResponse(
  kind: "plan" | "repair",
  rawText: string,
  script: ApprovedScriptInput,
  index: SentenceIndex,
): AttemptResult {
  const sha = sha256Hex(rawText);
  const parsed = parseClaudeDraft(rawText);
  if (!parsed.ok)
    return {
      ok: false,
      repairable: true,
      attempt: {
        kind,
        endedAt: "parse",
        diagnostics: parsed.diagnostics,
        validationState: null,
        rawResponseSha256: sha,
      },
    };
  const assembled = assembleSlidePlans({ script, index, draft: parsed.draft });
  if (!assembled.ok)
    return {
      ok: false,
      repairable: true,
      attempt: {
        kind,
        endedAt: "assemble",
        diagnostics: assembled.diagnostics,
        validationState: null,
        rawResponseSha256: sha,
      },
    };
  // The REAL P1 validator, recomputed here from the assembled slides and the canonical script.
  const validation = validateSlidePlans(assembled.slides, script);
  if (validation.state === "FAIL" || validation.state === "INCONCLUSIVE") {
    const diagnostics = validation.items
      .filter((i) => i.state === "FAIL" || i.state === "INCONCLUSIVE")
      .map((i) =>
        blocking(
          validation.state === "FAIL" ? "p1-fail" : "p1-inconclusive",
          [i.slideId, i.elementId].filter(Boolean).join("/") || "deck",
          `${i.layer}/${i.check}: ${i.message}`,
        ),
      );
    return {
      ok: false,
      repairable: validation.state === "FAIL",
      attempt: {
        kind,
        endedAt: "validate",
        diagnostics,
        validationState: validation.state,
        rawResponseSha256: sha,
      },
    };
  }
  return {
    ok: true,
    attempt: {
      kind,
      endedAt: "accepted",
      diagnostics: [],
      validationState: validation.state,
      rawResponseSha256: sha,
    },
    accepted: {
      draft: parsed.draft,
      rawText,
      slides: assembled.slides,
      sourceMap: assembled.sourceMap,
      validation,
    },
  };
}

export async function planOffline(input: {
  script: ApprovedScriptInput;
  index: SentenceIndex;
  prompt: SlidePlanPrompt;
  adapter: OfflineClaudeAdapter;
  /** Default true. When false no repair request is ever made. */
  allowRepair?: boolean;
}): Promise<PlanningOutcome> {
  // The planner works on a frozen copy: nothing it triggers can alter the approved script.
  const script = deepFreeze(structuredClone(input.script));
  const before = scriptFingerprint(script);
  const attempts: PlanAttempt[] = [];
  const rawResponses: string[] = [];
  const finish = (status: PlanningStatus, accepted: AcceptedPlan | null): PlanningOutcome => ({
    status,
    attempts,
    adapterCalls: input.adapter.callCount(),
    paidCalls: 0,
    networkCalls: 0,
    accepted,
    scriptFingerprintBefore: before,
    scriptFingerprintAfter: scriptFingerprint(script),
    rawResponses,
  });

  let first;
  try {
    first = await input.adapter.call({
      kind: "plan",
      system: input.prompt.system,
      user: input.prompt.user,
    });
  } catch (e) {
    if (e instanceof PlannerCallLimitError) return finish("STOPPED_CALL_LIMIT", null);
    throw e;
  }
  if (!first) return finish("STOPPED_INVALID_DRAFT", null);
  rawResponses.push(first.rawText);
  const r1 = evaluateResponse("plan", first.rawText, script, input.index);
  attempts.push(r1.attempt);
  if (r1.ok) return finish("PLAN_READY", r1.accepted);
  if (!r1.repairable) return finish("STOPPED_INCONCLUSIVE", null);
  if (input.allowRepair === false)
    return finish(
      r1.attempt.endedAt === "validate" ? "STOPPED_P1_FAIL" : "STOPPED_INVALID_DRAFT",
      null,
    );

  // Exactly one targeted repair, revalidated as a whole plan.
  const repairPrompt = buildRepairPrompt({
    base: input.prompt,
    previousDraftText: first.rawText,
    failures: r1.attempt.diagnostics.map((d) => ({
      code: d.code,
      path: d.path,
      message: d.message,
    })),
  });
  let second;
  try {
    second = await input.adapter.call({
      kind: "repair",
      system: repairPrompt.system,
      user: repairPrompt.user,
    });
  } catch (e) {
    if (e instanceof PlannerCallLimitError) return finish("STOPPED_CALL_LIMIT", null);
    throw e;
  }
  if (!second) {
    attempts.push({
      kind: "repair",
      endedAt: "parse",
      diagnostics: [blocking("repair-unavailable", "repair", "no repair response is available")],
      validationState: null,
      rawResponseSha256: sha256Hex(""),
    });
    return finish("STOPPED_REPAIR_UNAVAILABLE", null);
  }
  rawResponses.push(second.rawText);
  const r2 = evaluateResponse("repair", second.rawText, script, input.index);
  attempts.push(r2.attempt);
  if (scriptFingerprint(script) !== before) {
    attempts[attempts.length - 1]?.diagnostics.push(
      blocking("script-changed", "script", "the approved script changed during planning"),
    );
    return finish("STOPPED_AFTER_REPAIR", null);
  }
  if (r2.ok) return finish("PLAN_READY", r2.accepted);
  return finish("STOPPED_AFTER_REPAIR", null);
}
