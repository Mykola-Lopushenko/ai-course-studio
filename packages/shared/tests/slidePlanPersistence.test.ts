import { describe, expect, it } from "vitest";
import {
  slideCoreSchema,
  slideDeckAiOutputSchema,
  slidePlanArtifactMetaSchema,
  slidePlanRenderModeSchema,
  slidePlanRenderRequestSchema,
  slidePlanReviewDecisionSubmissionSchema,
  slidePlanReviewItemReadModelSchema,
  slidePlanReviewStatusSchema,
  slidePlanVersionMetaSchema,
} from "../src";

const fp = "a".repeat(64);
const submission = () => ({
  reviewItemId: "rv:s1:relation:a",
  fingerprint: fp,
  decision: "approved",
  clientRequestId: "req-1",
});
const reviewItem = () => ({
  id: "rv:s1:relation:a",
  slideId: "s1",
  elementIds: ["a"],
  relationIds: [],
  category: "relation",
  severity: "medium",
  visibleContent: "x",
  sourceQuotes: [],
  reason: "r",
  suggestedAction: "check",
  fingerprint: fp,
  signals: [],
  resolution: "open",
});
const versionMeta = () => ({
  id: "pv1",
  scriptVersionId: "sv1",
  planVersion: "2.0",
  planFingerprint: fp,
  validationState: "NEEDS_HUMAN_REVIEW",
  reviewStatus: "PENDING_REVIEW",
  createdAt: "2026-01-01T00:00:00.000Z",
  generationJobId: null,
});

describe("review decision submission (client request)", () => {
  it("accepts only item id, fingerprint (concurrency token), verdict and an idempotency key", () => {
    expect(slidePlanReviewDecisionSubmissionSchema.safeParse(submission()).success).toBe(true);
    expect(
      slidePlanReviewDecisionSubmissionSchema.safeParse({ ...submission(), decision: "rejected" })
        .success,
    ).toBe(true);
  });
  it("requires a trimmed, non-empty clientRequestId of at most 128 characters", () => {
    const parse = (v: unknown) =>
      slidePlanReviewDecisionSubmissionSchema.safeParse({ ...submission(), clientRequestId: v });
    expect(parse("a").success).toBe(true);
    expect(parse("x".repeat(128)).success).toBe(true);
    const padded = parse("  req-9  ");
    expect(padded.success && padded.data.clientRequestId).toBe("req-9");
    expect(parse("").success).toBe(false);
    expect(parse("   ").success).toBe(false);
    expect(parse("x".repeat(129)).success).toBe(false);
    expect(parse(42).success).toBe(false);
    expect(parse(undefined).success).toBe(false);
    const { clientRequestId: _omit, ...missing } = submission();
    void _omit;
    expect(slidePlanReviewDecisionSubmissionSchema.safeParse(missing).success).toBe(false);
  });
  it("rejects a client-supplied revision, authoritative fingerprint or snapshot field", () => {
    for (const k of ["revision", "itemFingerprint", "planFingerprint", "slidePlanVersionId"])
      expect(
        slidePlanReviewDecisionSubmissionSchema.safeParse({ ...submission(), [k]: "x" }).success,
      ).toBe(false);
  });
  it("rejects client-supplied reviewer identity", () => {
    for (const k of ["reviewerId", "userId", "reviewer"])
      expect(
        slidePlanReviewDecisionSubmissionSchema.safeParse({ ...submission(), [k]: "u1" }).success,
      ).toBe(false);
  });
  it("rejects client-supplied timestamps and script version", () => {
    for (const k of ["decidedAt", "createdAt", "scriptVersionId"])
      expect(
        slidePlanReviewDecisionSubmissionSchema.safeParse({
          ...submission(),
          [k]: "2026-01-01T00:00:00.000Z",
        }).success,
      ).toBe(false);
  });
  it("rejects client-supplied approval status and flags", () => {
    for (const k of ["status", "reviewStatus", "humanApprovalEstablished", "strictRenderAllowed"])
      expect(
        slidePlanReviewDecisionSubmissionSchema.safeParse({ ...submission(), [k]: true }).success,
      ).toBe(false);
  });
  it("rejects malformed fingerprints and unknown verdicts", () => {
    expect(
      slidePlanReviewDecisionSubmissionSchema.safeParse({ ...submission(), fingerprint: "xyz" })
        .success,
    ).toBe(false);
    expect(
      slidePlanReviewDecisionSubmissionSchema.safeParse({ ...submission(), decision: "pending" })
        .success,
    ).toBe(false);
  });
});

describe("render request (client request)", () => {
  it("carries only the mode", () => {
    expect(slidePlanRenderRequestSchema.safeParse({ mode: "evaluation" }).success).toBe(true);
    expect(slidePlanRenderRequestSchema.safeParse({ mode: "strict" }).success).toBe(true);
    expect(slidePlanRenderRequestSchema.safeParse({ mode: "draft" }).success).toBe(false);
    expect(slidePlanRenderModeSchema.options).toEqual(["evaluation", "strict"]);
  });
  it("rejects approval flags", () => {
    for (const k of ["humanApprovalEstablished", "strictRenderAllowed", "approved"])
      expect(slidePlanRenderRequestSchema.safeParse({ mode: "strict", [k]: true }).success).toBe(
        false,
      );
  });
});

describe("server read models", () => {
  it("plan version meta is bound to a script version and plan version 2.0", () => {
    expect(slidePlanVersionMetaSchema.safeParse(versionMeta()).success).toBe(true);
    const { scriptVersionId: _s, ...noScript } = versionMeta();
    void _s;
    expect(slidePlanVersionMetaSchema.safeParse(noScript).success).toBe(false);
    expect(
      slidePlanVersionMetaSchema.safeParse({ ...versionMeta(), planVersion: "1.0" }).success,
    ).toBe(false);
    expect(slidePlanVersionMetaSchema.safeParse({ ...versionMeta(), extra: 1 }).success).toBe(
      false,
    );
  });
  it("A4-M1-D1: carries the generating job id, or an explicit null, and nothing else in its place", () => {
    expect(
      slidePlanVersionMetaSchema.safeParse({ ...versionMeta(), generationJobId: "job-1" }).success,
    ).toBe(true);
    expect(slidePlanVersionMetaSchema.safeParse(versionMeta()).success).toBe(true); // explicit null
    const { generationJobId: _g, ...omitted } = versionMeta();
    void _g;
    expect(slidePlanVersionMetaSchema.safeParse(omitted).success).toBe(false); // never silently absent
    for (const bad of ["", 7, undefined])
      expect(
        slidePlanVersionMetaSchema.safeParse({ ...versionMeta(), generationJobId: bad }).success,
      ).toBe(false);
  });
  it("review status mirrors the evaluator statuses", () => {
    expect(slidePlanReviewStatusSchema.options).toEqual([
      "BLOCKED_FAIL",
      "BLOCKED_INCONCLUSIVE",
      "BLOCKED_INCONSISTENT",
      "PENDING_REVIEW",
      "APPROVED",
    ]);
  });
  it("review item read model reuses the canonical item and adds a resolution", () => {
    expect(slidePlanReviewItemReadModelSchema.safeParse(reviewItem()).success).toBe(true);
    expect(
      slidePlanReviewItemReadModelSchema.safeParse({ ...reviewItem(), resolution: "maybe" })
        .success,
    ).toBe(false);
    expect(
      slidePlanReviewItemReadModelSchema.safeParse({ ...reviewItem(), reviewerId: "u" }).success,
    ).toBe(false);
  });
  it("an evaluation artifact can never claim approval", () => {
    const art = {
      planVersionId: "pv1",
      artifactId: "a1",
      mode: "evaluation",
      rendererVersion: "p2-experimental-1",
      approvalEstablished: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    expect(slidePlanArtifactMetaSchema.safeParse(art).success).toBe(true);
    expect(
      slidePlanArtifactMetaSchema.safeParse({ ...art, approvalEstablished: true }).success,
    ).toBe(false);
    expect(
      slidePlanArtifactMetaSchema.safeParse({ ...art, mode: "strict", approvalEstablished: true })
        .success,
    ).toBe(true);
  });
});

describe("v1 compatibility is untouched", () => {
  it("slideCoreSchema still has no plan or persistence fields", () => {
    expect(Object.keys(slideCoreSchema.shape).sort()).toEqual(
      [
        "bullets",
        "id",
        "layout",
        "mapping",
        "notes",
        "order",
        "subtitle",
        "title",
        "visual",
      ].sort(),
    );
  });
  it("the v1 Claude output schema has no planVersion or plan", () => {
    const text = JSON.stringify(Object.keys(slideDeckAiOutputSchema.shape.slides.element.shape));
    expect(text).not.toMatch(/plan/i);
  });
});
