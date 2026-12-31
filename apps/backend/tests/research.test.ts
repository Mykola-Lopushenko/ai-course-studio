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

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Research Test Course") {
  const res = await request(app)
    .post("/api/courses")
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ title });
  return res.body.course.id as string;
}

/** Seeds a confirmed (APPROVED) CanonicalBriefVersion directly - the prerequisite research.service.ts requires. */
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

async function createResearchQuote(app: Express, auth: AuthedContext, courseId: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "research" });
}

async function createStrategyQuote(app: Express, auth: AuthedContext, courseId: string, stageInput?: object) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "strategy", ...(stageInput ? { stageInput } : {}) });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

/** Runs a research job end-to-end (quote -> job -> worker) and returns the resulting run id. */
async function runResearchToCompletion(app: Express, auth: AuthedContext, courseId: string, key: string) {
  const quoteRes = await createResearchQuote(app, auth, courseId);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  expect(finishedJob.status).toBe("SUCCEEDED");
  return finishedJob.targetId as string;
}

describe("Research API (Task 3B)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("rejects a research quote when the course has no confirmed canonical brief yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "research-prereq@example.com");
    const courseId = await createCourse(app, auth);

    const res = await createResearchQuote(app, auth, courseId);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/canonical brief/i);
  });

  it("a successful research job atomically creates a ResearchRun with Source, Claim and Citation rows; fact claims carry citations, inference claims don't", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "research-success@example.com");
    const workspaceId = workspaceIdFor("research-success@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);

    const runId = await runResearchToCompletion(app, auth, courseId, "attempt-1");

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/research-runs/${runId}`)
      .set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    expect(getRes.body.run.status).toBe("in_review");
    expect(getRes.body.run.claims).toHaveLength(2);

    // From mockProvider.ts's fixed research output: one "fact" claim with a
    // citation, one "inference" claim with none.
    const factClaim = getRes.body.run.claims.find((c: { type: string }) => c.type === "fact");
    const inferenceClaim = getRes.body.run.claims.find((c: { type: string }) => c.type === "inference");
    expect(factClaim.citations.length).toBeGreaterThan(0);
    expect(factClaim.citations[0].source.url).toContain(".invalid");
    expect(inferenceClaim.citations).toHaveLength(0);

    expect(db.sources.filter((s) => s.researchRunId === runId)).toHaveLength(2);
    expect(db.claims.filter((c) => c.researchRunId === runId)).toHaveLength(2);
    expect(db.citations).toHaveLength(1);
  });

  it("selective adoption folds only the adopted claim into a NEW CanonicalBriefVersion, leaves the ignored claim out, and marks the prior version stale", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "research-adopt@example.com");
    const workspaceId = workspaceIdFor("research-adopt@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const originalBriefId = seedApprovedCanonicalBrief(courseId, 1);

    const runId = await runResearchToCompletion(app, auth, courseId, "attempt-1");
    const run = db.claims.filter((c) => c.researchRunId === runId);
    const factClaim = run.find((c) => c.type === "fact")!;
    const inferenceClaim = run.find((c) => c.type === "inference")!;

    const decideAdopted = await request(app)
      .patch(`/api/courses/${courseId}/research-runs/${runId}/claims/${factClaim.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ reviewStatus: "adopted" });
    expect(decideAdopted.status).toBe(200);
    expect(decideAdopted.body.claim.reviewStatus).toBe("adopted");

    const decideIgnored = await request(app)
      .patch(`/api/courses/${courseId}/research-runs/${runId}/claims/${inferenceClaim.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ reviewStatus: "ignored" });
    expect(decideIgnored.status).toBe(200);

    const adoptRes = await request(app)
      .post(`/api/courses/${courseId}/research-runs/${runId}/adopt`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ claimIds: [factClaim.id] });
    expect(adoptRes.status).toBe(200);

    const currentBriefRes = await request(app)
      .get(`/api/courses/${courseId}/canonical-brief/current`)
      .set("Cookie", auth.cookieHeader);
    const currentBrief = currentBriefRes.body.canonicalBrief;
    expect(currentBrief.id).not.toBe(originalBriefId); // a NEW version, not a mutation of the old one
    expect(currentBrief.status).toBe("approved");
    expect(currentBrief.contentJson.adoptedResearchClaims).toEqual([factClaim.text]);
    expect(currentBrief.contentJson.adoptedResearchClaims).not.toContain(inferenceClaim.text);

    // The previous version was not mutated - it still exists with its
    // original content - but is now superseded (stale), per the persisted
    // staleness cascade.
    const originalBrief = db.canonicalBriefVersions.find((v) => v.id === originalBriefId)!;
    expect(originalBrief.status).toBe("STALE");
    expect((originalBrief.contentJson as Record<string, unknown>).adoptedResearchClaims).toBeUndefined();
  });

  it("confirming a later canonical brief version marks a still-live ResearchRun stale (persisted staleness cascade)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "research-stale@example.com");
    const workspaceId = workspaceIdFor("research-stale@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId, 1);

    const runId = await runResearchToCompletion(app, auth, courseId, "attempt-1");
    expect(db.researchRuns.find((r) => r.id === runId)?.status).toBe("IN_REVIEW");

    // A second canonical brief version goes through confirm() directly -
    // with no pending recommendations/questions, it confirms immediately and
    // its cascade should mark the still-IN_REVIEW ResearchRun (which points
    // at the now-superseded first version) STALE.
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

    expect(db.researchRuns.find((r) => r.id === runId)?.status).toBe("STALE");
  });

  it("does not require a research run before a strategy quote can be requested (research is optional)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "research-optional@example.com");
    const workspaceId = workspaceIdFor("research-optional@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);

    expect(db.researchRuns).toHaveLength(0);
    const res = await createStrategyQuote(app, auth, courseId);
    expect(res.status).toBe(201);
    expect(res.body.quote.stage).toBe("strategy");
  });

  it("a rerun creates a new, higher-versioned ResearchRun; listing returns both, newest first", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "research-rerun@example.com");
    const workspaceId = workspaceIdFor("research-rerun@example.com");
    await grantCredits(workspaceId, 2000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);

    const runId1 = await runResearchToCompletion(app, auth, courseId, "attempt-1");
    const runId2 = await runResearchToCompletion(app, auth, courseId, "attempt-2");
    expect(runId2).not.toBe(runId1);

    const listRes = await request(app)
      .get(`/api/courses/${courseId}/research-runs`)
      .set("Cookie", auth.cookieHeader);
    expect(listRes.body.runs.map((r: { id: string }) => r.id)).toEqual([runId2, runId1]);
    expect(listRes.body.runs[0].version).toBe(2);
    expect(listRes.body.runs[1].version).toBe(1);
  });

  it("isolates research runs between workspaces", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "research-owner@example.com");
    const workspaceId = workspaceIdFor("research-owner@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, ownerAuth);
    seedApprovedCanonicalBrief(courseId);
    const runId = await runResearchToCompletion(app, ownerAuth, courseId, "attempt-1");
    const claimId = db.claims.find((c) => c.researchRunId === runId)!.id;

    const strangerAuth = await signInAsMock(app, "research-stranger@example.com");

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/research-runs/${runId}`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(getRes.status).toBe(404);

    const decideRes = await request(app)
      .patch(`/api/courses/${courseId}/research-runs/${runId}/claims/${claimId}`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({ reviewStatus: "adopted" });
    expect(decideRes.status).toBe(404);
  });

  it("requires the CSRF header on claim-decision and adoption routes", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "research-csrf@example.com");
    const workspaceId = workspaceIdFor("research-csrf@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);
    const runId = await runResearchToCompletion(app, auth, courseId, "attempt-1");
    const claimId = db.claims.find((c) => c.researchRunId === runId)!.id;

    const decideRes = await request(app)
      .patch(`/api/courses/${courseId}/research-runs/${runId}/claims/${claimId}`)
      .set("Cookie", auth.cookieHeader)
      .send({ reviewStatus: "adopted" });
    expect(decideRes.status).toBe(403);

    const adoptRes = await request(app)
      .post(`/api/courses/${courseId}/research-runs/${runId}/adopt`)
      .set("Cookie", auth.cookieHeader)
      .send({ claimIds: [claimId] });
    expect(adoptRes.status).toBe(403);
  });
});


describe("Research output validation (Task 3B hardening)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  /**
   * research.service.ts's handleResearchSuccess must reject provider output
   * containing a "fact" claim with no valid citation BEFORE persisting
   * anything - this is a Task 3B domain invariant (see the Claim model's
   * own doc comment in schema.prisma), not just a property the mock
   * provider happens to satisfy. Forces the mock provider's dedicated test
   * hook (see mockProvider.ts) to return exactly that violation, then
   * verifies the same FAILED_VALIDATION/credit-release path a malformed
   * request already takes - not a parallel error system - and that no
   * ResearchRun/Claim/Citation rows were left behind.
   */
  it("rejects research output containing an uncited fact claim, releases credits, and leaves no ResearchRun/Claim rows", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "research-uncited@example.com");
    const workspaceId = workspaceIdFor("research-uncited@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);

    const quoteRes = await createResearchQuote(app, auth, courseId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);

    // Force the mock provider's output for this one job only, while
    // preserving stageInput.canonicalBriefVersionId that handleResearchSuccess
    // still needs to reach its validation guard.
    const jobRecord = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    jobRecord.inputSnapshot = { ...(jobRecord.inputSnapshot as object), forceResearchUncitedFactClaim: true };

    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(jobRes.body.job.id);
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).not.toBe("SUCCEEDED");
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(finishedJob.errorCode).toBe("VALIDATION_FAILED");
    expect(finishedJob.targetType).toBeNull();
    expect(finishedJob.targetId).toBeNull();

    // No partial persistence: the guard runs before any row is written.
    expect(db.researchRuns).toHaveLength(0);
    expect(db.claims).toHaveLength(0);
    expect(db.citations).toHaveLength(0);

    // Existing credit/failure semantics preserved: full release, no charge.
    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
    expect(db.creditLedgerEntries.some((e) => e.jobId === jobRes.body.job.id && e.type === "CHARGE")).toBe(false);
    const releaseEntry = db.creditLedgerEntries.find((e) => e.jobId === jobRes.body.job.id && e.type === "RELEASE");
    expect(releaseEntry).toBeDefined();
  });
});
