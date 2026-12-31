import { describe, expect, it, beforeEach, vi } from "vitest";

/**
 * TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS",
 * items 4/5/9 (and test requirements I/J, and "billing semantics" item 9):
 * when a GenerationValidationError carries real provider usage/diagnostics
 * (as claudeProvider.ts's JSON.parse/schema-validation catch blocks now
 * do), generation.worker.ts's failure path must:
 *  (a) persist that usage/diagnostics onto the job for observability
 *      (usageMetadataJson - never exposed on the wire, see
 *      generation.service.ts's toWireJob),
 *  (b) still follow the EXACT SAME billing behavior as before this task:
 *      full reservation release, no charge, no CHARGE ledger entry - i.e.
 *      "provider cost occurred" and "customer charged for unusable
 *      output" remain two different, independently-true-or-false things.
 *
 * A fake provider (registered in place of the real "anthropic" entry) lets
 * this test control exactly what the thrown GenerationValidationError
 * carries, without any real ClaudeProvider/SDK involvement - the same
 * "replace one collaborator, exercise the real worker" structure as
 * generation.worker.stageHandlers.test.ts.
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { fakeGenerate } = vi.hoisted(() => ({ fakeGenerate: vi.fn() }));

vi.mock("../src/providers/ai/registry", async () => {
  const actual = await vi.importActual<typeof import("../src/providers/ai/registry")>(
    "../src/providers/ai/registry",
  );
  return {
    ...actual,
    getAiProvider: (name: string) => {
      if (name === "anthropic") {
        return { name: "fake-anthropic", supportsCancellation: false, isAvailable: async () => true, generate: fakeGenerate };
      }
      return actual.getAiProvider(name);
    },
  };
});

const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { createGenerationQuote, createGenerationJob } = await import("../src/modules/generation/generation.service");
const { claimNextJob, runClaimedJob } = await import("../src/modules/generation/generation.worker");
const { GenerationValidationError } = await import("../src/providers/ai/types");

function seedOwnedCourse(workspaceId: string, courseId: string) {
  const now = new Date();
  db.courses.push({
    id: courseId,
    workspaceId,
    title: "Usage Diagnostics Test Course",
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

describe("Worker failure path - usage/diagnostics capture vs. billing semantics", () => {
  beforeEach(() => {
    resetFakeDb();
    fakeGenerate.mockReset();
  });

  it("persists usage + bounded diagnostics for a truncation failure, while still fully releasing the reservation and charging nothing", async () => {
    const workspaceId = "ws-1";
    const courseId = "course-1";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);

    fakeGenerate.mockRejectedValueOnce(
      new GenerationValidationError(
        'Claude provider output for stage "brief_analysis" was truncated (stop_reason="max_tokens") before it could be parsed as structured output.',
        {
          code: "OUTPUT_TRUNCATED",
          usageMetadata: {
            model: "claude-sonnet-5-5",
            inputTokens: 500,
            outputTokens: 4096,
            cacheCreationInputTokens: null,
            cacheReadInputTokens: null,
          },
          diagnostics: {
            stopReason: "max_tokens",
            responseTextLength: 9000,
            responseTextPrefix: "{\"title\": \"Some real",
            responseTextSuffix: "still writing when it",
          },
        },
      ),
    );

    const quote = await createGenerationQuote(workspaceId, courseId, "brief_analysis");
    const job = await createGenerationJob(workspaceId, "user-1", courseId, {
      quoteId: quote.id,
      idempotencyKey: "attempt-1",
    });
    // Force this job to have been dispatched to the "anthropic" provider
    // slot (the fake above), regardless of this test env's AI_PROVIDER -
    // same "mutate the fake DB row directly" trick scripts.test.ts already
    // uses to force specific worker-path scenarios.
    const jobRow = db.generationJobs.find((j) => j.id === job.id)!;
    (jobRow as { provider: string | null }).provider = "anthropic";

    const claimed = await claimNextJob("worker-test");
    expect(claimed?.id).toBe(job.id);
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === job.id) as
      | ({ status: string; errorCode: string | null } & {
          usageMetadataJson?: {
            inputTokens: number;
            outputTokens: number;
            diagnostics: { stopReason: string; responseTextLength: number };
          } | null;
        })
      | undefined;
    expect(finishedJob?.status).toBe("FAILED_VALIDATION");
    expect(finishedJob?.errorCode).toBe("OUTPUT_TRUNCATED");

    // (a) Usage + bounded diagnostics ARE recorded for this diagnosable
    // failure - this is new behavior this task introduces. (fake-prisma's
    // FakeGenerationJob type has no usageMetadataJson field declared -
    // same as it never did for the pre-existing SUCCESS path, which
    // already relies on Object.assign's dynamic runtime behavior rather
    // than a typed field - see that interface's doc comment.)
    const usageMetadataJson = finishedJob?.usageMetadataJson;
    expect(usageMetadataJson?.inputTokens).toBe(500);
    expect(usageMetadataJson?.outputTokens).toBe(4096);
    expect(usageMetadataJson?.diagnostics?.stopReason).toBe("max_tokens");
    expect(usageMetadataJson?.diagnostics?.responseTextLength).toBe(9000);

    // (b) Billing semantics are COMPLETELY UNCHANGED: full release, no
    // charge - "provider cost occurred" (the usage above proves real
    // tokens were spent) is kept entirely separate from "customer charged
    // for unusable output" (which never happens here).
    const finalBalance = await getBalance(workspaceId);
    expect(finalBalance.availableCredits).toBe(1000);
    expect(finalBalance.reservedCredits).toBe(0);

    const chargeEntry = db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "CHARGE");
    expect(chargeEntry).toBeUndefined();
    const releaseEntry = db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "RELEASE");
    expect(releaseEntry).toBeDefined();
    expect(releaseEntry?.amount).toBe(quote.estimatedCredits);
  });

  it("leaves usageMetadataJson unset for a failure that never captured any provider usage (e.g. a pre-request validation error)", async () => {
    const workspaceId = "ws-2";
    const courseId = "course-2";
    seedOwnedCourse(workspaceId, courseId);
    await grantCredits(workspaceId, 1000);

    // No usageMetadata/diagnostics at all - e.g. a request-shape problem
    // caught before any provider call happened. Every pre-existing
    // GenerationValidationError throw site in the codebase looks exactly
    // like this - confirms this task's change is purely additive.
    fakeGenerate.mockRejectedValueOnce(new GenerationValidationError("misconfigured request"));

    const quote = await createGenerationQuote(workspaceId, courseId, "brief_analysis");
    const job = await createGenerationJob(workspaceId, "user-1", courseId, {
      quoteId: quote.id,
      idempotencyKey: "attempt-1",
    });
    const jobRow = db.generationJobs.find((j) => j.id === job.id)!;
    (jobRow as { provider: string | null }).provider = "anthropic";

    const claimed = await claimNextJob("worker-test");
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === job.id) as
      | ({ status: string; errorCode: string | null } & { usageMetadataJson?: unknown })
      | undefined;
    expect(finishedJob?.status).toBe("FAILED_VALIDATION");
    // Default code, exactly as every pre-existing throw site behaved
    // before this task.
    expect(finishedJob?.errorCode).toBe("VALIDATION_FAILED");
    expect(finishedJob?.usageMetadataJson ?? null).toBeNull();

    const finalBalance = await getBalance(workspaceId);
    expect(finalBalance.availableCredits).toBe(1000);
    expect(finalBalance.reservedCredits).toBe(0);
  });
});
