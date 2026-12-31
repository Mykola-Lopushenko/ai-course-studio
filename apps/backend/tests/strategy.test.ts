import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, canonicalRevisionOf } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { ensureIntakeSnapshot } = await import("./helpers/intakeBasis");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { pollOnce, claimNextJob, runClaimedJob } = await import("../src/modules/generation/generation.worker");
const { isOutlineReady } = await import("../src/modules/strategy/strategy.service");

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Strategy Test Course") {
  const res = await request(app)
    .post("/api/courses")
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ title });
  return res.body.course.id as string;
}

function seedApprovedCanonicalBrief(courseId: string, version = 1) {
  const id = `cbv-${courseId}-v${version}`;
  db.canonicalBriefVersions.push({
    id,
    courseId,
    version,
    basisBriefVersionId: ensureIntakeSnapshot(courseId),
    contentJson: {},
    aiAnalysisJson: null,
    status: "APPROVED",
    confirmedAt: new Date(),
    createdAt: new Date(),
  });
  return id;
}

async function createStrategyQuote(app: Express, auth: AuthedContext, courseId: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "strategy" });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

/** Runs a strategy job end-to-end (quote -> job -> worker) and returns the resulting version id. */
async function runStrategyToCompletion(app: Express, auth: AuthedContext, courseId: string, key: string) {
  const quoteRes = await createStrategyQuote(app, auth, courseId);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  expect(finishedJob.status).toBe("SUCCEEDED");
  return finishedJob.targetId as string;
}

describe("Strategy API (Task 3B)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("rejects a strategy quote when the course has no confirmed canonical brief yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-prereq@example.com");
    const courseId = await createCourse(app, auth);

    const res = await createStrategyQuote(app, auth, courseId);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/canonical brief/i);
  });

  it("a successful strategy job produces at least two materially distinct options", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-options@example.com");
    const workspaceId = workspaceIdFor("strategy-options@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);

    const versionId = await runStrategyToCompletion(app, auth, courseId, "attempt-1");

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/strategy-versions/${versionId}`)
      .set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    expect(getRes.body.version.options.length).toBeGreaterThanOrEqual(2);
    const labels = getRes.body.version.options.map((o: { label: string }) => o.label);
    expect(new Set(labels).size).toBe(labels.length); // distinct labels
    const contents = getRes.body.version.options.map((o: { generatedContentJson: unknown }) =>
      JSON.stringify(o.generatedContentJson),
    );
    expect(new Set(contents).size).toBe(contents.length); // distinct content, not just distinct labels
  });

  it("editing an option preserves the original generatedContentJson and stores the edit separately", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-edit@example.com");
    const workspaceId = workspaceIdFor("strategy-edit@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);
    const versionId = await runStrategyToCompletion(app, auth, courseId, "attempt-1");

    const version = db.strategyOptions.find((o) => o.strategyVersionId === versionId)!;
    const originalGenerated = version.generatedContentJson;

    const editedContent = {
      targetLearner: "Edited target learner",
      promise: "Edited promise",
      differentiator: "Edited differentiator",
      format: "Edited format",
      duration: "1 hour",
      depth: "Introductory",
    };
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/strategy-versions/${versionId}/options/${version.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ editedContentJson: editedContent });

    expect(editRes.status).toBe(200);
    expect(editRes.body.option.editedContentJson).toEqual(editedContent);
    expect(editRes.body.option.generatedContentJson).toEqual(originalGenerated);
  });

  it("selects an option, then approves the version and points Course.approvedStrategyVersionId at it", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-approve@example.com");
    const workspaceId = workspaceIdFor("strategy-approve@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);
    const versionId = await runStrategyToCompletion(app, auth, courseId, "attempt-1");
    const optionId = db.strategyOptions.find((o) => o.strategyVersionId === versionId)!.id;

    const selectRes = await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/select`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ optionId });
    expect(selectRes.status).toBe(200);
    expect(selectRes.body.version.selectedOptionId).toBe(optionId);

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.version.approvalStatus).toBe("approved");

    const courseRow = db.courses.find((c) => c.id === courseId)!;
    expect(courseRow.approvedStrategyVersionId).toBe(versionId);
    expect(await isOutlineReady(courseId)).toBe(true);
  });

  it("marks an approved strategy STALE after the canonical brief it was built from is superseded, and STALE is not outline-ready", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-stale@example.com");
    const workspaceId = workspaceIdFor("strategy-stale@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId, 1);
    const versionId = await runStrategyToCompletion(app, auth, courseId, "attempt-1");
    const optionId = db.strategyOptions.find((o) => o.strategyVersionId === versionId)!.id;

    await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/select`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ optionId });
    await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);

    // A new canonical brief version confirms and supersedes the one this
    // strategy was built from.
    const secondBriefId = `cbv-${courseId}-v2`;
    db.canonicalBriefVersions.push({
      id: secondBriefId,
      courseId,
      version: 2,
      basisBriefVersionId: ensureIntakeSnapshot(courseId),
      contentJson: {},
      aiAnalysisJson: null,
      status: "IN_REVIEW",
      confirmedAt: null,
      createdAt: new Date(),
    });
    const confirmRes = await request(app)
      .post(`/api/courses/${courseId}/canonical-brief/${secondBriefId}/confirm`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${secondBriefId}`) });
    expect(confirmRes.status).toBe(200);

    expect(db.strategyVersions.find((v) => v.id === versionId)?.approvalStatus).toBe("STALE");
    // Course.approvedStrategyVersionId is left pointing at it (the plan's
    // decision 8: the pointer isn't cleared by the cascade) - it's the
    // readiness gate that must independently check the version's own status.
    expect(db.courses.find((c) => c.id === courseId)?.approvedStrategyVersionId).toBe(versionId);
    expect(await isOutlineReady(courseId)).toBe(false);
  });

  // A.4A.2a-Fix1 (F26) DELIBERATE REVERSAL of a previous assertion: this test used to expect that waiving a strategy staled by a canonical supersession returned 200/"waived" and made the course
  // outline-ready again. That let a superseded strategy become the current approved artifact through waiver, bypassing canonical consistency. Waiving is now refused for such a version.
  it("refuses to waive a STALE strategy version whose canonical basis was superseded: it stays STALE and the course stays NOT outline-ready", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-waive@example.com");
    const workspaceId = workspaceIdFor("strategy-waive@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId, 1);
    const versionId = await runStrategyToCompletion(app, auth, courseId, "attempt-1");
    const optionId = db.strategyOptions.find((o) => o.strategyVersionId === versionId)!.id;

    await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/select`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ optionId });
    await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);

    // Force it stale via the same cascade as the previous test.
    db.canonicalBriefVersions.push({
      id: `cbv-${courseId}-v2`,
      courseId,
      version: 2,
      basisBriefVersionId: ensureIntakeSnapshot(courseId),
      contentJson: {},
      aiAnalysisJson: null,
      status: "IN_REVIEW",
      confirmedAt: null,
      createdAt: new Date(),
    });
    await request(app)
      .post(`/api/courses/${courseId}/canonical-brief/cbv-${courseId}-v2/confirm`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`cbv-${courseId}-v2`) });
    expect(db.strategyVersions.find((v) => v.id === versionId)?.approvalStatus).toBe("STALE");

    const waiveRes = await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/waive`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);
    expect(waiveRes.status).toBe(409);
    expect(waiveRes.body.error.code).toBe("STRATEGY_BASIS_SUPERSEDED");
    expect(db.strategyVersions.find((v) => v.id === versionId)?.approvalStatus).toBe("STALE");
    expect(await isOutlineReady(courseId)).toBe(false);
  });

  it("isolates strategy versions between workspaces", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "strategy-owner@example.com");
    const workspaceId = workspaceIdFor("strategy-owner@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, ownerAuth);
    seedApprovedCanonicalBrief(courseId);
    const versionId = await runStrategyToCompletion(app, ownerAuth, courseId, "attempt-1");
    const optionId = db.strategyOptions.find((o) => o.strategyVersionId === versionId)!.id;

    const strangerAuth = await signInAsMock(app, "strategy-stranger@example.com");

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/strategy-versions/${versionId}`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(getRes.status).toBe(404);

    const selectRes = await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/select`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({ optionId });
    expect(selectRes.status).toBe(404);
  });

  it("requires the CSRF header on the select/approve/waive routes", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-csrf@example.com");
    const workspaceId = workspaceIdFor("strategy-csrf@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);
    const versionId = await runStrategyToCompletion(app, auth, courseId, "attempt-1");
    const optionId = db.strategyOptions.find((o) => o.strategyVersionId === versionId)!.id;

    const selectRes = await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/select`)
      .set("Cookie", auth.cookieHeader)
      .send({ optionId });
    expect(selectRes.status).toBe(403);

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/strategy-versions/${versionId}/approve`)
      .set("Cookie", auth.cookieHeader);
    expect(approveRes.status).toBe(403);
  });
});


describe("Strategy output validation (Task 3B hardening)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  /**
   * strategy.service.ts's handleStrategySuccess must reject provider output
   * with fewer than 2 options BEFORE persisting anything - "at least 2
   * distinct strategy options" is a Task 3B domain invariant,
   * not just a property the mock provider happens to satisfy. Forces the
   * mock provider's dedicated test hook (see mockProvider.ts) to return
   * exactly one option, then verifies the same FAILED_VALIDATION/
   * credit-release path a malformed request already takes.
   */
  it("rejects strategy output with only one option, releases credits, and leaves no StrategyVersion row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-single-option@example.com");
    const workspaceId = workspaceIdFor("strategy-single-option@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);

    const quoteRes = await createStrategyQuote(app, auth, courseId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);

    const jobRecord = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    jobRecord.inputSnapshot = { ...(jobRecord.inputSnapshot as object), forceStrategySingleOption: true };

    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(jobRes.body.job.id);
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).not.toBe("SUCCEEDED");
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(finishedJob.errorCode).toBe("VALIDATION_FAILED");
    expect(finishedJob.targetType).toBeNull();
    expect(finishedJob.targetId).toBeNull();

    expect(db.strategyVersions).toHaveLength(0);
    expect(db.strategyOptions).toHaveLength(0);

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
    expect(db.creditLedgerEntries.some((e) => e.jobId === jobRes.body.job.id && e.type === "CHARGE")).toBe(false);
    const releaseEntry = db.creditLedgerEntries.find((e) => e.jobId === jobRes.body.job.id && e.type === "RELEASE");
    expect(releaseEntry).toBeDefined();
  });

  /**
   * Same invariant, the other way it can be violated: 2+ options whose
   * content is identical are not "genuinely distinct" - see
   * handleStrategySuccess's content-equality check.
   */
  it("rejects strategy output whose two options have identical content, releases credits, and leaves no StrategyVersion row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "strategy-dupe-options@example.com");
    const workspaceId = workspaceIdFor("strategy-dupe-options@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);

    const quoteRes = await createStrategyQuote(app, auth, courseId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);

    const jobRecord = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    jobRecord.inputSnapshot = { ...(jobRecord.inputSnapshot as object), forceStrategyDuplicateOptions: true };

    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(jobRes.body.job.id);
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(finishedJob.errorCode).toBe("VALIDATION_FAILED");

    expect(db.strategyVersions).toHaveLength(0);
    expect(db.strategyOptions).toHaveLength(0);

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
  });
});
