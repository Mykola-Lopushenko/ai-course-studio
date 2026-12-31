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

async function createCourse(app: Express, auth: AuthedContext, title = "Outline Test Course") {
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

/** Seeds an APPROVED StrategyVersion and points Course.approvedStrategyVersionId at it - the Task 4 readiness gate. */
function seedApprovedStrategy(courseId: string, canonicalBriefVersionId: string, version = 1) {
  const id = `sv-${courseId}-v${version}`;
  db.strategyVersions.push({
    id,
    courseId,
    canonicalBriefVersionId,
    researchRunId: null,
    generationJobId: null,
    version,
    inputsJson: null,
    strategyJson: {},
    approvalStatus: "APPROVED",
    selectedOptionId: null,
    approvedAt: new Date(),
    createdAt: new Date(),
  });
  const course = db.courses.find((c) => c.id === courseId)!;
  course.approvedStrategyVersionId = id;
  return id;
}

async function createOutlineQuote(app: Express, auth: AuthedContext, courseId: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "outline" });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

/** Runs an outline job end-to-end (quote -> job -> worker) and returns the resulting version id. */
async function runOutlineToCompletion(app: Express, auth: AuthedContext, courseId: string, key: string) {
  const quoteRes = await createOutlineQuote(app, auth, courseId);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  expect(finishedJob.status).toBe("SUCCEEDED");
  return { versionId: finishedJob.targetId as string, jobId: finishedJob.id };
}

describe("Outline API (Task 4)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("rejects an outline quote when the course has no confirmed canonical brief yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-no-brief@example.com");
    const courseId = await createCourse(app, auth);

    const res = await createOutlineQuote(app, auth, courseId);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/canonical brief/i);
  });

  it("rejects an outline quote when the course has a confirmed canonical brief but no approved/waived strategy", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-no-strategy@example.com");
    const courseId = await createCourse(app, auth);
    seedApprovedCanonicalBrief(courseId);

    const res = await createOutlineQuote(app, auth, courseId);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/strategy/i);
  });

  it("generates a structured outline (title, modules, lessons) from the approved canonical brief and strategy, and persists it as IN_REVIEW", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-success@example.com");
    const workspaceId = workspaceIdFor("outline-success@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);

    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/outline-versions/${versionId}`)
      .set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    const version = getRes.body.version;
    expect(version.status).toBe("in_review");
    expect(version.canonicalBriefVersionId).toBe(briefId);
    expect(version.strategyVersionId).toBe(strategyId);
    expect(typeof version.title).toBe("string");
    expect(version.title.length).toBeGreaterThan(0);
    expect(version.modules.length).toBeGreaterThanOrEqual(1);
    for (const mod of version.modules) {
      expect(typeof mod.title).toBe("string");
      expect(mod.lessons.length).toBeGreaterThanOrEqual(1);
      for (const lesson of mod.lessons) {
        expect(typeof lesson.title).toBe("string");
      }
    }
    expect(version.totalDuration).toBeGreaterThan(0);

    // Persisted as separate Module/Lesson rows, not just one big JSON blob.
    expect(db.modules.filter((m) => m.outlineVersionId === versionId).length).toBeGreaterThanOrEqual(1);
    expect(db.lessons.length).toBeGreaterThanOrEqual(1);
  });

  it("includes the latest live research run when one exists for the course", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-with-research@example.com");
    const workspaceId = workspaceIdFor("outline-with-research@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const researchId = `rr-${courseId}-v1`;
    db.researchRuns.push({
      id: researchId,
      courseId,
      canonicalBriefVersionId: briefId,
      generationJobId: null,
      version: 1,
      scopeJson: null,
      status: "IN_REVIEW",
      createdAt: new Date(),
    });

    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    const version = db.outlineVersions.find((v) => v.id === versionId)!;
    expect(version.researchRunId).toBe(researchId);
  });

  it("retrieves the current/latest outline, and regenerating creates a new version while preserving the old one", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-regen@example.com");
    const workspaceId = workspaceIdFor("outline-regen@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);

    const { versionId: v1 } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    const { versionId: v2 } = await runOutlineToCompletion(app, auth, courseId, "attempt-2");
    expect(v1).not.toBe(v2);

    const v1Row = db.outlineVersions.find((v) => v.id === v1)!;
    const v2Row = db.outlineVersions.find((v) => v.id === v2)!;
    expect(v2Row.version).toBe(v1Row.version + 1);

    // Old version's modules are untouched - versions don't blend together.
    expect(db.modules.filter((m) => m.outlineVersionId === v1).length).toBeGreaterThanOrEqual(1);
    expect(db.modules.filter((m) => m.outlineVersionId === v2).length).toBeGreaterThanOrEqual(1);

    const listRes = await request(app)
      .get(`/api/courses/${courseId}/outline-versions`)
      .set("Cookie", auth.cookieHeader);
    expect(listRes.status).toBe(200);
    expect(listRes.body.versions.map((v: { id: string }) => v.id)).toEqual([v2, v1]);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/outline-versions/current`)
      .set("Cookie", auth.cookieHeader);
    expect(currentRes.status).toBe(200);
    expect(currentRes.body.outline.id).toBe(v2);
  });

  it("returns outline: null for the current endpoint when the course has no outline yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-none-yet@example.com");
    const courseId = await createCourse(app, auth);

    const res = await request(app)
      .get(`/api/courses/${courseId}/outline-versions/current`)
      .set("Cookie", auth.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.body.outline).toBeNull();
  });

  it("does not double-charge a retried outline generation request with the same idempotency key", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-idempotent@example.com");
    const workspaceId = workspaceIdFor("outline-idempotent@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);

    const quoteRes = await createOutlineQuote(app, auth, courseId);
    expect(quoteRes.status).toBe(201);
    const firstJobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "same-key");
    expect(firstJobRes.status).toBe(201);
    const afterFirstReserve = await getBalance(workspaceId);

    const secondJobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "same-key");
    expect(secondJobRes.status).toBe(201);
    expect(secondJobRes.body.job.id).toBe(firstJobRes.body.job.id);

    const afterSecondAttempt = await getBalance(workspaceId);
    expect(afterSecondAttempt.availableCredits).toBe(afterFirstReserve.availableCredits);
    expect(afterSecondAttempt.reservedCredits).toBe(afterFirstReserve.reservedCredits);
    expect(db.generationJobs.filter((j) => j.courseId === courseId && j.stage === "outline")).toHaveLength(1);
  });

  it("isolates outline versions between workspaces", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "outline-owner@example.com");
    const workspaceId = workspaceIdFor("outline-owner@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, ownerAuth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId } = await runOutlineToCompletion(app, ownerAuth, courseId, "attempt-1");

    const strangerAuth = await signInAsMock(app, "outline-stranger@example.com");

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/outline-versions/${versionId}`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(getRes.status).toBe(404);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/outline-versions/current`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(currentRes.status).toBe(404);
  });
});

/**
 * Task 10 (usage-based Outline Workspace). Reuses the Task 4 helpers
 * above (createCourse/seedApprovedCanonicalBrief/seedApprovedStrategy/
 * createOutlineQuote/createJob/runOutlineToCompletion) and the same
 * fake-DB-driven setup every other describe block in this file uses.
 */
describe("Outline Workspace (Task 10): Topics", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("persists each lesson's generated topics as Topic rows, in order", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-topics@example.com");
    const workspaceId = workspaceIdFor("outline-topics@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);

    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/outline-versions/${versionId}`)
      .set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    const firstLesson = getRes.body.version.modules[0].lessons[0];
    expect(Array.isArray(firstLesson.topics)).toBe(true);
    expect(firstLesson.topics.length).toBeGreaterThanOrEqual(1);
    expect(typeof firstLesson.topics[0].title).toBe("string");
    expect(firstLesson.topics[0].title.length).toBeGreaterThan(0);

    const dbTopics = db.topics.filter((t) => t.lessonId === firstLesson.id);
    expect(dbTopics.length).toBe(firstLesson.topics.length);
    expect(dbTopics.map((t) => t.order)).toEqual([...dbTopics].sort((a, b) => a.order - b.order).map((t) => t.order));
  });

  it("rejects outline output with an invalid (empty-title) topic, releasing credits and persisting nothing", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-invalid-topic@example.com");
    const workspaceId = workspaceIdFor("outline-invalid-topic@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);

    const quoteRes = await createOutlineQuote(app, auth, courseId);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    const jobRecord = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    jobRecord.inputSnapshot = { ...(jobRecord.inputSnapshot as object), forceOutlineInvalidTopic: true };

    const claimed = await claimNextJob("worker-1");
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(db.outlineVersions).toHaveLength(0);
    expect(db.topics).toHaveLength(0);
    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
  });
});

describe("Outline Workspace (Task 10): draft editing, versioning, and CRUD", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  async function setUpApprovedOutline(email: string) {
    const app = createApp();
    const auth = await signInAsMock(app, email);
    const workspaceId = workspaceIdFor(email);
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${versionId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(approveRes.status).toBe(200);
    return { app, auth, courseId, approvedVersionId: versionId as string };
  }

  it("editing an approved outline forks a new DRAFT version and leaves the approved version's own rows unchanged", async () => {
    const { app, auth, courseId, approvedVersionId } = await setUpApprovedOutline("outline-fork@example.com");
    const approvedModule = db.modules.find((m) => m.outlineVersionId === approvedVersionId)!;
    const originalTitle = approvedModule.title;

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/outline/modules/${approvedModule.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Edited module title" });
    expect(editRes.status).toBe(200);
    const draftVersion = editRes.body.version;
    expect(draftVersion.id).not.toBe(approvedVersionId);
    expect(draftVersion.status).toBe("in_review");

    // The historical approved version's own Module row is untouched.
    const approvedModuleAfter = db.modules.find((m) => m.id === approvedModule.id)!;
    expect(approvedModuleAfter.title).toBe(originalTitle);
    expect(db.outlineVersions.find((v) => v.id === approvedVersionId)!.status).toBe("APPROVED");

    // The new draft's corresponding module carries the edit and a lineage
    // breadcrumb back to the approved module it was forked from.
    const draftModule = db.modules.find((m) => m.outlineVersionId === draftVersion.id)!;
    expect(draftModule.title).toBe("Edited module title");
    expect(draftModule.forkedFromId).toBe(approvedModule.id);
  });

  it("a second edit to the same still-unapproved draft updates it in place rather than forking again", async () => {
    const { app, auth, courseId, approvedVersionId } = await setUpApprovedOutline("outline-inplace@example.com");
    const approvedModule = db.modules.find((m) => m.outlineVersionId === approvedVersionId)!;

    const firstEdit = await request(app)
      .patch(`/api/courses/${courseId}/outline/modules/${approvedModule.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "First edit" });
    const draftVersionId = firstEdit.body.version.id;
    const draftModuleId = firstEdit.body.version.modules[0].id;

    const secondEdit = await request(app)
      .patch(`/api/courses/${courseId}/outline/modules/${draftModuleId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Second edit" });
    expect(secondEdit.status).toBe(200);
    expect(secondEdit.body.version.id).toBe(draftVersionId);
    expect(db.outlineVersions.filter((v) => v.courseId === courseId)).toHaveLength(2); // approved + the one draft, not a 3rd.
    expect(secondEdit.body.version.modules.find((m: { id: string }) => m.id === draftModuleId).title).toBe(
      "Second edit",
    );
  });

  it("supports add/delete/reorder for modules, lessons, and topics on the current draft", async () => {
    const { app, auth, courseId, approvedVersionId } = await setUpApprovedOutline("outline-crud@example.com");
    const firstModule = db.modules.find((m) => m.outlineVersionId === approvedVersionId)!;

    const addModuleRes = await request(app)
      .post(`/api/courses/${courseId}/outline/modules`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "New module" });
    expect(addModuleRes.status).toBe(201);
    const draftVersionId = addModuleRes.body.version.id;
    const newModule = addModuleRes.body.version.modules.find((m: { title: string }) => m.title === "New module");
    expect(newModule).toBeDefined();

    const addLessonRes = await request(app)
      .post(`/api/courses/${courseId}/outline/modules/${newModule.id}/lessons`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "New lesson" });
    expect(addLessonRes.status).toBe(201);
    const newLesson = addLessonRes.body.version.modules
      .find((m: { id: string }) => m.id === newModule.id)
      .lessons.find((l: { title: string }) => l.title === "New lesson");
    expect(newLesson).toBeDefined();

    const addTopicRes = await request(app)
      .post(`/api/courses/${courseId}/outline/lessons/${newLesson.id}/topics`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "New topic" });
    expect(addTopicRes.status).toBe(201);

    // Reorder modules: move the new module to the front.
    const modulesNow = addTopicRes.body.version.modules;
    const reorderRes = await request(app)
      .post(`/api/courses/${courseId}/outline/modules/reorder`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ orderedIds: [newModule.id, ...modulesNow.filter((m: { id: string }) => m.id !== newModule.id).map((m: { id: string }) => m.id)] });
    expect(reorderRes.status).toBe(200);
    expect(reorderRes.body.version.modules[0].id).toBe(newModule.id);

    // Delete the new module entirely - safe because it only ever existed
    // in this unapproved draft (see deleteOutlineModule's doc comment).
    const deleteRes = await request(app)
      .delete(`/api/courses/${courseId}/outline/modules/${newModule.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.version.modules.find((m: { id: string }) => m.id === newModule.id)).toBeUndefined();
    expect(db.modules.find((m) => m.id === newModule.id)).toBeUndefined();
    expect(db.lessons.find((l) => l.id === newLesson.id)).toBeUndefined();

    // The originally-approved module (now part of the same draft, via the
    // fork) is untouched by any of this.
    expect(deleteRes.body.version.modules.some((m: { title: string }) => m.title === firstModule.title)).toBe(true);
    void draftVersionId;
  });

  it("restoring a prior outline version forks a new draft from it without deleting newer history", async () => {
    const { app, auth, courseId, approvedVersionId } = await setUpApprovedOutline("outline-restore@example.com");

    // Create a second (newer) approved version by editing + re-approving.
    const approvedModule = db.modules.find((m) => m.outlineVersionId === approvedVersionId)!;
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/outline/modules/${approvedModule.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Changed before second approval" });
    const draftVersionId = editRes.body.version.id;
    const approveDraftRes = await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${draftVersionId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(approveDraftRes.status).toBe(200);

    // Now restore the ORIGINAL (first) approved version.
    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${approvedVersionId}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);
    expect(restoreRes.status).toBe(200);
    const restoredDraftId = restoreRes.body.version.id;
    expect(restoredDraftId).not.toBe(approvedVersionId);
    expect(restoredDraftId).not.toBe(draftVersionId);

    // All three versions (original approved, second approved, new restored
    // draft) remain visible - nothing was deleted.
    const listRes = await request(app)
      .get(`/api/courses/${courseId}/outline-versions`)
      .set("Cookie", auth.cookieHeader);
    expect(listRes.body.versions.map((v: { id: string }) => v.id).sort()).toEqual(
      [approvedVersionId, draftVersionId, restoredDraftId].sort(),
    );
  });
});

describe("Outline Workspace (Task 10): approval audit", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("writes an Approval record (with the approving user and an optional comment) when an outline version is approved", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-approval-audit@example.com");
    const workspaceId = workspaceIdFor("outline-approval-audit@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${versionId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ comment: "Looks good" });
    expect(approveRes.status).toBe(200);

    const approvals = db.approvals.filter((a) => a.entityId === versionId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].decision).toBe("approved");
    expect(approvals[0].comment).toBe("Looks good");
    expect(approvals[0].entityType).toBe("OutlineVersion");
    expect(typeof approvals[0].userId).toBe("string");
    expect(approvals[0].userId.length).toBeGreaterThan(0);

    const course = db.courses.find((c) => c.id === courseId)!;
    expect(course.approvedOutlineVersionId).toBe(versionId);
  });
});

describe("Outline Workspace (Task 10): targeted regeneration", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("regenerates one module through the generic generation job pipeline, preserving unaffected modules", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-regen-module@example.com");
    const workspaceId = workspaceIdFor("outline-regen-module@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");

    const modules = db.modules.filter((m) => m.outlineVersionId === versionId).sort((a, b) => a.order - b.order);
    const [moduleA, moduleB] = modules;
    const moduleBTitleBefore = moduleB.title;

    const quoteRes = await request(app)
      .post(`/api/generation/courses/${courseId}/quotes`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ stage: "outline_module", stageInput: { moduleId: moduleA.id } });
    expect(quoteRes.status).toBe(201);

    const jobRes = await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ quoteId: quoteRes.body.quote.id, idempotencyKey: "regen-module-1" });
    expect(jobRes.status).toBe(201);

    const didWork = await pollOnce("worker-1");
    expect(didWork).toBe(true);
    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("SUCCEEDED");
    expect(finishedJob.targetType).toBe("Module");
    expect(finishedJob.targetId).toBe(moduleA.id);

    const moduleAAfter = db.modules.find((m) => m.id === moduleA.id)!;
    expect(moduleAAfter.title).toContain("(regenerated)");
    const moduleBAfter = db.modules.find((m) => m.id === moduleB.id)!;
    expect(moduleBAfter.title).toBe(moduleBTitleBefore); // untouched.

    // Idempotent: retrying with the same key doesn't create a second job.
    const retryJobRes = await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ quoteId: quoteRes.body.quote.id, idempotencyKey: "regen-module-1" });
    expect(retryJobRes.body.job.id).toBe(jobRes.body.job.id);
  });

  it("regenerates one lesson through the generic generation job pipeline, preserving unaffected lessons", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-regen-lesson@example.com");
    const workspaceId = workspaceIdFor("outline-regen-lesson@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");

    const firstModule = db.modules.find((m) => m.outlineVersionId === versionId)!;
    const lessons = db.lessons.filter((l) => l.moduleId === firstModule.id).sort((a, b) => a.order - b.order);
    const [lessonA, lessonB] = lessons;
    const lessonBTitleBefore = lessonB.title;

    const quoteRes = await request(app)
      .post(`/api/generation/courses/${courseId}/quotes`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ stage: "outline_lesson", stageInput: { lessonId: lessonA.id } });
    expect(quoteRes.status).toBe(201);
    const jobRes = await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ quoteId: quoteRes.body.quote.id, idempotencyKey: "regen-lesson-1" });
    const didWork = await pollOnce("worker-1");
    expect(didWork).toBe(true);
    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("SUCCEEDED");
    expect(finishedJob.targetType).toBe("Lesson");
    expect(finishedJob.targetId).toBe(lessonA.id);

    const lessonAAfter = db.lessons.find((l) => l.id === lessonA.id)!;
    expect(lessonAAfter.title).toContain("(regenerated)");
    expect(db.topics.some((t) => t.lessonId === lessonA.id)).toBe(true);
    const lessonBAfter = db.lessons.find((l) => l.id === lessonB.id)!;
    expect(lessonBAfter.title).toBe(lessonBTitleBefore);
  });
});

describe("Outline Workspace (Task 10): targeted staleness", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  function seedApprovedScript(courseId: string, lessonId: string, outlineVersionId: string, version = 1) {
    const scriptId = `scv-${lessonId}-v${version}`;
    db.scriptVersions.push({
      id: scriptId,
      lessonId,
      courseId,
      outlineVersionId,
      generationJobId: null,
      version,
      contentJson: { lessonTitle: "x", content: "x", sections: [], sourceReferences: [] },
      instructions: null,
      status: "APPROVED",
      wordCount: 1,
      durationSeconds: 1,
      approvedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    lesson.approvedScriptVersionId = scriptId;
    return scriptId;
  }

  it("staling only the changed lesson's script on re-approval, leaving an unrelated lesson's script valid", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-stale-targeted@example.com");
    const workspaceId = workspaceIdFor("outline-stale-targeted@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId: v1 } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    const firstModule = db.modules.find((m) => m.outlineVersionId === v1)!;
    const [lessonA, lessonB] = db.lessons.filter((l) => l.moduleId === firstModule.id).sort((a, b) => a.order - b.order);
    const scriptA = seedApprovedScript(courseId, lessonA.id, v1, 1);
    const scriptB = seedApprovedScript(courseId, lessonB.id, v1, 1);

    // Edit only Lesson A's title (forks a new draft, v2) and approve it.
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/outline/lessons/${lessonA.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Lesson A, retitled" });
    const v2 = editRes.body.version.id;
    const approveV2 = await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${v2}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(approveV2.status).toBe(200);

    expect(db.scriptVersions.find((s) => s.id === scriptA)!.status).toBe("STALE");
    expect(db.scriptVersions.find((s) => s.id === scriptB)!.status).toBe("APPROVED"); // unaffected.
  });

  it("does not stale any existing lesson's script when only a new, unrelated lesson is added", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-stale-add@example.com");
    const workspaceId = workspaceIdFor("outline-stale-add@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId: v1 } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    const firstModule = db.modules.find((m) => m.outlineVersionId === v1)!;
    const [lessonA] = db.lessons.filter((l) => l.moduleId === firstModule.id).sort((a, b) => a.order - b.order);
    const scriptA = seedApprovedScript(courseId, lessonA.id, v1, 1);

    const addLessonRes = await request(app)
      .post(`/api/courses/${courseId}/outline/modules/${firstModule.id}/lessons`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Brand new unrelated lesson" });
    const v2 = addLessonRes.body.version.id;
    await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${v2}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    expect(db.scriptVersions.find((s) => s.id === scriptA)!.status).toBe("APPROVED");
  });

  it("does not stale any lesson's script on a plain reorder with no content change", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-stale-reorder@example.com");
    const workspaceId = workspaceIdFor("outline-stale-reorder@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId: v1 } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    const modules = db.modules.filter((m) => m.outlineVersionId === v1).sort((a, b) => a.order - b.order);
    const scriptA = seedApprovedScript(courseId, db.lessons.find((l) => l.moduleId === modules[0].id)!.id, v1, 1);
    const scriptB = seedApprovedScript(courseId, db.lessons.find((l) => l.moduleId === modules[1].id)!.id, v1, 1);

    const reorderRes = await request(app)
      .post(`/api/courses/${courseId}/outline/modules/reorder`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ orderedIds: [modules[1].id, modules[0].id] });
    const v2 = reorderRes.body.version.id;
    await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${v2}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    expect(db.scriptVersions.find((s) => s.id === scriptA)!.status).toBe("APPROVED");
    expect(db.scriptVersions.find((s) => s.id === scriptB)!.status).toBe("APPROVED");
  });

  it("B5.6 (F51): O0 -> O1 (another lesson edited, this one unchanged) -> O2 (this lesson changed): the ORIGINAL O0 script is staled at O2, through the real approve route", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-stale-multigen@example.com");
    const workspaceId = workspaceIdFor("outline-stale-multigen@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId: v1 } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    const post = (path: string) => request(app).post(path).set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({});
    const patch = (path: string, body: object) => request(app).patch(path).set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send(body);
    await post(`/api/courses/${courseId}/outline-versions/${v1}/approve`);

    const firstModule = db.modules.find((m) => m.outlineVersionId === v1)!;
    const [lessonA, lessonB] = db.lessons.filter((l) => l.moduleId === firstModule.id).sort((a, b) => a.order - b.order);
    const scriptA = seedApprovedScript(courseId, lessonA.id, v1, 1); // generated for O0's lesson A
    const scriptB = seedApprovedScript(courseId, lessonB.id, v1, 1);

    // O1: only lesson B changes. Lesson A is unchanged, so A's script stays live.
    const o1 = await patch(`/api/courses/${courseId}/outline/lessons/${lessonB.id}`, { title: "Lesson B, retitled" });
    const v2 = o1.body.version.id;
    expect((await post(`/api/courses/${courseId}/outline-versions/${v2}/approve`)).status).toBe(200);
    expect(db.scriptVersions.find((s) => s.id === scriptA)!.status).toBe("APPROVED");
    expect(db.scriptVersions.find((s) => s.id === scriptB)!.status).toBe("STALE");

    // O2: lesson A changes. Its O1 copy is the one the edit targets; the script is still attached to O0's lesson A.
    const lessonAInV2 = db.lessons.find((l) => l.forkedFromId === lessonA.id)!;
    const o2 = await patch(`/api/courses/${courseId}/outline/lessons/${lessonAInV2.id}`, { title: "Lesson A, retitled" });
    const v3 = o2.body.version.id;
    expect((await post(`/api/courses/${courseId}/outline-versions/${v3}/approve`)).status).toBe(200);
    expect(db.scriptVersions.find((s) => s.id === scriptA)!.status).toBe("STALE"); // escaped the old immediate-previous comparison
    expect(db.scriptVersions.find((s) => s.id === scriptB)!.status).toBe("STALE"); // never resurrected
  });

  it("B5.6 (F51/F52): WAIVING the new outline applies the SAME lineage invalidation as approving it, and nothing historical is deleted or rewritten", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-stale-waive-symmetry@example.com");
    const workspaceId = workspaceIdFor("outline-stale-waive-symmetry@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId: v1 } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    const post = (path: string) => request(app).post(path).set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({});
    const patch = (path: string, body: object) => request(app).patch(path).set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send(body);
    await post(`/api/courses/${courseId}/outline-versions/${v1}/approve`);

    const firstModule = db.modules.find((m) => m.outlineVersionId === v1)!;
    const [lessonA, lessonB] = db.lessons.filter((l) => l.moduleId === firstModule.id).sort((a, b) => a.order - b.order);
    const scriptA = seedApprovedScript(courseId, lessonA.id, v1, 1);
    const scriptB = seedApprovedScript(courseId, lessonB.id, v1, 1);
    const contentBefore = JSON.stringify(db.scriptVersions.find((x) => x.id === scriptB)!.contentJson);
    const lessonRowsBefore = db.lessons.filter((l) => l.moduleId === firstModule.id).map((l) => ({ id: l.id, title: l.title }));

    const o1 = await patch(`/api/courses/${courseId}/outline/lessons/${lessonB.id}`, { title: "Lesson B, retitled" });
    const v2 = o1.body.version.id;
    // Waiving is only legal for a STALE version (outline.service waiveOutlineVersion): put v2 in that state.
    db.outlineVersions.find((x) => x.id === v2)!.status = "STALE";
    const waived = await post(`/api/courses/${courseId}/outline-versions/${v2}/waive`);
    expect(waived.status).toBe(200);

    expect(db.scriptVersions.find((x) => x.id === scriptA)!.status).toBe("APPROVED"); // unchanged lesson: preserved
    expect(db.scriptVersions.find((x) => x.id === scriptB)!.status).toBe("STALE"); // changed lesson: invalidated exactly as approval does
    // History is preserved: the stale script row and its content are intact, and the ORIGINAL (v1) lesson rows were never rewritten or removed.
    expect(JSON.stringify(db.scriptVersions.find((x) => x.id === scriptB)!.contentJson)).toBe(contentBefore);
    expect(db.lessons.filter((l) => l.moduleId === firstModule.id).map((l) => ({ id: l.id, title: l.title }))).toEqual(lessonRowsBefore);
  });
});

describe("Outline Workspace (Task 10): authorization and credits", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("does not let a user from a different workspace edit, regenerate, or restore someone else's outline", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "outline-ws-owner@example.com");
    const ownerWorkspaceId = workspaceIdFor("outline-ws-owner@example.com");
    await grantCredits(ownerWorkspaceId, 1000);
    const courseId = await createCourse(app, ownerAuth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId } = await runOutlineToCompletion(app, ownerAuth, courseId, "attempt-1");
    const module = db.modules.find((m) => m.outlineVersionId === versionId)!;

    const strangerAuth = await signInAsMock(app, "outline-ws-stranger@example.com");

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/outline/modules/${module.id}`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({ title: "Hostile edit" });
    expect(editRes.status).toBe(404);

    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/outline-versions/${versionId}/restore`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken);
    expect(restoreRes.status).toBe(404);

    const quoteRes = await request(app)
      .post(`/api/generation/courses/${courseId}/quotes`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({ stage: "outline_module", stageInput: { moduleId: module.id } });
    expect(quoteRes.status).toBe(404);

    // The owner's own module is untouched.
    expect(db.modules.find((m) => m.id === module.id)!.title).not.toBe("Hostile edit");
  });

  it("manual module/lesson/topic edits never create a GenerationJob or reserve credits", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-credits@example.com");
    const workspaceId = workspaceIdFor("outline-credits@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    const module = db.modules.find((m) => m.outlineVersionId === versionId)!;

    const jobsBefore = db.generationJobs.length;
    const balanceBefore = await getBalance(workspaceId);

    await request(app)
      .patch(`/api/courses/${courseId}/outline/modules/${module.id}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Free edit" });

    expect(db.generationJobs.length).toBe(jobsBefore);
    const balanceAfter = await getBalance(workspaceId);
    expect(balanceAfter.availableCredits).toBe(balanceBefore.availableCredits);
    expect(balanceAfter.reservedCredits).toBe(balanceBefore.reservedCredits);
  });

  it("a scoped module regeneration quote uses the existing backend flat-rate quote infrastructure (not a frontend-computed price)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-quote@example.com");
    const workspaceId = workspaceIdFor("outline-quote@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);
    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    const module = db.modules.find((m) => m.outlineVersionId === versionId)!;

    const quoteRes = await request(app)
      .post(`/api/generation/courses/${courseId}/quotes`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ stage: "outline_module", stageInput: { moduleId: module.id } });
    expect(quoteRes.status).toBe(201);
    expect(quoteRes.body.quote.estimatedCredits).toBe(100); // Same flat-rate-v0 model every other stage uses.
    expect(quoteRes.body.quote.costDriversJson.stageInput.moduleId).toBe(module.id);
  });
});

describe("Outline output validation (Task 4 hardening)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  /**
   * handleOutlineSuccess must reject provider output with zero modules
   * BEFORE persisting anything - "a course outline needs at least one
   * module" is a Task 4 domain invariant, not just a mock-provider
   * convention. Forces the mock provider's dedicated test hook (see
   * mockProvider.ts) to return no modules, then verifies the same
   * FAILED_VALIDATION/credit-release path research/strategy already use.
   */
  it("rejects outline output with no modules, releases credits, and leaves no OutlineVersion row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-no-modules@example.com");
    const workspaceId = workspaceIdFor("outline-no-modules@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);

    const quoteRes = await createOutlineQuote(app, auth, courseId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);

    const jobRecord = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    jobRecord.inputSnapshot = { ...(jobRecord.inputSnapshot as object), forceOutlineNoModules: true };

    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(jobRes.body.job.id);
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(finishedJob.errorCode).toBe("VALIDATION_FAILED");
    expect(finishedJob.targetType).toBeNull();
    expect(finishedJob.targetId).toBeNull();

    expect(db.outlineVersions).toHaveLength(0);
    expect(db.modules).toHaveLength(0);
    expect(db.lessons).toHaveLength(0);

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
    expect(db.creditLedgerEntries.some((e) => e.jobId === jobRes.body.job.id && e.type === "CHARGE")).toBe(false);
    const releaseEntry = db.creditLedgerEntries.find((e) => e.jobId === jobRes.body.job.id && e.type === "RELEASE");
    expect(releaseEntry).toBeDefined();
  });

  /** Same invariant, the other way it can be violated: a module with zero lessons. */
  it("rejects outline output whose module has no lessons, releases credits, and leaves no OutlineVersion row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-empty-module@example.com");
    const workspaceId = workspaceIdFor("outline-empty-module@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);

    const quoteRes = await createOutlineQuote(app, auth, courseId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);

    const jobRecord = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    jobRecord.inputSnapshot = { ...(jobRecord.inputSnapshot as object), forceOutlineEmptyModuleLessons: true };

    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(jobRes.body.job.id);
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(finishedJob.errorCode).toBe("VALIDATION_FAILED");

    expect(db.outlineVersions).toHaveLength(0);
    expect(db.modules).toHaveLength(0);

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
  });

  /** A forced generic provider failure (not an output-validation issue) maps to FAILED, not FAILED_VALIDATION. */
  it("maps a forced generic provider failure on the outline stage to FAILED (not FAILED_VALIDATION) and releases credits", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-generic-failure@example.com");
    const workspaceId = workspaceIdFor("outline-generic-failure@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);

    const quoteRes = await createOutlineQuote(app, auth, courseId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);

    const jobRecord = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    jobRecord.inputSnapshot = { ...(jobRecord.inputSnapshot as object), forceFailure: true };

    const claimed = await claimNextJob("worker-1");
    await runClaimedJob(claimed!);

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED");
    expect(finishedJob.errorCode).toBe("PROVIDER_FAILURE");
    expect(db.outlineVersions).toHaveLength(0);

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
  });
});

describe("Outline staleness cascade (Task 4)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  async function confirmCanonicalBrief(app: Express, auth: AuthedContext, courseId: string, versionId: string) {
    return request(app)
      .post(`/api/courses/${courseId}/canonical-brief/${versionId}/confirm`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`) });
  }

  function seedPendingCanonicalBrief(courseId: string, version: number) {
    const id = `cbv-${courseId}-v${version}`;
    db.canonicalBriefVersions.push({
      id,
      courseId,
      version,
      basisBriefVersionId: ensureIntakeSnapshot(courseId),
      contentJson: {},
      aiAnalysisJson: null,
      status: "IN_REVIEW",
      confirmedAt: null,
      createdAt: new Date(),
    });
    return id;
  }

  /**
   * Requirement 1 + 2: confirming a new Canonical Brief supersedes both the
   * Strategy version an Outline was built from and the Outline itself.
   * These two are tested together because, in the real app, Strategy can
   * currently only go stale via this same canonical-brief-confirm cascade -
   * so superseding the Strategy an Outline depends on and confirming a new
   * Canonical Brief are the same triggering event.
   */
  it("marks a live Outline STALE when its Canonical Brief is superseded, and marks its Strategy version STALE too", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-stale-brief-and-strategy@example.com");
    const workspaceId = workspaceIdFor("outline-stale-brief-and-strategy@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefV1 = seedApprovedCanonicalBrief(courseId, 1);
    const strategyV1 = seedApprovedStrategy(courseId, briefV1);

    const { versionId } = await runOutlineToCompletion(app, auth, courseId, "attempt-1");
    expect(db.outlineVersions.find((v) => v.id === versionId)?.status).toBe("IN_REVIEW");
    expect(db.outlineVersions.find((v) => v.id === versionId)?.strategyVersionId).toBe(strategyV1);

    const briefV2 = seedPendingCanonicalBrief(courseId, 2);
    const confirmRes = await confirmCanonicalBrief(app, auth, courseId, briefV2);
    expect(confirmRes.status).toBe(200);

    expect(db.strategyVersions.find((v) => v.id === strategyV1)?.approvalStatus).toBe("STALE");
    expect(db.outlineVersions.find((v) => v.id === versionId)?.status).toBe("STALE");
  });

  /**
   * Requirement 3: Research is optional for Outline, so staleness only
   * propagates through an Outline's own researchRunId - never merely
   * because some ResearchRun for the course went stale. `outlineB`
   * explicitly references the ResearchRun that is about to go stale and
   * must become STALE; `outlineA` is seeded already against the canonical
   * brief being confirmed (so the "built from an old brief" rule can't be
   * what stales it either) and never referenced any ResearchRun, isolating
   * that the Research-specific rule only fires for an Outline that actually
   * depends on that run.
   */
  it("stales an Outline that explicitly references a stale-going ResearchRun, but not an Outline with researchRunId: null", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-stale-research@example.com");
    const courseId = await createCourse(app, auth);
    const briefV1 = seedApprovedCanonicalBrief(courseId, 1);
    const strategyV1 = seedApprovedStrategy(courseId, briefV1);

    const researchRunId = `rr-${courseId}-v1`;
    db.researchRuns.push({
      id: researchRunId,
      courseId,
      canonicalBriefVersionId: briefV1,
      generationJobId: null,
      version: 1,
      scopeJson: null,
      status: "IN_REVIEW",
      createdAt: new Date(),
    });

    const briefV2 = seedPendingCanonicalBrief(courseId, 2);

    const outlineBId = `ov-${courseId}-b`;
    db.outlineVersions.push({
      id: outlineBId,
      courseId,
      canonicalBriefVersionId: briefV1,
      researchRunId, // explicitly depends on the research run that will go stale
      strategyVersionId: strategyV1,
      generationJobId: null,
      version: 1,
      title: "Outline that used research",
      summary: null,
      status: "IN_REVIEW",
      totalDuration: null,
      createdAt: new Date(),
    });
    const outlineAId = `ov-${courseId}-a`;
    db.outlineVersions.push({
      id: outlineAId,
      courseId,
      // Already built from the brief about to be confirmed, so the "stale
      // canonical brief" rule cannot be why this one would (incorrectly) go
      // stale either.
      canonicalBriefVersionId: briefV2,
      researchRunId: null, // never used Research
      strategyVersionId: null,
      generationJobId: null,
      version: 2,
      title: "Outline that never used research",
      summary: null,
      status: "IN_REVIEW",
      totalDuration: null,
      createdAt: new Date(),
    });

    const confirmRes = await confirmCanonicalBrief(app, auth, courseId, briefV2);
    expect(confirmRes.status).toBe(200);

    expect(db.researchRuns.find((r) => r.id === researchRunId)?.status).toBe("STALE");
    expect(db.outlineVersions.find((v) => v.id === outlineBId)?.status).toBe("STALE");
    expect(db.outlineVersions.find((v) => v.id === outlineAId)?.status).toBe("IN_REVIEW");
  });

  /**
   * Requirement 5: an OutlineVersion already in a terminal, non-live status
   * (not IN_REVIEW/APPROVED/WAIVED) must never be touched by the cascade -
   * not flipped to STALE, and not left in some other altered state.
   */
  it("does not touch an OutlineVersion that is already in a terminal, non-live status", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-terminal-untouched@example.com");
    const courseId = await createCourse(app, auth);
    const briefV1 = seedApprovedCanonicalBrief(courseId, 1);
    const strategyV1 = seedApprovedStrategy(courseId, briefV1);

    const terminalOutlineId = `ov-${courseId}-terminal`;
    db.outlineVersions.push({
      id: terminalOutlineId,
      courseId,
      canonicalBriefVersionId: briefV1,
      researchRunId: null,
      strategyVersionId: strategyV1,
      generationJobId: null,
      version: 1,
      title: "A terminal outline",
      summary: null,
      status: "FAILED", // Not in the live set (IN_REVIEW/APPROVED/WAIVED).
      totalDuration: null,
      createdAt: new Date(),
    });

    const briefV2 = seedPendingCanonicalBrief(courseId, 2);
    const confirmRes = await confirmCanonicalBrief(app, auth, courseId, briefV2);
    expect(confirmRes.status).toBe(200);

    // Left exactly as it was - the cascade never flips a terminal status to
    // STALE (even though its Strategy, strategyV1, does go stale).
    expect(db.strategyVersions.find((v) => v.id === strategyV1)?.approvalStatus).toBe("STALE");
    expect(db.outlineVersions.find((v) => v.id === terminalOutlineId)?.status).toBe("FAILED");
  });

  /**
   * Regeneration/history check tied to the cascade: an older, already-STALE
   * Outline version must stay STALE (not revived), while a newer live
   * version built against the same now-superseded brief/strategy also goes
   * STALE - preserving historical versions rather than overwriting them.
   */
  it("preserves an already-STALE historical Outline version and stales the newer live version independently", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "outline-history-preserved@example.com");
    const courseId = await createCourse(app, auth);
    const briefV1 = seedApprovedCanonicalBrief(courseId, 1);
    const strategyV1 = seedApprovedStrategy(courseId, briefV1);

    const oldStaleOutlineId = `ov-${courseId}-old`;
    db.outlineVersions.push({
      id: oldStaleOutlineId,
      courseId,
      canonicalBriefVersionId: briefV1,
      researchRunId: null,
      strategyVersionId: strategyV1,
      generationJobId: null,
      version: 1,
      title: "An already-stale historical outline",
      summary: null,
      status: "STALE",
      totalDuration: null,
      createdAt: new Date(),
    });
    const newLiveOutlineId = `ov-${courseId}-new`;
    db.outlineVersions.push({
      id: newLiveOutlineId,
      courseId,
      canonicalBriefVersionId: briefV1,
      researchRunId: null,
      strategyVersionId: strategyV1,
      generationJobId: null,
      version: 2,
      title: "A newer, still-live outline built from the same (soon superseded) inputs",
      summary: null,
      status: "APPROVED",
      totalDuration: null,
      createdAt: new Date(),
    });

    const briefV2 = seedPendingCanonicalBrief(courseId, 2);
    const confirmRes = await confirmCanonicalBrief(app, auth, courseId, briefV2);
    expect(confirmRes.status).toBe(200);

    // Both rows still exist (nothing deleted/overwritten) - history preserved.
    expect(db.outlineVersions.find((v) => v.id === oldStaleOutlineId)?.status).toBe("STALE");
    expect(db.outlineVersions.find((v) => v.id === newLiveOutlineId)?.status).toBe("STALE");
    expect(db.outlineVersions).toHaveLength(2);
  });
});
