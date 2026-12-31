import { describe, expect, it, beforeEach, vi } from "vitest";

/**
 * Regression test for the approved Task 3B plan's final correction 2: stage-
 * specific output persistence, successful credit reconciliation, and the
 * job's terminal SUCCEEDED state are one transactional success boundary. If
 * a stage-specific persistence handler throws AFTER the provider already
 * succeeded, nothing from that attempt should be left committed:
 *  - no partial target artifact (here: no CanonicalBriefVersion row) exists,
 *  - the job is not left SUCCEEDED,
 *  - credits are reconciled via the failure/release path, not the
 *    success/charge path.
 *
 * handleBriefAnalysisSuccess is mocked to throw specifically so this test
 * exercises generation.worker.ts's actual transaction/rollback wiring
 * (generation.stageHandlers.ts's real dispatch table, the real
 * prisma.$transaction, the real outer catch block) rather than re-testing
 * canonicalBrief.service.ts's own logic, which canonicalBrief.test.ts
 * already covers.
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

vi.mock("../src/modules/canonicalBrief/canonicalBrief.service", async () => {
  const actual = await vi.importActual<typeof import("../src/modules/canonicalBrief/canonicalBrief.service")>(
    "../src/modules/canonicalBrief/canonicalBrief.service",
  );
  return {
    ...actual,
    handleBriefAnalysisSuccess: vi.fn(async () => {
      throw new Error("simulated stage-handler failure after provider success");
    }),
  };
});

const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { createGenerationQuote, createGenerationJob } = await import("../src/modules/generation/generation.service");
const { claimNextJob, runClaimedJob } = await import("../src/modules/generation/generation.worker");

function seedOwnedCourse(workspaceId: string, courseId: string) {
  const now = new Date();
  db.courses.push({
    id: courseId,
    workspaceId,
    title: "Worker Rollback Test Course",
    status: "DRAFT",
    language: "en",
    format: null,
    currentStage: null,
    description: null,
    targetAudience: null,
    estimatedLengthHours: null,
    destinationPlatform: null,
    intakeDraft: null,
    intakeCompletedAt: null,
    approvedStrategyVersionId: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  db.courseBriefVersions.push({
    id: `cbv-basis-${courseId}`,
    courseId,
    version: 1,
    dataJson: { audience: "beginners" },
    submittedAt: now,
  });
}

describe("Worker transactional success boundary (Task 3B, final correction 2)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("rolls back stage output, leaves the job non-SUCCEEDED, and releases credits via the failure path when the stage handler throws after provider success", async () => {
    const workspaceId = "ws-1";
    const courseId = "course-1";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);

    const quote = await createGenerationQuote(workspaceId, courseId, "brief_analysis");
    const job = await createGenerationJob(workspaceId, "user-1", courseId, {
      quoteId: quote.id,
      idempotencyKey: "attempt-1",
    });

    const balanceAfterReserve = await getBalance(workspaceId);
    expect(balanceAfterReserve.availableCredits).toBe(1000 - quote.estimatedCredits);
    expect(balanceAfterReserve.reservedCredits).toBe(quote.estimatedCredits);

    const claimed = await claimNextJob("worker-test");
    expect(claimed?.id).toBe(job.id);
    await runClaimedJob(claimed!);

    // (a) No partial target artifact: the mocked handler threw before ever
    // creating a CanonicalBriefVersion row.
    expect(db.canonicalBriefVersions).toHaveLength(0);

    // (b) The job is not left SUCCEEDED.
    const finishedJob = db.generationJobs.find((j) => j.id === job.id);
    expect(finishedJob?.status).not.toBe("SUCCEEDED");
    expect(finishedJob?.status).toBe("FAILED");
    expect(finishedJob?.targetType).toBeNull();
    expect(finishedJob?.targetId).toBeNull();

    // (c) Credits were reconciled via the failure/release path, not the
    // success/charge path: the full reservation is released back to
    // available, none of it is charged, and reservedCredits returns to 0.
    const finalBalance = await getBalance(workspaceId);
    expect(finalBalance.availableCredits).toBe(1000);
    expect(finalBalance.reservedCredits).toBe(0);

    const chargeEntry = db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "CHARGE");
    expect(chargeEntry).toBeUndefined();
    const releaseEntry = db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "RELEASE");
    expect(releaseEntry).toBeDefined();
    expect(releaseEntry?.amount).toBe(quote.estimatedCredits);
  });
});
