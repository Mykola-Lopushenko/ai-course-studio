import { describe, expect, it, beforeEach, vi } from "vitest";

/**
 * AUDIT FINDING #1 ("stale/stuck RUNNING generation jobs"): regression
 * coverage for generation.worker.ts's recoverStaleRunningJobs/
 * recoverStaleRunningJob and the ownership-guarded completion paths in
 * runClaimedJob. Uses the same fake-prisma/direct-service-call harness as
 * generation.worker.stageHandlers.test.ts (seedOwnedCourse +
 * createGenerationQuote/createGenerationJob called directly, no HTTP layer),
 * including that file's exact "brief_analysis" stage + CourseBriefVersion
 * basis fixture, rather than inventing a stage estimateCreditsForStage
 * doesn't know about.
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { createGenerationQuote, createGenerationJob } = await import("../src/modules/generation/generation.service");
const { claimNextJob, runClaimedJob, recoverStaleRunningJobs, recoverStaleRunningJob, WORKER_ABANDONED_ERROR_CODE } =
  await import("../src/modules/generation/generation.worker");

const STAGE = "brief_analysis";
const STALE_TIMEOUT_MS = 600_000; // matches env.ts's GENERATION_JOB_STALE_TIMEOUT_MS default

function seedOwnedCourse(workspaceId: string, courseId: string) {
  const now = new Date();
  db.courses.push({
    id: courseId,
    workspaceId,
    title: "Stale Recovery Test Course",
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
    approvedOutlineVersionId: null,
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

/** Creates a quote + job for the "brief_analysis" stage and claims it, returning the now-RUNNING job row + its quote. */
async function seedRunningJob(workspaceId: string, courseId: string, idempotencyKey: string) {
  const quote = await createGenerationQuote(workspaceId, courseId, STAGE);
  const job = await createGenerationJob(workspaceId, "user-1", courseId, { quoteId: quote.id, idempotencyKey });
  const claimed = await claimNextJob(`worker-${idempotencyKey}`);
  if (!claimed || claimed.id !== job.id) throw new Error("expected to claim the job we just created");
  return { quote, claimed };
}

/** Backdates a RUNNING job's claimedAt directly on the fake DB row. */
function backdateClaimedAt(jobId: string, msAgo: number) {
  const row = db.generationJobs.find((j) => j.id === jobId);
  if (!row) throw new Error(`job ${jobId} not found`);
  row.claimedAt = new Date(Date.now() - msAgo);
}

describe("Stale RUNNING job recovery (AUDIT FINDING #1)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("1: an old RUNNING job (claimedAt past the stale timeout) is recovered to terminal FAILED with a machine-readable error code", async () => {
    const workspaceId = "ws-1";
    const courseId = "course-1";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);
    const { claimed } = await seedRunningJob(workspaceId, courseId, "attempt-1");
    backdateClaimedAt(claimed.id, STALE_TIMEOUT_MS + 60_000);

    const recoveredCount = await recoverStaleRunningJobs();
    expect(recoveredCount).toBe(1);

    const job = db.generationJobs.find((j) => j.id === claimed.id)!;
    expect(job.status).toBe("FAILED");
    expect(job.errorCode).toBe(WORKER_ABANDONED_ERROR_CODE);
    expect(job.errorMessage).toMatch(/abandoned/i);
    expect(job.completedAt).not.toBeNull();
  });

  it("2: the recovered job's reservation is released exactly once - balance and ledger are fully consistent", async () => {
    const workspaceId = "ws-2";
    const courseId = "course-2";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);
    const { quote, claimed } = await seedRunningJob(workspaceId, courseId, "attempt-1");
    backdateClaimedAt(claimed.id, STALE_TIMEOUT_MS + 60_000);

    await recoverStaleRunningJobs();

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);

    const releaseEntries = db.creditLedgerEntries.filter((e) => e.jobId === claimed.id && e.type === "RELEASE");
    expect(releaseEntries).toHaveLength(1);
    expect(releaseEntries[0].amount).toBe(quote.estimatedCredits);
    const chargeEntries = db.creditLedgerEntries.filter((e) => e.jobId === claimed.id && e.type === "CHARGE");
    expect(chargeEntries).toHaveLength(0);
  });

  it("3: a fresh RUNNING job (claimedAt well within the stale timeout) is not recovered", async () => {
    const workspaceId = "ws-3";
    const courseId = "course-3";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);
    const { quote, claimed } = await seedRunningJob(workspaceId, courseId, "attempt-1");
    // claimedAt is "now" (just claimed) - nowhere near the stale threshold.

    const recoveredCount = await recoverStaleRunningJobs();
    expect(recoveredCount).toBe(0);

    const job = db.generationJobs.find((j) => j.id === claimed.id)!;
    expect(job.status).toBe("RUNNING");
    expect(job.errorCode).toBeNull();

    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(quote.estimatedCredits);
  });

  it("4: an already-terminal job (e.g. SUCCEEDED long ago) is left completely untouched even if its claimedAt looks stale", async () => {
    const workspaceId = "ws-4";
    const courseId = "course-4";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);
    const { claimed } = await seedRunningJob(workspaceId, courseId, "attempt-1");
    await runClaimedJob(claimed);

    const succeededJob = db.generationJobs.find((j) => j.id === claimed.id)!;
    expect(succeededJob.status).toBe("SUCCEEDED");
    const chargeEntriesBefore = db.creditLedgerEntries.filter((e) => e.jobId === claimed.id && e.type === "CHARGE");
    expect(chargeEntriesBefore).toHaveLength(1);
    const entriesBeforeSweep = db.creditLedgerEntries.filter((e) => e.jobId === claimed.id).length;

    // Make it LOOK stale by every timestamp-based signal, after the fact.
    backdateClaimedAt(claimed.id, STALE_TIMEOUT_MS + 60_000);

    const recoveredCount = await recoverStaleRunningJobs();
    expect(recoveredCount).toBe(0);

    const untouchedJob = db.generationJobs.find((j) => j.id === claimed.id)!;
    expect(untouchedJob.status).toBe("SUCCEEDED");
    expect(untouchedJob.errorCode).toBeNull();
    // No new ledger entries of any kind were created by the sweep.
    expect(db.creditLedgerEntries.filter((e) => e.jobId === claimed.id)).toHaveLength(entriesBeforeSweep);
  });

  it("5: concurrent recovery attempts on the same stale job - only one recovers it, no double release", async () => {
    const workspaceId = "ws-5";
    const courseId = "course-5";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);
    const { quote, claimed } = await seedRunningJob(workspaceId, courseId, "attempt-1");
    backdateClaimedAt(claimed.id, STALE_TIMEOUT_MS + 60_000);

    // Two "concurrent" sweeps (simulating two overlapping worker ticks/
    // processes), issued via Promise.all rather than sequentially.
    const [countA, countB] = await Promise.all([recoverStaleRunningJobs(), recoverStaleRunningJobs()]);

    // Exactly one of the two sweeps actually recovered this job.
    expect(countA + countB).toBe(1);

    const job = db.generationJobs.find((j) => j.id === claimed.id)!;
    expect(job.status).toBe("FAILED");
    expect(job.errorCode).toBe(WORKER_ABANDONED_ERROR_CODE);

    const releaseEntries = db.creditLedgerEntries.filter((e) => e.jobId === claimed.id && e.type === "RELEASE");
    expect(releaseEntries).toHaveLength(1);
    expect(releaseEntries[0].amount).toBe(quote.estimatedCredits);

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
  });

  it("6: a job that ceased to match the stale RUNNING condition before the recovery CAS actually runs is left untouched", async () => {
    const workspaceId = "ws-6";
    const courseId = "course-6";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);
    const { claimed } = await seedRunningJob(workspaceId, courseId, "attempt-1");
    backdateClaimedAt(claimed.id, STALE_TIMEOUT_MS + 60_000);

    // Snapshot exactly what a sweep's own `findMany` would have captured
    // for this job: RUNNING, claimedAt well past the threshold.
    const staleSnapshot = { ...db.generationJobs.find((j) => j.id === claimed.id)! };
    expect(staleSnapshot.status).toBe("RUNNING");

    // Simulate the exact TOCTOU window the design must be safe against: in
    // between that snapshot being taken and the recovery CAS actually
    // running for this specific row, the job legitimately completes via
    // the normal worker path (a slow-but-genuine provider call that was
    // never actually abandoned).
    await runClaimedJob(claimed);
    const legitimatelySucceeded = db.generationJobs.find((j) => j.id === claimed.id)!;
    expect(legitimatelySucceeded.status).toBe("SUCCEEDED");

    // Now run the recovery attempt against the STALE snapshot (exactly as
    // recoverStaleRunningJobs would have, had it reached this candidate a
    // moment later than it actually did) - the atomic CAS re-checks live
    // state, not the snapshot, so this must be a no-op.
    const recovered = await recoverStaleRunningJob(staleSnapshot as never, new Date(Date.now() - STALE_TIMEOUT_MS));
    expect(recovered).toBe(false);

    const finalJob = db.generationJobs.find((j) => j.id === claimed.id)!;
    expect(finalJob.status).toBe("SUCCEEDED");
    expect(finalJob.errorCode).toBeNull();
    // The legitimate success's own CHARGE accounting is exactly what's
    // there - no extra RELEASE from the lost recovery attempt.
    const chargeEntries = db.creditLedgerEntries.filter((e) => e.jobId === claimed.id && e.type === "CHARGE");
    expect(chargeEntries).toHaveLength(1);
  });

  it("7: the existing normal generation success path is unchanged by the new ownership guard", async () => {
    const workspaceId = "ws-7";
    const courseId = "course-7";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);
    const quote = await createGenerationQuote(workspaceId, courseId, STAGE);
    const job = await createGenerationJob(workspaceId, "user-1", courseId, {
      quoteId: quote.id,
      idempotencyKey: "attempt-1",
    });
    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(job.id);
    await runClaimedJob(claimed!);

    const finished = db.generationJobs.find((j) => j.id === job.id)!;
    expect(finished.status).toBe("SUCCEEDED");
    expect(finished.completedAt).not.toBeNull();
    expect(finished.actualCreditsUsed).not.toBeNull();

    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(0);
    expect(db.creditLedgerEntries.some((e) => e.jobId === job.id && e.type === "CHARGE")).toBe(true);
  });

  it("8: the existing normal provider-failure path is unchanged by the new ownership guard", async () => {
    const workspaceId = "ws-8";
    const courseId = "course-8";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);
    const quote = await createGenerationQuote(workspaceId, courseId, STAGE);
    const job = await createGenerationJob(workspaceId, "user-1", courseId, {
      quoteId: quote.id,
      idempotencyKey: "attempt-1",
    });
    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(job.id);

    // Force a post-provider-success failure (the existing, already-covered
    // catch-block path) without touching the generation.stageHandlers mock
    // machinery used elsewhere: deleting the backing CourseBriefVersion
    // basis makes handleBriefAnalysisSuccess's own
    // tx.courseBriefVersion.findUniqueOrThrow throw inside the success
    // transaction, landing this job on the real catch block - the exact
    // transaction this task's ownership guard now wraps.
    db.courseBriefVersions.length = 0;

    await runClaimedJob(claimed!);

    const finished = db.generationJobs.find((j) => j.id === job.id)!;
    expect(["FAILED", "FAILED_VALIDATION"]).toContain(finished.status);
    expect(finished.completedAt).not.toBeNull();

    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(0);
    expect(balance.availableCredits).toBe(1000);
    const releaseEntry = db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "RELEASE");
    expect(releaseEntry).toBeDefined();
    expect(releaseEntry?.amount).toBe(quote.estimatedCredits);
    const chargeEntry = db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "CHARGE");
    expect(chargeEntry).toBeUndefined();
  });
});
