import type { Prisma, GenerationJob as PrismaGenerationJob } from "@prisma/client";
import {
  LEARNING_OUTCOME_MAX_LENGTH,
  LEARNING_OUTCOMES_MAX_COUNT,
  LEARNING_OUTCOMES_EDIT_STAGE,
  hasUnresolvedOutcomesConflict,
  learningOutcomesAiOutputSchema,
  learningOutcomesEditRequestInputSchema,
  learningOutcomesProposalSchema,
  learningOutcomesSchema,
  outcomesEqual,
  readCanonicalOutcomes,
  type LearningOutcomesProposal,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { GenerationValidationError, type GenerationResult } from "../../providers/ai/types";
import { assertLearningOutcomesExecutionAvailable } from "../generation/learningOutcomesGate";
import { assertCanonicalIntakeBasisCurrent, assertNoActiveBriefAnalysis } from "./canonicalBrief.lifecycle";
import { outcomesSha256 } from "./canonicalBrief.seed";
import { readSeedProvenance } from "./canonicalBrief.service";

/**
 * UX-3C.5C/5D (checkpoint E). The AI Learning Outcomes stage (`learning_outcomes_edit`): a PROPOSAL-ONLY stage. A successful job writes a validated proposal onto the job's own
 * `resultPayloadJson` and nothing else: it never writes the Brief. The reviewer compares it, optionally edits it, and applies it through the ordinary NON-paid
 * `PUT /canonical-brief/outcomes` (revision-checked), then separately confirms the Brief.
 *
 * The quote and the job are bound to: course, base version id, base revision, the analysed Intake basis, the exact outcomes (SHA-256), the operation and the scope. The AI
 * operates on the SAVED draft content; the client never supplies the text being edited.
 *
 * Real-provider execution is fail-closed by learningOutcomesGate.ts (the provider-spend contract for generic stages is not yet approved).
 */

const CODE_NOT_EDITABLE = "LEARNING_OUTCOMES_BASE_NOT_EDITABLE";
const CODE_CHANGED = "LEARNING_OUTCOMES_BASE_CHANGED";

/**
 * Builds the frozen stage input of a quote. Reads the base version (course-scoped) and refuses anything that is not the editable source. The gate is evaluated here so a disabled
 * stage never even produces a quote row.
 */
export async function buildLearningOutcomesInputSnapshot(courseId: string, clientInput: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
  assertLearningOutcomesExecutionAvailable();
  const parsed = learningOutcomesEditRequestInputSchema.safeParse(clientInput ?? {});
  if (!parsed.success) {
    throw new HttpError(400, `Invalid learning outcomes request: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  const input = parsed.data;
  const base = (await prisma.canonicalBriefVersion.findUnique({ where: { id: input.baseVersionId } }));
  if (!base || base.courseId !== courseId) throw new HttpError(404, "Canonical brief version not found");
  const outcomes = readCanonicalOutcomes(base.contentJson);
  if (!outcomes) throw new CodedHttpError(409, CODE_NOT_EDITABLE, "The saved draft has no readable learning outcomes to edit.");
  // FIX1 (F10): the 50 / 2000-character limits are NEW product limits for new input and AI requests. Existing content is never truncated or rewritten and stays readable and
  // confirmable; it simply cannot be SENT to the AI until the user has shortened it, with a precise message (never a silent cut).
  if (outcomes.length > LEARNING_OUTCOMES_MAX_COUNT || outcomes.some((o) => o.length > LEARNING_OUTCOME_MAX_LENGTH)) {
    throw new CodedHttpError(
      409,
      "LEARNING_OUTCOMES_OVER_LIMIT",
      `AI suggestions need at most ${LEARNING_OUTCOMES_MAX_COUNT} outcomes of ${LEARNING_OUTCOME_MAX_LENGTH} characters each. Shorten the saved outcomes first; nothing was changed.`,
    );
  }
  if (input.scope.kind === "one" && input.scope.index >= outcomes.length) {
    throw new HttpError(400, "That learning outcome does not exist in the saved draft. Save your changes first.");
  }
  return {
    baseVersionId: base.id,
    baseRevision: input.baseRevision,
    analysedBasisId: base.basisBriefVersionId,
    inputSha256: outcomesSha256(outcomes),
    operation: input.operation,
    scope: input.scope,
    instructions: input.instructions ?? null,
    outcomes,
    // Context only (audience / goals / style); never edited by this stage.
    canonicalBriefContent: base.contentJson,
  };
}

interface FrozenInput {
  baseVersionId: string;
  baseRevision: number;
  analysedBasisId: string;
  inputSha256: string;
}

function frozenOf(quote: { costDriversJson: Prisma.JsonValue | null }): FrozenInput | null {
  const s = (quote.costDriversJson as { stageInput?: Partial<FrozenInput> } | null)?.stageInput;
  if (!s || typeof s.baseVersionId !== "string" || typeof s.baseRevision !== "number" || typeof s.analysedBasisId !== "string" || typeof s.inputSha256 !== "string") return null;
  return s as FrozenInput;
}

/**
 * Creation guard (quote AND job acceptance, under the Course lock, before any reservation). The frozen base must still be the editable source, at the same revision, holding the
 * same outcomes; nothing may be pending (analysis, publication, unresolved conflict); the Intake basis must be current. Missing evidence fails closed.
 */
export async function assertLearningOutcomesBaseCurrent(
  tx: Prisma.TransactionClient,
  courseId: string,
  course: Parameters<typeof assertCanonicalIntakeBasisCurrent>[1],
  quote: { stage: string; costDriversJson: Prisma.JsonValue | null },
): Promise<void> {
  if (quote.stage !== LEARNING_OUTCOMES_EDIT_STAGE) return;
  assertLearningOutcomesExecutionAvailable();
  const frozen = frozenOf(quote);
  const changed = () => new CodedHttpError(409, CODE_CHANGED, "The outcomes changed since this estimate was prepared. Save your draft and request a new estimate.");
  if (!frozen) throw changed();
  const base = (await tx.canonicalBriefVersion.findUnique({ where: { id: frozen.baseVersionId } }));
  if (!base || base.courseId !== courseId) throw changed();
  if (base.revision !== frozen.baseRevision) throw changed();
  const currentOutcomes = readCanonicalOutcomes(base.contentJson);
  if (!currentOutcomes || outcomesSha256(currentOutcomes) !== frozen.inputSha256) throw changed();
  if (base.basisBriefVersionId !== frozen.analysedBasisId) throw changed();

  // The base must be the editable source: the active draft, or the current confirmed version when no newer draft exists.
  const newest = await tx.canonicalBriefVersion.findFirst({ where: { courseId, discardedAt: null }, orderBy: { version: "desc" } });
  if (!newest || newest.id !== base.id || (base.status !== "IN_REVIEW" && base.status !== "APPROVED" && base.status !== "WAIVED")) {
    throw new CodedHttpError(409, CODE_NOT_EDITABLE, "These outcomes can no longer be edited with AI because a newer version of the brief exists.");
  }
  if (hasUnresolvedOutcomesConflict(readSeedProvenance(base))) {
    throw new CodedHttpError(409, "OUTCOMES_CONFLICT_UNRESOLVED", "Resolve the Learning Outcomes conflict before using AI suggestions.");
  }
  await assertNoActiveBriefAnalysis(tx, courseId);
  await assertCanonicalIntakeBasisCurrent(tx, course, base);
}

/**
 * Pure result validation + proposal construction (the stage's `stageResultPayloadBuilders` entry). A provider answer that is not the strict `{outcomes, rationale?}` shape, that
 * changes outcomes outside a single-outcome scope, or that is identical to the original, is a generation failure (never a stored proposal).
 */
export function buildLearningOutcomesResultPayload(job: PrismaGenerationJob, result: GenerationResult): Record<string, unknown> {
  const parsed = learningOutcomesAiOutputSchema.safeParse(result.output);
  if (!parsed.success) {
    throw new GenerationValidationError(`learning_outcomes_edit provider output failed validation: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  const stageInput = (job.inputSnapshot as { stageInput?: Record<string, unknown> } | null)?.stageInput ?? {};
  const originalParsed = learningOutcomesSchema.safeParse(stageInput.outcomes);
  if (!originalParsed.success) throw new Error("learning_outcomes_edit job is missing its frozen outcomes");
  const original = originalParsed.data;
  const scope = stageInput.scope as { kind: "all" } | { kind: "one"; index: number } | undefined;
  const operation = stageInput.operation as LearningOutcomesProposal["operation"] | undefined;
  if (!scope || !operation || typeof stageInput.baseVersionId !== "string" || typeof stageInput.baseRevision !== "number" || typeof stageInput.analysedBasisId !== "string" || typeof stageInput.inputSha256 !== "string") {
    throw new Error("learning_outcomes_edit job is missing its frozen base evidence");
  }
  if (outcomesSha256(original) !== stageInput.inputSha256) throw new Error("learning_outcomes_edit job's frozen outcomes do not match their fingerprint");
  let proposed = parsed.data.outcomes;
  if (scope.kind === "one") {
    // Exactly one outcome may change; the answer is the complete list, so every other entry must be byte-identical.
    const unchangedElsewhere = proposed.length === original.length && proposed.every((o, i) => i === scope.index || o === original[i]);
    if (!unchangedElsewhere) throw new GenerationValidationError("learning_outcomes_edit changed outcomes outside the requested one");
  }
  if (outcomesEqual(proposed, original)) throw new GenerationValidationError("learning_outcomes_edit proposed no change");
  proposed = [...proposed];
  const proposal: LearningOutcomesProposal = {
    v: 1,
    baseVersionId: stageInput.baseVersionId,
    baseRevision: stageInput.baseRevision,
    analysedBasisId: stageInput.analysedBasisId,
    inputSha256: stageInput.inputSha256,
    operation,
    scope,
    originalOutcomes: original,
    proposedOutcomes: proposed,
    rationale: parsed.data.rationale ?? null,
  };
  return learningOutcomesProposalSchema.parse(proposal);
}

/** Wire derivation: `null` for every other stage and for any stored payload that no longer parses (a read path never 500s). */
export function toWireLearningOutcomesProposal(job: Pick<PrismaGenerationJob, "stage" | "resultPayloadJson">): LearningOutcomesProposal | null {
  if (job.stage !== LEARNING_OUTCOMES_EDIT_STAGE || !job.resultPayloadJson) return null;
  const parsed = learningOutcomesProposalSchema.safeParse(job.resultPayloadJson);
  return parsed.success ? parsed.data : null;
}
