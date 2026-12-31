import { z } from "zod";
import { canonicalBriefStatusSchema } from "./canonicalBrief";

// Task 3B. Reuses the same StageStatus-derived wire enum (see
// canonicalBrief.ts's doc comment) - APPROVED and WAIVED both qualify a
// StrategyVersion as valid for downstream (Task 4) use; STALE does not.
export const strategyApprovalStatusSchema = canonicalBriefStatusSchema;
export type StrategyApprovalStatus = z.infer<typeof strategyApprovalStatusSchema>;

/**
 * Structured per-option content, kept as a documented shape
 * over Json (not enforced at the DB layer) so the mock provider and the
 * frontend agree on fields without a schema migration every time a field is
 * refined.
 */
export const strategyOptionContentSchema = z.object({
  targetLearner: z.string(),
  promise: z.string(),
  differentiator: z.string(),
  format: z.string(),
  duration: z.string(),
  depth: z.string(),
  pricingHypothesis: z.string().optional(),
  assumptions: z.array(z.string()).optional(),
  risks: z.array(z.string()).optional(),
});
export type StrategyOptionContent = z.infer<typeof strategyOptionContentSchema>;

export const strategyOptionSchema = z.object({
  id: z.string(),
  strategyVersionId: z.string(),
  label: z.string(),
  generatedContentJson: strategyOptionContentSchema,
  editedContentJson: strategyOptionContentSchema.nullable(),
  createdAt: z.string().datetime(),
});
export type StrategyOption = z.infer<typeof strategyOptionSchema>;

export const strategyVersionSchema = z.object({
  id: z.string(),
  courseId: z.string(),
  version: z.number().int().positive(),
  canonicalBriefVersionId: z.string(),
  researchRunId: z.string().nullable(),
  approvalStatus: strategyApprovalStatusSchema,
  selectedOptionId: z.string().nullable(),
  approvedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  options: z.array(strategyOptionSchema),
});
export type StrategyVersion = z.infer<typeof strategyVersionSchema>;

/**
 * Phase 2 structured-output shape an AI provider (mock or a real adapter)
 * must return for the "strategy" stage - same "validate AI output before
 * saving" convention as script.ts/slide.ts. Reuses
 * strategyOptionContentSchema (already the documented per-option shape
 * above) for `content` rather than duplicating it. Derived from
 * mockProvider.ts's buildStrategyOutput(): a flat list of {label, content}
 * pairs - no ids/timestamps, which are assigned server-side when
 * strategy.service.ts's stage handler persists each as a StrategyOption
 * row.
 */
export const strategyAiOutputOptionSchema = z.object({
  label: z.string().min(1),
  content: strategyOptionContentSchema,
});
export type StrategyAiOutputOption = z.infer<typeof strategyAiOutputOptionSchema>;

export const strategyAiOutputSchema = z.object({
  options: z.array(strategyAiOutputOptionSchema),
});
export type StrategyAiOutput = z.infer<typeof strategyAiOutputSchema>;

export const startStrategyInputSchema = z.object({
  researchRunId: z.string().optional(),
});
export type StartStrategyInput = z.infer<typeof startStrategyInputSchema>;

export const editStrategyOptionSchema = z.object({
  editedContentJson: strategyOptionContentSchema,
});
export type EditStrategyOptionInput = z.infer<typeof editStrategyOptionSchema>;

export const selectStrategyOptionSchema = z.object({
  optionId: z.string().min(1),
});
export type SelectStrategyOptionInput = z.infer<typeof selectStrategyOptionSchema>;
