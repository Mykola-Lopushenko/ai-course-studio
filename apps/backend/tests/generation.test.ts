import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { claimNextJob, runClaimedJob, pollOnce } = await import("../src/modules/generation/generation.worker");
const { cancelGenerationJob } = await import("../src/modules/generation/generation.service");

async function createCourse(app: Express, auth: AuthedContext, title = "Generation Test Course") {
  const res = await request(app)
    .post("/api/courses")
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ title });
  return res.body.course.id as string;
}

// Task 4: "outline" became a real pipeline stage with its own readiness
// gate (confirmed Canonical Brief + approved/waived Strategy - see
// outline.service.ts's buildOutlineInputSnapshot). These tests exercise the
// generic generation/credit/worker infrastructure (Task 3A) and must not
// depend on any stage's own business rules, so they use a synthetic stage
// name with no registered estimateCreditsForStage case or stageSuccessHandler
// - it gets the unchanged flat-rate envelope (see generation.service.ts's
// estimateCreditsForStage doc comment) exactly like Task 3A's original
// placeholder stages. Stage-specific readiness/output rules remain covered
// by each stage's own test file (research.test.ts, strategy.test.ts,
// outline.test.ts).
const GENERIC_TEST_STAGE = "generic_infra_test_stage";

async function createQuote(app: Express, auth: AuthedContext, courseId: string, stage = GENERIC_TEST_STAGE) {
  const res = await request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage });
  return res.body.quote as { id: string; estimatedCredits: number };
}

async function createJob(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  quoteId: string,
  idempotencyKey: string,
) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

// Every workspace in these tests is looked up the same way the app itself
// resolves it (getPrimaryWorkspaceId) - the mock sign-in provisions exactly
// one workspace per user, so this is safe as a test-only shortcut to grant
// credits without a public grant endpoint (Task 3A intentionally has none -
// "credits may be seeded/admin/dev-granted").
function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

describe("Generation quotes and jobs (Task 3A)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("creates a quote for an owned course", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "quote@example.com");
    const courseId = await createCourse(app, auth);

    const res = await request(app)
      .post(`/api/generation/courses/${courseId}/quotes`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ stage: GENERIC_TEST_STAGE });

    expect(res.status).toBe(201);
    expect(res.body.quote.estimatedCredits).toBeGreaterThan(0);
    expect(res.body.quote.stage).toBe(GENERIC_TEST_STAGE);
    expect(new Date(res.body.quote.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("rejects a quote request for a course owned by a different workspace", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "quoteowner@example.com");
    const courseId = await createCourse(app, ownerAuth);

    const strangerAuth = await signInAsMock(app, "quotestranger@example.com");
    const res = await request(app)
      .post(`/api/generation/courses/${courseId}/quotes`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({ stage: GENERIC_TEST_STAGE });

    expect(res.status).toBe(404);
  });

  it("creates a job that atomically reserves the quoted credits", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "job@example.com");
    await grantCredits(workspaceIdFor("job@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);

    const res = await createJob(app, auth, courseId, quote.id, "key-1");
    expect(res.status).toBe(201);
    expect(res.body.job.status).toBe("queued");

    const balance = await getBalance(workspaceIdFor("job@example.com"));
    expect(balance.availableCredits).toBe(1000 - quote.estimatedCredits);
    expect(balance.reservedCredits).toBe(quote.estimatedCredits);
  });

  it("rejects job creation with 402 when credits are insufficient, without creating a job or reserving anything", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "poor@example.com");
    await grantCredits(workspaceIdFor("poor@example.com"), 10); // less than the flat-rate quote
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);

    const res = await createJob(app, auth, courseId, quote.id, "key-1");
    expect(res.status).toBe(402);

    const balance = await getBalance(workspaceIdFor("poor@example.com"));
    expect(balance.availableCredits).toBe(10);
    expect(balance.reservedCredits).toBe(0);
    expect(db.generationJobs).toHaveLength(0);
  });

  it("returns the same job for a duplicate idempotency key instead of reserving twice", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "dup@example.com");
    await grantCredits(workspaceIdFor("dup@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);

    const first = await createJob(app, auth, courseId, quote.id, "same-key");
    const second = await createJob(app, auth, courseId, quote.id, "same-key");

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.job.id).toBe(first.body.job.id);

    const balance = await getBalance(workspaceIdFor("dup@example.com"));
    expect(balance.reservedCredits).toBe(quote.estimatedCredits); // reserved once, not twice
    expect(db.generationJobs).toHaveLength(1);
  });

  it("rejects reusing an already-consumed quote under a different idempotency key", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "reuse@example.com");
    await grantCredits(workspaceIdFor("reuse@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);

    await createJob(app, auth, courseId, quote.id, "key-a");
    const res = await createJob(app, auth, courseId, quote.id, "key-b");

    expect(res.status).toBe(409);
    expect(db.generationJobs).toHaveLength(1);
  });

  it("rejects job creation missing the CSRF header", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "csrfjob@example.com");
    await grantCredits(workspaceIdFor("csrfjob@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);

    const res = await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .send({ quoteId: quote.id, idempotencyKey: "no-csrf" });

    expect(res.status).toBe(403);
  });

  it("does not let one workspace see or cancel another workspace's job", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "jobowner@example.com");
    await grantCredits(workspaceIdFor("jobowner@example.com"), 1000);
    const courseId = await createCourse(app, ownerAuth);
    const quote = await createQuote(app, ownerAuth, courseId);
    const created = await createJob(app, ownerAuth, courseId, quote.id, "key-1");
    const jobId = created.body.job.id;

    const strangerAuth = await signInAsMock(app, "jobstranger@example.com");
    const getRes = await request(app).get(`/api/generation/jobs/${jobId}`).set("Cookie", strangerAuth.cookieHeader);
    expect(getRes.status).toBe(404);

    const cancelRes = await request(app)
      .post(`/api/generation/jobs/${jobId}/cancel`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken);
    expect(cancelRes.status).toBe(404);
  });

  it("rejects cancellation missing the CSRF header", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "csrfcancel@example.com");
    await grantCredits(workspaceIdFor("csrfcancel@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    const created = await createJob(app, auth, courseId, quote.id, "key-1");

    const res = await request(app)
      .post(`/api/generation/jobs/${created.body.job.id}/cancel`)
      .set("Cookie", auth.cookieHeader);
    expect(res.status).toBe(403);
  });

  it("cancels a QUEUED job and fully releases its reservation", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "cancel@example.com");
    await grantCredits(workspaceIdFor("cancel@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    const created = await createJob(app, auth, courseId, quote.id, "key-1");

    const res = await request(app)
      .post(`/api/generation/jobs/${created.body.job.id}/cancel`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);

    expect(res.status).toBe(200);
    expect(res.body.job.status).toBe("cancelled");

    const balance = await getBalance(workspaceIdFor("cancel@example.com"));
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
  });

  it("rejects cancelling a RUNNING job with 409 and leaves its reservation untouched", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "runningcancel@example.com");
    const workspaceId = workspaceIdFor("runningcancel@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    const created = await createJob(app, auth, courseId, quote.id, "key-1");

    // Move the job to RUNNING the same way the real worker would.
    const claimed = await claimNextJob("test-worker");
    expect(claimed?.id).toBe(created.body.job.id);

    const res = await request(app)
      .post(`/api/generation/jobs/${created.body.job.id}/cancel`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);

    expect(res.status).toBe(409);

    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(quote.estimatedCredits); // still reserved, not released
  });

  it("worker-claim vs cancel race: exactly one of them wins, and the job ends in a consistent state either way", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "race@example.com");
    const workspaceId = workspaceIdFor("race@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    const created = await createJob(app, auth, courseId, quote.id, "key-1");
    const jobId = created.body.job.id;

    const [cancelResult, claimResult] = await Promise.allSettled([
      cancelGenerationJob(workspaceId, jobId),
      claimNextJob("race-worker"),
    ]);

    const job = db.generationJobs.find((j) => j.id === jobId)!;
    const balance = await getBalance(workspaceId);

    if (cancelResult.status === "fulfilled") {
      // Cancel won the race for the atomic QUEUED -> * transition.
      expect(job.status).toBe("CANCELLED");
      expect(balance.availableCredits).toBe(1000);
      expect(balance.reservedCredits).toBe(0);
      // The worker's claim must not have also succeeded on the same job.
      expect(claimResult.status === "fulfilled" ? claimResult.value : null).toBeNull();
    } else {
      // The worker's claim won instead - cancellation must have been
      // rejected, and the job is RUNNING with credits still reserved for it.
      expect(job.status).toBe("RUNNING");
      expect(balance.reservedCredits).toBe(quote.estimatedCredits);
      expect(claimResult.status).toBe("fulfilled");
    }
  });

  describe("DB-backed worker", () => {
    it("concurrent claim attempts on one QUEUED job: exactly one succeeds", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "claimrace@example.com");
      await grantCredits(workspaceIdFor("claimrace@example.com"), 1000);
      const courseId = await createCourse(app, auth);
      const quote = await createQuote(app, auth, courseId);
      await createJob(app, auth, courseId, quote.id, "key-1");

      const [a, b] = await Promise.all([claimNextJob("worker-a"), claimNextJob("worker-b")]);
      const claimed = [a, b].filter((j) => j !== null);
      expect(claimed).toHaveLength(1);
    });

    it("runs a QUEUED job through the mock provider to SUCCEEDED and reconciles credits (80% of the estimate charged)", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "success@example.com");
      const workspaceId = workspaceIdFor("success@example.com");
      await grantCredits(workspaceId, 1000);
      const courseId = await createCourse(app, auth);
      const quote = await createQuote(app, auth, courseId);
      const created = await createJob(app, auth, courseId, quote.id, "key-1");

      const didWork = await pollOnce("worker-1");
      expect(didWork).toBe(true);

      const job = db.generationJobs.find((j) => j.id === created.body.job.id)!;
      expect(job.status).toBe("SUCCEEDED");
      expect(job.completedAt).not.toBeNull();

      const expectedCharge = Math.round(quote.estimatedCredits * 0.8);
      const balance = await getBalance(workspaceId);
      expect(balance.reservedCredits).toBe(0);
      expect(balance.availableCredits).toBe(1000 - expectedCharge);
      expect(1000 - balance.availableCredits).toBe(expectedCharge);
    });

    it("a provider failure releases the full reservation and marks the job FAILED", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "failure@example.com");
      const workspaceId = workspaceIdFor("failure@example.com");
      await grantCredits(workspaceId, 1000);
      const courseId = await createCourse(app, auth);
      const quote = await createQuote(app, auth, courseId);
      const created = await createJob(app, auth, courseId, quote.id, "key-1");

      // Force the mock provider to throw a plain (non-validation) failure -
      // see providers/ai/mockProvider.ts's documented test hook.
      const jobRecord = db.generationJobs.find((j) => j.id === created.body.job.id)!;
      jobRecord.inputSnapshot = { forceFailure: true };

      const claimed = await claimNextJob("worker-1");
      await runClaimedJob(claimed!);

      const job = db.generationJobs.find((j) => j.id === created.body.job.id)!;
      expect(job.status).toBe("FAILED");
      expect(job.errorCode).toBe("PROVIDER_FAILURE");

      const balance = await getBalance(workspaceId);
      expect(balance.availableCredits).toBe(1000);
      expect(balance.reservedCredits).toBe(0);
      expect(db.creditLedgerEntries.some((e) => e.type === "CHARGE")).toBe(false);
    });

    it("a validation failure marks the job FAILED_VALIDATION and releases the full reservation", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "validationfail@example.com");
      const workspaceId = workspaceIdFor("validationfail@example.com");
      await grantCredits(workspaceId, 1000);
      const courseId = await createCourse(app, auth);
      const quote = await createQuote(app, auth, courseId);
      const created = await createJob(app, auth, courseId, quote.id, "key-1");

      const jobRecord = db.generationJobs.find((j) => j.id === created.body.job.id)!;
      jobRecord.inputSnapshot = { forceValidationFailure: true };

      const claimed = await claimNextJob("worker-1");
      await runClaimedJob(claimed!);

      const job = db.generationJobs.find((j) => j.id === created.body.job.id)!;
      expect(job.status).toBe("FAILED_VALIDATION");
      expect(job.errorCode).toBe("VALIDATION_FAILED");

      const balance = await getBalance(workspaceId);
      expect(balance.availableCredits).toBe(1000);
      expect(balance.reservedCredits).toBe(0);
    });

    it("retrying after a failure creates a new job against a new quote, without double-charging", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "retry@example.com");
      const workspaceId = workspaceIdFor("retry@example.com");
      await grantCredits(workspaceId, 1000);
      const courseId = await createCourse(app, auth);

      const quoteA = await createQuote(app, auth, courseId);
      const jobA = await createJob(app, auth, courseId, quoteA.id, "attempt-1");
      const recordA = db.generationJobs.find((j) => j.id === jobA.body.job.id)!;
      recordA.inputSnapshot = { forceFailure: true };
      await runClaimedJob((await claimNextJob("worker-1"))!);
      expect(db.generationJobs.find((j) => j.id === jobA.body.job.id)?.status).toBe("FAILED");

      // Retry: fresh quote, fresh idempotency key, same course.
      const quoteB = await createQuote(app, auth, courseId);
      const jobB = await createJob(app, auth, courseId, quoteB.id, "attempt-2");
      expect(jobB.status).toBe(201);
      expect(jobB.body.job.id).not.toBe(jobA.body.job.id);

      const didWork = await pollOnce("worker-1");
      expect(didWork).toBe(true);
      expect(db.generationJobs.find((j) => j.id === jobB.body.job.id)?.status).toBe("SUCCEEDED");

      // Job A was fully released, job B charged 80% of its own estimate -
      // the two attempts never double-charge each other.
      const expectedCharge = Math.round(quoteB.estimatedCredits * 0.8);
      const balance = await getBalance(workspaceId);
      expect(balance.availableCredits).toBe(1000 - expectedCharge);
      expect(balance.reservedCredits).toBe(0);
    });
  });
});
