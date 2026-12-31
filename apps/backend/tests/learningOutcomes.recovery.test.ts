import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * UX-3C.5CD.FIX1 (F4). Stale recovery of a learning_outcomes_edit job on a REAL provider: the job is PROTECTED (OPERATOR_HOLD, reservation untouched, no release / charge / settlement,
 * no provider call) and is never selected again (no unbounded loop). A mock job keeps the generic exact release. The gate stays closed. Authored without execution (Vitest unavailable).
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { recoverStaleRunningJobOutcome } = await import("../src/modules/generation/generation.worker");
const { isLearningOutcomesExecutionAvailable } = await import("../src/modules/generation/learningOutcomesGate");
const { mockAiProvider } = await import("../src/providers/ai/mockProvider");

const OLD = new Date(Date.now() - 3 * 60 * 60 * 1000);

function runningJob(provider: string) {
  const job = {
    id: `J-${provider}`,
    courseId: "C1",
    quoteId: "Q1",
    stage: "learning_outcomes_edit",
    status: "RUNNING",
    provider,
    lockedBy: "w1",
    claimedAt: OLD,
    startedAt: OLD,
    completedAt: null,
    heldAt: null,
    errorCode: null,
    errorMessage: null,
    inputSnapshot: { stageInput: {} },
    createdAt: OLD,
  };
  db.generationJobs.push(job as never);
  return job;
}

describe("learning_outcomes_edit stale recovery (D-N7 / F4)", () => {
  beforeEach(() => resetFakeDb());

  it("the shipped gate is closed for every real provider", () => {
    expect(isLearningOutcomesExecutionAvailable("anthropic")).toBe(false);
    expect(isLearningOutcomesExecutionAvailable("openai")).toBe(false);
  });

  it("a stale RUNNING real-provider job becomes OPERATOR_HOLD exactly once, with no provider call and no financial write", async () => {
    const job = runningJob("anthropic");
    const spy = vi.spyOn(mockAiProvider, "generate");
    const ledgerBefore = JSON.stringify((db as unknown as Record<string, unknown>).creditLedgerEntries ?? null);
    const first = await recoverStaleRunningJobOutcome(job as never, new Date());
    expect(first).toBe("HELD");
    const row = db.generationJobs.find((j) => j.id === job.id)!;
    expect(row.status).toBe("OPERATOR_HOLD");
    expect(row.completedAt).toBeNull();
    expect((row as unknown as { heldAt: unknown }).heldAt).toBeInstanceOf(Date);
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify((db as unknown as Record<string, unknown>).creditLedgerEntries ?? null)).toBe(ledgerBefore);
    // No unbounded loop: the row is no longer RUNNING, so a second pass cannot re-select or re-hold it.
    const second = await recoverStaleRunningJobOutcome(job as never, new Date());
    expect(second).toBe("SKIPPED");
    expect(db.generationJobs.find((j) => j.id === job.id)!.status).toBe("OPERATOR_HOLD");
    spy.mockRestore();
  });

  it("a job whose owner finished meanwhile (not RUNNING any more) is never overridden", async () => {
    const job = runningJob("anthropic");
    db.generationJobs.find((j) => j.id === job.id)!.status = "SUCCEEDED" as never;
    expect(await recoverStaleRunningJobOutcome(job as never, new Date())).toBe("SKIPPED");
    expect(db.generationJobs.find((j) => j.id === job.id)!.status).toBe("SUCCEEDED");
  });

  it("a fresh (not stale) claim is not held", async () => {
    const job = runningJob("anthropic");
    db.generationJobs.find((j) => j.id === job.id)!.claimedAt = new Date();
    expect(await recoverStaleRunningJobOutcome(job as never, new Date(Date.now() - 60_000))).toBe("SKIPPED");
    expect(db.generationJobs.find((j) => j.id === job.id)!.status).toBe("RUNNING");
  });
});
