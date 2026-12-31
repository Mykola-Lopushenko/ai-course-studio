import { describe, expect, it } from "vitest";
import { healthResponseSchema } from "../src/schemas/health";
import { courseSummarySchema } from "../src/schemas/course";
import { generationJobSchema } from "../src/schemas/generation";

describe("healthResponseSchema", () => {
  it("accepts a well-formed health payload", () => {
    const result = healthResponseSchema.safeParse({
      status: "ok",
      service: "ai-agent-course-builder-backend",
      timestamp: new Date().toISOString(),
      database: "connected",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an invalid database field", () => {
    const result = healthResponseSchema.safeParse({
      status: "ok",
      service: "ai-agent-course-builder-backend",
      timestamp: new Date().toISOString(),
      database: "definitely-not-a-valid-state",
    });
    expect(result.success).toBe(false);
  });
});

describe("courseSummarySchema", () => {
  it("rejects an empty title", () => {
    const result = courseSummarySchema.safeParse({
      id: "abc",
      title: "",
      status: "draft",
      createdAt: new Date().toISOString(),
    });
    expect(result.success).toBe(false);
  });
});


describe("generationJobSchema (design decision 8: actualCreditsUsed)", () => {
  const baseJob = {
    id: "job-1",
    courseId: "course-1",
    userId: "user-1",
    stage: "outline",
    status: "succeeded" as const,
    quoteId: "quote-1",
    idempotencyKey: "key-1",
    attempt: 1,
    errorCode: null,
    errorMessage: null,
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  };

  it("accepts a non-negative integer actualCreditsUsed (a succeeded, reconciled job)", () => {
    const result = generationJobSchema.safeParse({ ...baseJob, actualCreditsUsed: 80 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.actualCreditsUsed).toBe(80);
    }
  });

  it("accepts null actualCreditsUsed (a job that has not yet succeeded/reconciled)", () => {
    const result = generationJobSchema.safeParse({ ...baseJob, actualCreditsUsed: null });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.actualCreditsUsed).toBeNull();
    }
  });

  it("rejects a negative actualCreditsUsed", () => {
    const result = generationJobSchema.safeParse({ ...baseJob, actualCreditsUsed: -1 });
    expect(result.success).toBe(false);
  });

  it("rejects a missing actualCreditsUsed field entirely", () => {
    const { actualCreditsUsed: _omit, ...withoutField } = { ...baseJob, actualCreditsUsed: null };
    const result = generationJobSchema.safeParse(withoutField);
    expect(result.success).toBe(false);
  });
});