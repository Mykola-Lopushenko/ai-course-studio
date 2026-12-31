import { z } from "zod";
import { canonicalBriefStatusSchema } from "./canonicalBrief";

// Task 3B. ResearchRun/Claim reuse the same StageStatus-derived wire enum
// as CanonicalBriefVersion (see that file's doc comment).
export const researchRunStatusSchema = canonicalBriefStatusSchema;
export type ResearchRunStatus = z.infer<typeof researchRunStatusSchema>;

export const claimTypeSchema = z.enum(["fact", "inference"]);
export type ClaimType = z.infer<typeof claimTypeSchema>;

export const claimReviewStatusSchema = z.enum(["pending", "adopted", "ignored"]);
export type ClaimReviewStatus = z.infer<typeof claimReviewStatusSchema>;

export const sourceSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string().nullable(),
  publisher: z.string().nullable(),
  publishedAt: z.string().datetime().nullable(),
  retrievedAt: z.string().datetime(),
});
export type ResearchSource = z.infer<typeof sourceSchema>;

export const citationSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  excerpt: z.string().nullable(),
  locator: z.string().nullable(),
  source: sourceSchema,
});
export type Citation = z.infer<typeof citationSchema>;

export const claimSchema = z.object({
  id: z.string(),
  text: z.string(),
  type: claimTypeSchema,
  confidence: z.string().nullable(),
  reviewStatus: claimReviewStatusSchema,
  citations: z.array(citationSchema),
});
export type Claim = z.infer<typeof claimSchema>;

export const researchRunSchema = z.object({
  id: z.string(),
  courseId: z.string(),
  version: z.number().int().positive(),
  canonicalBriefVersionId: z.string().nullable(),
  scopeJson: z.record(z.unknown()).nullable(),
  status: researchRunStatusSchema,
  createdAt: z.string().datetime(),
  claims: z.array(claimSchema),
});
export type ResearchRun = z.infer<typeof researchRunSchema>;

/**
 * Phase 2 structured-output shape an AI provider (mock or a real adapter)
 * must return for the "research" stage - same "validate AI output before
 * saving" convention as script.ts/slide.ts. Derived from mockProvider.ts's
 * buildResearchOutput(): a flat list of sources (each with a stable `key`
 * the provider invents for this response, referenced by claims'
 * `citationSourceKeys`) and a flat list of claims. This is deliberately
 * NOT the same shape as researchRunSchema/claimSchema/sourceSchema above -
 * those describe the *persisted* Citation/Source rows after
 * research.service.ts's stage handler resolves `citationSourceKeys` into
 * real foreign keys; this schema describes the provider's raw response,
 * before that resolution happens.
 */
export const researchAiOutputSourceSchema = z.object({
  key: z.string().min(1),
  url: z.string().min(1),
  title: z.string().nullable().optional(),
  publisher: z.string().nullable().optional(),
});
export type ResearchAiOutputSource = z.infer<typeof researchAiOutputSourceSchema>;

export const researchAiOutputClaimSchema = z.object({
  text: z.string().min(1),
  type: claimTypeSchema,
  confidence: z.string().nullable().optional(),
  citationSourceKeys: z.array(z.string()),
});
export type ResearchAiOutputClaim = z.infer<typeof researchAiOutputClaimSchema>;

export const researchAiOutputSchema = z.object({
  sources: z.array(researchAiOutputSourceSchema),
  claims: z.array(researchAiOutputClaimSchema),
});
export type ResearchAiOutput = z.infer<typeof researchAiOutputSchema>;

export const startResearchInputSchema = z.object({
  scopeNote: z.string().max(2000).optional(),
});
export type StartResearchInput = z.infer<typeof startResearchInputSchema>;

export const decideClaimSchema = z.object({
  reviewStatus: z.enum(["adopted", "ignored"]),
});
export type DecideClaimInput = z.infer<typeof decideClaimSchema>;

export const adoptClaimsSchema = z.object({
  claimIds: z.array(z.string().min(1)).min(1),
});
export type AdoptClaimsInput = z.infer<typeof adoptClaimsSchema>;
