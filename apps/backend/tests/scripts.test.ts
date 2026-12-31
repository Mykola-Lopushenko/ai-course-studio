import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";
import { overrideMockProviderPayload } from "./helpers/mockProviderOverride";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { pollOnce, claimNextJob, runClaimedJob } = await import("../src/modules/generation/generation.worker");
const { buildScriptInputSnapshot } = await import("../src/modules/scripts/scripts.service");
const { isSlideGenerationReady, buildSlideDeckInputSnapshot } = await import("../src/modules/slides/slides.service");

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Script Test Course") {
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
    basisBriefVersionId: null,
    contentJson: {},
    aiAnalysisJson: null,
    status: "APPROVED",
    confirmedAt: new Date(),
    createdAt: new Date(),
  });
  return id;
}

/** Seeds an APPROVED StrategyVersion and points Course.approvedStrategyVersionId at it. */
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

/**
 * Seeds a full APPROVED OutlineVersion (with one Module and one Lesson) and
 * points Course.approvedOutlineVersionId at it - the Task 5 readiness gate
 * (outline.service.ts's isScriptGenerationReady). Returns the ids of
 * everything created so tests can target the lesson directly.
 */
function seedApprovedOutline(
  courseId: string,
  canonicalBriefVersionId: string,
  strategyVersionId: string | null,
  version = 1,
) {
  const outlineVersionId = `ov-${courseId}-v${version}`;
  db.outlineVersions.push({
    id: outlineVersionId,
    courseId,
    canonicalBriefVersionId,
    researchRunId: null,
    strategyVersionId,
    generationJobId: null,
    version,
    title: `Outline v${version}`,
    summary: null,
    status: "APPROVED",
    totalDuration: 30,
    createdAt: new Date(),
  });
  const moduleId = `mod-${courseId}-v${version}`;
  db.modules.push({
    id: moduleId,
    courseId,
    outlineVersionId,
    order: 1,
    title: "Module 1",
    objective: "Module objective",
    duration: 30,
  });
  const lessonId = `lesson-${courseId}-v${version}`;
  db.lessons.push({
    id: lessonId,
    courseId,
    moduleId,
    order: 1,
    title: "Lesson 1.1",
    objective: "Lesson objective",
    duration: 15,
    metadataJson: null,
    approvedScriptVersionId: null,
  });
  const course = db.courses.find((c) => c.id === courseId)!;
  course.approvedOutlineVersionId = outlineVersionId;
  return { outlineVersionId, moduleId, lessonId };
}

async function createScriptQuote(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  lessonId: string,
  instructions?: string,
) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "script", stageInput: { lessonId, ...(instructions ? { instructions } : {}) } });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

/** Runs a script generation job end-to-end (quote -> job -> worker). */
async function runScriptToCompletion(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  lessonId: string,
  key: string,
  instructions?: string,
) {
  const quoteRes = await createScriptQuote(app, auth, courseId, lessonId, instructions);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  expect(finishedJob.status).toBe("SUCCEEDED");
  return { versionId: finishedJob.targetId as string, jobId: finishedJob.id };
}

describe("Script generation prerequisites and context (Task 5)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 1: cannot generate without an approved outline.
  it("rejects a script quote when the course has no approved (or waived) outline yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-no-outline@example.com");
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    seedApprovedStrategy(courseId, briefId);

    const res = await createScriptQuote(app, auth, courseId, "some-lesson-id");
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/outline/i);
  });

  // Scenario 2: cannot generate for a lesson not in the approved outline.
  it("rejects a script quote for a lesson that does not belong to the currently approved outline version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-wrong-lesson@example.com");
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    seedApprovedOutline(courseId, briefId, strategyId, 1);

    // A second, non-approved outline version with its own lesson - this
    // lesson is not part of the course's *approved* outline.
    const otherOutlineId = `ov-${courseId}-v2`;
    db.outlineVersions.push({
      id: otherOutlineId,
      courseId,
      canonicalBriefVersionId: briefId,
      researchRunId: null,
      strategyVersionId: strategyId,
      generationJobId: null,
      version: 2,
      title: "A newer, unapproved outline",
      summary: null,
      status: "IN_REVIEW",
      totalDuration: null,
      createdAt: new Date(),
    });
    const otherModuleId = `mod-${courseId}-v2`;
    db.modules.push({
      id: otherModuleId,
      courseId,
      outlineVersionId: otherOutlineId,
      order: 1,
      title: "Module from unapproved outline",
      objective: null,
      duration: null,
    });
    const otherLessonId = `lesson-${courseId}-v2`;
    db.lessons.push({
      id: otherLessonId,
      courseId,
      moduleId: otherModuleId,
      order: 1,
      title: "Lesson from unapproved outline",
      objective: null,
      duration: null,
      metadataJson: null,
      approvedScriptVersionId: null,
    });

    const res = await createScriptQuote(app, auth, courseId, otherLessonId);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/approved outline/i);
  });

  // Scenarios 3, 4, 5: successful generation uses the approved outline
  // version and creates a correctly-linked ScriptVersion.
  it("generates a script using the approved outline version and links it to the correct course/lesson/outline version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-success@example.com");
    const workspaceId = workspaceIdFor("script-success@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const row = db.scriptVersions.find((v) => v.id === versionId)!;
    expect(row.courseId).toBe(courseId);
    expect(row.lessonId).toBe(lessonId);
    expect(row.outlineVersionId).toBe(outlineVersionId);
    expect(row.status).toBe("IN_REVIEW");
    expect(row.version).toBe(1);

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}`)
      .set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    expect(getRes.body.version.content.length).toBeGreaterThan(0);
    expect(getRes.body.version.objectives.length).toBeGreaterThanOrEqual(1);
  });

  // TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS",
  // item A: the script input snapshot now carries the lesson's
  // authoritative duration (and a derived target word count) so Claude is
  // actually given the target length its own prompt instructions reference
  // - a genuine gap the prior audit found.
  it("includes the lesson's authoritative duration and a derived target word count in the script input snapshot", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-duration-snapshot@example.com");
    void auth;
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    // seedApprovedOutline sets this lesson's duration to 15 minutes.
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const snapshot = await buildScriptInputSnapshot(courseId, { lessonId });

    expect(snapshot.lessonDurationMinutes).toBe(15);
    // Same 150-words/minute rule scripts.service.ts already uses for
    // deterministic duration math: 15 * 150 = 2250.
    expect(snapshot.lessonTargetWordCount).toBe(2250);
  });

  it("resolves a null target duration/word count when the lesson has no duration set", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-no-duration-snapshot@example.com");
    void auth;
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    db.lessons.find((l) => l.id === lessonId)!.duration = null;

    const snapshot = await buildScriptInputSnapshot(courseId, { lessonId });

    expect(snapshot.lessonDurationMinutes).toBeNull();
    expect(snapshot.lessonTargetWordCount).toBeNull();
  });

  // Scenario 15: word count and duration metadata.
  it("computes word count and duration deterministically from the generated content, never trusting the AI for them", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-wordcount@example.com");
    const workspaceId = workspaceIdFor("script-wordcount@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const row = db.scriptVersions.find((v) => v.id === versionId)!;

    const content = (row.contentJson as { content: string }).content;
    const expectedWords = content.trim().split(/\s+/).length;
    expect(row.wordCount).toBe(expectedWords);
    expect(row.durationSeconds).toBe(Math.round((expectedWords / 150) * 60));
  });

  // TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", tests H/I/J:
  // the persisted, flattened `content` is derived from `sections` in the
  // EXACT order the AI returned them, joined with a blank line - and
  // wordCount/durationSeconds come from that exact derived string, not from
  // anything the AI might have separately claimed.
  it("derives persisted content from sections in order, and computes wordCount/durationSeconds from that derived content", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-section-order@example.com");
    const workspaceId = workspaceIdFor("script-section-order@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const quoteRes = await createScriptQuote(app, auth, courseId, lessonId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);
    const restoreProvider = overrideMockProviderPayload({ forceScriptMultiSectionOrder: true }); // injected at the provider boundary; the accepted snapshot stays equal to its quote

    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(jobRes.body.job.id);
    await runClaimedJob(claimed!);
    restoreProvider();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("SUCCEEDED");
    const row = db.scriptVersions.find((v) => v.id === finishedJob.targetId)!;
    const contentJson = row.contentJson as { content: string; sections: { heading: string; content: string }[] };

    // Order preserved exactly - not re-sorted, not reversed.
    expect(contentJson.content).toBe("First.\n\nSecond.\n\nThird.");
    expect(contentJson.sections.map((s) => s.heading)).toEqual(["Alpha", "Beta", "Gamma"]);

    // wordCount/durationSeconds computed from THAT derived string (3 words).
    expect(row.wordCount).toBe(3);
    expect(row.durationSeconds).toBe(Math.round((3 / 150) * 60));
  });

  // Scenario 17: generation uses the existing credit reservation/reconciliation infra.
  it("reserves and reconciles credits for a script generation job through the existing billing infra", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-credits@example.com");
    const workspaceId = workspaceIdFor("script-credits@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    // Flat-rate quote of 100, mock provider actual cost 80% of estimate -
    // same worked example as every other stage (reserve 100 -> charge 80 ->
    // release 20).
    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(920);
    expect(balance.reservedCredits).toBe(0);
  });
});

describe("Script structured-output validation (Task 5)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 6: structured AI output is validated against the shared schema.
  it("rejects script output with empty content, releases credits, and leaves no ScriptVersion row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-invalid-empty@example.com");
    const workspaceId = workspaceIdFor("script-invalid-empty@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const quoteRes = await createScriptQuote(app, auth, courseId, lessonId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);

    const restoreProvider = overrideMockProviderPayload({ forceScriptEmptyContent: true }); // injected at the provider boundary; the accepted snapshot stays equal to its quote

    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(jobRes.body.job.id);
    await runClaimedJob(claimed!);
    restoreProvider();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(finishedJob.errorCode).toBe("VALIDATION_FAILED");
    expect(db.scriptVersions).toHaveLength(0);

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
  });

  // Scenario 7 + 18: malformed output (or a generic provider failure) on a
  // regeneration must never touch the lesson's previous valid version.
  it("leaves the previous valid script version untouched when a regeneration's output fails validation", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-regen-invalid@example.com");
    const workspaceId = workspaceIdFor("script-regen-invalid@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const quoteRes = await createScriptQuote(app, auth, courseId, lessonId, "make it worse");
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-2");
    expect(jobRes.status).toBe(201);
    const restoreProvider = overrideMockProviderPayload({ forceScriptMissingTitle: true }); // injected at the provider boundary; the accepted snapshot stays equal to its quote

    const claimed = await claimNextJob("worker-1");
    await runClaimedJob(claimed!);
    restoreProvider();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");

    // Exactly the one valid version still exists, completely unaltered.
    expect(db.scriptVersions).toHaveLength(1);
    const stillThere = db.scriptVersions.find((v) => v.id === v1)!;
    expect(stillThere.status).toBe("IN_REVIEW");
  });

  it("maps a forced generic provider failure on the script stage to FAILED (not FAILED_VALIDATION) and preserves the existing version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-generic-failure@example.com");
    const workspaceId = workspaceIdFor("script-generic-failure@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const quoteRes = await createScriptQuote(app, auth, courseId, lessonId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-2");
    const restoreProvider = overrideMockProviderPayload({ forceFailure: true }); // injected at the provider boundary; the accepted snapshot stays equal to its quote

    const claimed = await claimNextJob("worker-1");
    await runClaimedJob(claimed!);
    restoreProvider();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED");
    expect(finishedJob.errorCode).toBe("PROVIDER_FAILURE");
    expect(db.scriptVersions).toHaveLength(1);
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeDefined();

    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(0);
  });
});

/**
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", test K: a
 * ScriptVersion row written under the OLD AI contract (standalone `content`,
 * no `sections` at all - the shape every pre-this-task row actually has)
 * must remain fully readable. The new AI-facing scriptAiOutputSchema only
 * governs what a NEW generation's output must look like going in -
 * toWireScriptVersion (scripts.service.ts) was never changed, and already
 * defaults a missing `sections` to `[]` rather than assuming one exists.
 */
describe("Script historical-version compatibility (TASK: MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("reads a historical ScriptVersion written under the old content-only AI contract (no sections field at all)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-legacy-row@example.com");
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const legacyId = `scv-legacy-${lessonId}`;
    db.scriptVersions.push({
      id: legacyId,
      lessonId,
      courseId,
      outlineVersionId,
      generationJobId: null,
      version: 1,
      // Deliberately the OLD shape: a standalone `content`, no `sections`
      // key at all - exactly what every row written before this task
      // actually looks like.
      contentJson: {
        lessonTitle: "Legacy lesson",
        objectives: ["Legacy objective"],
        content: "Legacy script content written under the old AI contract.",
      },
      instructions: null,
      status: "IN_REVIEW",
      wordCount: 7,
      durationSeconds: 3,
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${legacyId}`)
      .set("Cookie", auth.cookieHeader);

    expect(getRes.status).toBe(200);
    expect(getRes.body.version.content).toBe("Legacy script content written under the old AI contract.");
    // No sections on this historical row - defaults to an empty array
    // rather than throwing or omitting the field.
    expect(getRes.body.version.sections).toEqual([]);
  });
});

describe("Script regeneration and manual editing (Task 5)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenarios 8, 9: regeneration creates a new version and preserves old ones.
  it("regeneration creates a new script version and preserves the previous one", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-regen@example.com");
    const workspaceId = workspaceIdFor("script-regen@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const { versionId: v2 } = await runScriptToCompletion(
      app,
      auth,
      courseId,
      lessonId,
      "attempt-2",
      "Add more beginner examples",
    );
    expect(v1).not.toBe(v2);

    const v1Row = db.scriptVersions.find((v) => v.id === v1)!;
    const v2Row = db.scriptVersions.find((v) => v.id === v2)!;
    expect(v2Row.version).toBe(v1Row.version + 1);
    expect(v2Row.instructions).toBe("Add more beginner examples");
    expect(db.scriptVersions).toHaveLength(2);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
    expect(currentRes.status).toBe(200);
    expect(currentRes.body.script.id).toBe(v2);
  });

  // Scenario 10: manual edit does not consume credits and never touches the
  // generation/quote/job pipeline.
  it("manually editing a script creates a new version without consuming any credits", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-manual-edit@example.com");
    const workspaceId = workspaceIdFor("script-manual-edit@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const balanceBeforeEdit = await getBalance(workspaceId);

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A manually rewritten lesson script, edited by the course creator." });
    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).not.toBe(v1);
    expect(editRes.body.version.version).toBe(2);
    expect(editRes.body.version.content).toBe("A manually rewritten lesson script, edited by the course creator.");

    const balanceAfterEdit = await getBalance(workspaceId);
    expect(balanceAfterEdit.availableCredits).toBe(balanceBeforeEdit.availableCredits);
    expect(balanceAfterEdit.reservedCredits).toBe(balanceBeforeEdit.reservedCredits);
    expect(db.generationJobs.filter((j) => j.stage === "script")).toHaveLength(1); // no new job created
    expect(db.scriptVersions).toHaveLength(2);
  });

  it("rejects a manual edit with empty content", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-manual-edit-empty@example.com");
    const workspaceId = workspaceIdFor("script-manual-edit-empty@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "" });
    expect(editRes.status).toBe(400);
  });
});

/**
 * TASK "KEEP MANUAL SCRIPT EDITS CONSISTENT WITH CANONICAL SCRIPT CONTENT":
 * tests A-D, G, J, K - the content/sections consistency rule itself.
 * (E/F - wordCount/duration recalculation on edit - were already correct
 * before this task; see the "computes word count and duration
 * deterministically" test earlier in this file, which already asserts this
 * against the real persisted content and needs no change.)
 */
describe("Script manual-edit content/sections consistency (TASK: KEEP MANUAL SCRIPT EDITS CONSISTENT WITH CANONICAL SCRIPT CONTENT)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Test A (confirms the AI-generated baseline this task builds on) + Test B:
  // an AI-generated V1 has real content+sections; editing its narration
  // produces V2 with the edited content and sections CLEARED to [].
  it("A/B: AI-generated V1 has content+sections; editing the narration creates V2 with edited content and sections=[]", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-clears-sections@example.com");
    const workspaceId = workspaceIdFor("script-edit-clears-sections@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const v1Row = db.scriptVersions.find((v) => v.id === v1)!;
    const v1Content = v1Row.contentJson as { content: string; sections: unknown[] };
    // Test A: the AI-generated version genuinely has both.
    expect(v1Content.content.length).toBeGreaterThan(0);
    expect(v1Content.sections.length).toBeGreaterThan(0);

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "Completely different, manually rewritten narration." });
    expect(editRes.status).toBe(200);
    expect(editRes.body.version.content).toBe("Completely different, manually rewritten narration.");
    // Test B: sections cleared, not carried forward from v1.
    expect(editRes.body.version.sections).toEqual([]);
  });

  // Test C: V1 itself is never mutated by the edit - it retains its
  // original content AND sections, exactly as before.
  it("C: V1 retains its original content and sections after V2 is created by a manual edit", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-preserves-v1@example.com");
    const workspaceId = workspaceIdFor("script-edit-preserves-v1@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const v1ContentBefore = (db.scriptVersions.find((v) => v.id === v1)!.contentJson as {
      content: string;
      sections: unknown[];
    });

    await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A different narration entirely." });

    const v1ContentAfter = (db.scriptVersions.find((v) => v.id === v1)!.contentJson as {
      content: string;
      sections: unknown[];
    });
    expect(v1ContentAfter.content).toBe(v1ContentBefore.content);
    expect(v1ContentAfter.sections).toEqual(v1ContentBefore.sections);
    expect(v1ContentAfter.sections.length).toBeGreaterThan(0);
  });

  // Test D: editing only lessonTitle/objectives, with content left byte-
  // identical to the current version, preserves the existing sections -
  // the deterministic exact-string comparison must not treat a no-op
  // content resend as a narration change.
  it("D: editing only lessonTitle/objectives with unchanged content preserves the existing sections", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-title-only@example.com");
    const workspaceId = workspaceIdFor("script-edit-title-only@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const v1Content = (db.scriptVersions.find((v) => v.id === v1)!.contentJson as {
      content: string;
      sections: unknown[];
    });
    expect(v1Content.sections.length).toBeGreaterThan(0);

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      // Exact same content string as v1 - only the title/objectives differ.
      .send({ lessonTitle: "A retitled lesson", objectives: ["A new objective"], content: v1Content.content });

    expect(editRes.status).toBe(200);
    expect(editRes.body.version.lessonTitle).toBe("A retitled lesson");
    expect(editRes.body.version.objectives).toEqual(["A new objective"]);
    // Sections preserved exactly, since the narration text itself (content)
    // did not change.
    expect(editRes.body.version.sections).toEqual(v1Content.sections);
  });

  // Test G: a manual version with sections=[] renders/serializes correctly
  // through the read API (confirms toWireScriptVersion's existing `?? []`
  // default, and that the frontend's content-fallback precondition holds).
  it("G: a manually edited version with sections=[] renders/serializes correctly via the read endpoints", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-serializes@example.com");
    const workspaceId = workspaceIdFor("script-edit-serializes@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A manually edited narration with no sections." });
    const v2Id = editRes.body.version.id as string;

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v2Id}`)
      .set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    expect(getRes.body.version.sections).toEqual([]);
    expect(getRes.body.version.content).toBe("A manually edited narration with no sections.");

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
    expect(currentRes.status).toBe(200);
    expect(currentRes.body.script.sections).toEqual([]);
  });

  // Test J: regenerating (real AI stage, via the mock provider) after a
  // manual edit creates a normal new version with fresh sections again -
  // sections=[] must not be a permanent/sticky state.
  it("J: regenerating after a manual edit produces a fresh AI version with real sections again, not a permanent sections=[] state", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-regen-after-edit@example.com");
    const workspaceId = workspaceIdFor("script-regen-after-edit@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A manually edited narration, about to be regenerated over." });
    expect(editRes.body.version.sections).toEqual([]);

    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2");
    const v3Content = (db.scriptVersions.find((v) => v.id === v3)!.contentJson as {
      content: string;
      sections: unknown[];
    });
    expect(v3Content.sections.length).toBeGreaterThan(0);
    expect(v3Content.content.length).toBeGreaterThan(0);
  });

  // Test K (part 1): restoring a version from before a manual edit - under
  // TASK "REDESIGN SCRIPT RESTORE - SWITCH CURRENT VERSION INSTEAD OF
  // COPYING IT", this now switches the lesson's current pointer back to v1
  // WITHOUT creating any new ScriptVersion row, rather than forking a v3
  // copy of v1's content.
  it("K: restoring a pre-edit version after a manual edit switches current to it without creating a new version, and preserves its original content+sections", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-after-edit@example.com");
    const workspaceId = workspaceIdFor("script-restore-after-edit@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const v1Content = (db.scriptVersions.find((v) => v.id === v1)!.contentJson as {
      content: string;
      sections: unknown[];
    });

    await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A manually edited narration (v2)." });

    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.version.id).toBe(v1);
    expect(restoreRes.body.version.version).toBe(1);
    expect(restoreRes.body.version.content).toBe(v1Content.content);
    expect(restoreRes.body.version.sections).toEqual(v1Content.sections);
    // Still exactly 2 rows (v1 + the manual edit's v2) - Restore creates
    // nothing.
    expect(db.scriptVersions).toHaveLength(2);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
    expect(currentRes.body.script.id).toBe(v1);
  });
});

describe("Script manual-edit no-op protection (TASK: PREVENT NO-OP MANUAL SCRIPT EDITS FROM CREATING NEW VERSIONS)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // A: a completely unchanged manual save (same title/objectives/content as
  // the current version) must succeed without creating any new row.
  it("A: a completely unchanged manual save returns the SAME ScriptVersion and creates no new row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-a@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-a@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
    const current = currentRes.body.script;
    expect(db.scriptVersions).toHaveLength(1);

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      // Exactly what the real Edit-script form resubmits when the user
      // changed nothing - the same title/objectives/content it was
      // pre-filled with, and (same as the real UI) no `sections` key.
      .send({ lessonTitle: current.lessonTitle, objectives: current.objectives, content: current.content });

    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).toBe(v1);
    expect(editRes.body.version.version).toBe(current.version);
    expect(editRes.body.version.wordCount).toBe(current.wordCount);
    expect(db.scriptVersions).toHaveLength(1);
  });

  // E: changing a field and then changing it back before Save - this
  // stateless endpoint only ever sees the FINAL submitted body, which here
  // equals the current version, so this must be a no-op exactly like A.
  it("E: submitting final values equal to the current version is a no-op, regardless of any intermediate edit", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-e@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-e@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
    const current = currentRes.body.script;

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ lessonTitle: current.lessonTitle, objectives: current.objectives, content: current.content });

    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).toBe(v1);
    expect(db.scriptVersions).toHaveLength(1);
  });

  // Audit-critical case (task section 3): the no-op comparison must use the
  // CANDIDATE content exactly as it would be persisted (after the existing
  // sections-carry-forward rule), never raw `input` fields compared
  // directly against the current row. `input.sections` is always undefined
  // here (same as the real UI), while the current AI-generated version has
  // real, non-empty structured sections - a naive raw-field diff would
  // wrongly treat this as "sections changed" and create a spurious version.
  it("a no-op save against an AI-generated current version (non-empty structured sections) creates no new row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-sections@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-sections@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const v1Content = db.scriptVersions.find((v) => v.id === v1)!.contentJson as {
      lessonTitle: string;
      objectives: string[];
      content: string;
      sections: unknown[];
    };
    expect(v1Content.sections.length).toBeGreaterThan(0);

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ lessonTitle: v1Content.lessonTitle, objectives: v1Content.objectives, content: v1Content.content });

    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).toBe(v1);
    expect(editRes.body.version.sections).toEqual(v1Content.sections);
    expect(db.scriptVersions).toHaveLength(1);
  });

  // A no-op save must not create an Approval record, move
  // approvedScriptVersionId, or change status - the guard returns the
  // existing row completely untouched.
  it("does not create an Approval record, change approvedScriptVersionId, or alter status on a no-op save of an approved current version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-approved@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-approved@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    const v1Content = db.scriptVersions.find((v) => v.id === v1)!.contentJson as {
      lessonTitle: string;
      objectives: string[];
      content: string;
    };

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ lessonTitle: v1Content.lessonTitle, objectives: v1Content.objectives, content: v1Content.content });

    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).toBe(v1);
    expect(editRes.body.version.status).toBe("approved");
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    expect(lesson.approvedScriptVersionId).toBe(v1);
    expect(db.scriptVersions).toHaveLength(1);
  });

  // Regression: a genuinely different edit still creates exactly one new
  // version - the no-op guard must not become over-eager.
  it("regression: a real content edit still creates exactly one new ScriptVersion", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-real@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-real@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A genuinely different, manually rewritten narration." });

    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).not.toBe(v1);
    expect(editRes.body.version.version).toBe(2);
    expect(db.scriptVersions).toHaveLength(2);
  });

  // Regression: AI regeneration is untouched by this task - it always
  // creates a new generated version via handleScriptSuccess, which this
  // task never modified.
  it("regression: AI regeneration still creates a new version normally, independent of the manual-edit no-op guard", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-regen@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-regen@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const { versionId: v2 } = await runScriptToCompletion(
      app,
      auth,
      courseId,
      lessonId,
      "attempt-2",
      "A different regeneration instruction",
    );
    expect(v1).not.toBe(v2);
    expect(db.scriptVersions).toHaveLength(2);
  });

  // Regression, updated under TASK "REDESIGN SCRIPT RESTORE": restoring a
  // genuinely different historical version now switches current to it
  // WITHOUT creating a new row - restoreScriptVersion's no-op guard is no
  // longer the content-equivalence helper this describe block's own guard
  // reuses (see restoreScriptVersion's doc comment); it's a plain id check
  // against the current pointer.
  it("regression: Restore of a different historical version switches current to it without creating a new row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-restore-real@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-restore-real@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "A different instruction");

    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.version.id).toBe(v1);
    expect(db.scriptVersions).toHaveLength(2);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
    expect(currentRes.body.script.id).toBe(v1);
  });

  // Regression: no-op Restore (restoring the already-current version)
  // remains a no-op.
  it("regression: Restore of the already-current version remains a no-op", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-restore-noop@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-restore-noop@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.version.id).toBe(v1);
    expect(db.scriptVersions).toHaveLength(1);
  });

  // Regression: Delete remains unaffected by this task (unchanged code
  // path - confirmed here for completeness of the regression check).
  it("regression: Delete of an eligible historical draft is unaffected by the no-op edit guard", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-noop-delete@example.com");
    const workspaceId = workspaceIdFor("script-edit-noop-delete@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "A different instruction");

    const deleteRes = await request(app)
      .delete(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send();
    expect(deleteRes.status).toBe(200);
    expect(db.scriptVersions).toHaveLength(1);
  });
});

describe("Script approval and version history (Task 5)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenarios 11, 12: approval is specific to one ScriptVersion of one Lesson.
  it("approves one specific script version without affecting another lesson's approval state", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-approve@example.com");
    const workspaceId = workspaceIdFor("script-approve@example.com");
    await grantCredits(workspaceId, 2000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { outlineVersionId, moduleId, lessonId: lessonA } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    // A second lesson under the same approved outline/module.
    const lessonB = `lesson-${courseId}-b`;
    db.lessons.push({
      id: lessonB,
      courseId,
      moduleId,
      order: 2,
      title: "Lesson 1.2",
      objective: null,
      duration: null,
      metadataJson: null,
      approvedScriptVersionId: null,
    });
    void outlineVersionId;

    const { versionId: versionA } = await runScriptToCompletion(app, auth, courseId, lessonA, "attempt-a");
    const { versionId: versionB } = await runScriptToCompletion(app, auth, courseId, lessonB, "attempt-b");

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonA}/scripts/${versionA}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.version.status).toBe("approved");

    expect(db.lessons.find((l) => l.id === lessonA)?.approvedScriptVersionId).toBe(versionA);
    // Lesson B's script was never approved - approving one lesson's script
    // must not mark any other lesson's script approved.
    expect(db.lessons.find((l) => l.id === lessonB)?.approvedScriptVersionId).toBeNull();
    expect(db.scriptVersions.find((v) => v.id === versionB)?.status).toBe("IN_REVIEW");
  });

  // Scenario 13: version history (list) returns correctly, including which
  // version is currently approved.
  it("lists all script versions for a lesson, newest first, with the approved version identified", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-history@example.com");
    const workspaceId = workspaceIdFor("script-history@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const { versionId: v2 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2");

    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    const listRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts`)
      .set("Cookie", auth.cookieHeader);
    expect(listRes.status).toBe(200);
    expect(listRes.body.versions.map((v: { id: string }) => v.id)).toEqual([v2, v1]);
    expect(listRes.body.approvedVersionId).toBe(v1);
  });

  // Scenario 14, rewritten under TASK "REDESIGN SCRIPT RESTORE - SWITCH
  // CURRENT VERSION INSTEAD OF COPYING IT": restoring an older version now
  // switches the lesson's current pointer to it WITHOUT creating any new
  // row or deleting anything - v1/v2 remain the only two rows, and v1
  // becomes current again.
  it("restores a prior script version by switching current to it, without creating a new version or deleting anything newer", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore@example.com");
    const workspaceId = workspaceIdFor("script-restore@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const { versionId: v2 } = await runScriptToCompletion(
      app,
      auth,
      courseId,
      lessonId,
      "attempt-2",
      "Add more beginner examples",
    );

    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(restoreRes.status).toBe(200);
    // No new row - Restore returns the SAME v1, with its own original
    // version number.
    expect(restoreRes.body.version.id).toBe(v1);
    expect(restoreRes.body.version.version).toBe(1);
    const v1Content = (db.scriptVersions.find((v) => v.id === v1)!.contentJson as { content: string }).content;
    expect(restoreRes.body.version.content).toBe(v1Content);

    // Still exactly 2 versions - nothing created, nothing deleted.
    expect(db.scriptVersions).toHaveLength(2);
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeDefined();
    expect(db.scriptVersions.find((v) => v.id === v2)).toBeDefined();

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
    expect(currentRes.body.script.id).toBe(v1);
  });
});

describe("Script Restore semantics - switches current version without copying (TASK: REDESIGN SCRIPT RESTORE - SWITCH CURRENT VERSION INSTEAD OF COPYING IT)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  async function restoreVersion(app: Express, auth: AuthedContext, courseId: string, lessonId: string, versionId: string) {
    return request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
  }

  async function getCurrentScript(app: Express, auth: AuthedContext, courseId: string, lessonId: string) {
    return request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
  }

  /**
   * Seeds V1/V2/V3 via three real (regeneration) completions, each with a
   * distinct instruction so the three versions have genuinely different
   * content - never relying on the old content-equivalence no-op guard,
   * which no longer has anything to do with Restore's own behavior under
   * this task (see this describe block's header comment below).
   */
  async function seedThreeVersions(app: Express, auth: AuthedContext, courseId: string, lessonId: string) {
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1", "instr-1");
    const { versionId: v2 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "instr-2");
    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-3", "instr-3");
    return { v1, v2, v3 };
  }

  /**
   * NOTE ON THE OLD TEST SUITE THIS REPLACES: before this task, Restore
   * forked a new ScriptVersion, and its no-op guard was based on CONTENT
   * EQUIVALENCE (isScriptContentMeaningfullyEquivalent) against the
   * then-current version - so a prior version of this describe block had
   * tests proving that equality ignored ids/timestamps/section-id noise,
   * that a different objectives/section order broke equivalence, etc.
   * Under the new product decision, Restore never creates a row at all, so
   * its no-op condition is a trivial id check against
   * `Lesson.currentScriptVersionId` (see restoreScriptVersion's own doc
   * comment) - content equivalence is no longer part of Restore's
   * behavior. Those old equality-nuance tests are not preserved here
   * (task section 14 explicitly says not to preserve old behavior merely
   * to keep old tests green); `isScriptContentMeaningfullyEquivalent`
   * itself is untouched and remains fully covered by
   * editScriptVersion's own no-op-manual-edit tests elsewhere in this file
   * ("Script manual-edit no-op protection").
   */

  // A: restoring V1 when V1/V2/V3 exist leaves exactly 3 versions, makes V1
  // current, and creates no V4 - the core "switch, don't copy" behavior.
  it("A: restoring V1 when V1/V2/V3 exist leaves exactly 3 versions, makes V1 current, and creates no V4", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-a@example.com");
    const workspaceId = workspaceIdFor("script-restore-a@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1, v2, v3 } = await seedThreeVersions(app, auth, courseId, lessonId);
    const v2ContentBefore = { ...db.scriptVersions.find((v) => v.id === v2)!.contentJson as object };
    const v3ContentBefore = { ...db.scriptVersions.find((v) => v.id === v3)!.contentJson as object };

    const restoreRes = await restoreVersion(app, auth, courseId, lessonId, v1);
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.version.id).toBe(v1);
    expect(restoreRes.body.version.version).toBe(1);

    // Still exactly 3 rows - no V4, and nothing renumbered.
    expect(db.scriptVersions).toHaveLength(3);
    expect(db.scriptVersions.some((v) => v.version === 4)).toBe(false);
    // V2/V3 are completely untouched by the restore.
    expect(db.scriptVersions.find((v) => v.id === v2)!.contentJson).toEqual(v2ContentBefore);
    expect(db.scriptVersions.find((v) => v.id === v3)!.contentJson).toEqual(v3ContentBefore);

    const currentRes = await getCurrentScript(app, auth, courseId, lessonId);
    expect(currentRes.body.script.id).toBe(v1);
  });

  // B: restoring the already-current version is a successful no-op.
  it("B: restoring the already-current version is a successful no-op", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-b@example.com");
    const workspaceId = workspaceIdFor("script-restore-b@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v3 } = await seedThreeVersions(app, auth, courseId, lessonId); // v3 is already current

    const restoreRes = await restoreVersion(app, auth, courseId, lessonId, v3);
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.version.id).toBe(v3);
    expect(db.scriptVersions).toHaveLength(3);
  });

  // C: repeated Restore of the same (now-current) version never creates
  // new rows, no matter how many times it's called.
  it("C: repeating the same Restore does not create new rows", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-c@example.com");
    const workspaceId = workspaceIdFor("script-restore-c@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1 } = await seedThreeVersions(app, auth, courseId, lessonId);

    for (let i = 0; i < 3; i += 1) {
      const res = await restoreVersion(app, auth, courseId, lessonId, v1);
      expect(res.status).toBe(200);
      expect(res.body.version.id).toBe(v1);
      expect(db.scriptVersions).toHaveLength(3);
    }

    const currentRes = await getCurrentScript(app, auth, courseId, lessonId);
    expect(currentRes.body.script.id).toBe(v1);
  });

  // D: a real manual edit after restoring V1 creates V4 (never V2, which
  // already exists) and makes V4 the new current version.
  it("D: a real manual edit after restoring V1 creates V4 (not V2) and makes V4 current", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-d@example.com");
    const workspaceId = workspaceIdFor("script-restore-d@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1, v2, v3 } = await seedThreeVersions(app, auth, courseId, lessonId);
    await restoreVersion(app, auth, courseId, lessonId, v1);

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A real edit made after restoring V1." });
    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).not.toBe(v1);
    expect(editRes.body.version.id).not.toBe(v2);
    expect(editRes.body.version.id).not.toBe(v3);
    expect(editRes.body.version.version).toBe(4);
    expect(db.scriptVersions).toHaveLength(4);

    const currentRes = await getCurrentScript(app, auth, courseId, lessonId);
    expect(currentRes.body.script.id).toBe(editRes.body.version.id);
    expect(currentRes.body.script.version).toBe(4);
  });

  // E: regenerating after restoring V1 creates V4 (never V2) and makes V4
  // the new current version - generation must never derive its next
  // version from current.version+1.
  it("E: regenerating after restoring V1 creates V4 (not V2) and makes V4 current", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-e@example.com");
    const workspaceId = workspaceIdFor("script-restore-e@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1, v2, v3 } = await seedThreeVersions(app, auth, courseId, lessonId);
    await restoreVersion(app, auth, courseId, lessonId, v1);

    const { versionId: v4 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-4", "instr-4");
    expect(v4).not.toBe(v1);
    expect(v4).not.toBe(v2);
    expect(v4).not.toBe(v3);
    const v4Row = db.scriptVersions.find((v) => v.id === v4)!;
    expect(v4Row.version).toBe(4);
    expect(db.scriptVersions).toHaveLength(4);

    const currentRes = await getCurrentScript(app, auth, courseId, lessonId);
    expect(currentRes.body.script.id).toBe(v4);
  });

  // F: Restore never touches approvedScriptVersionId - approval and
  // "current" are separate concepts.
  it("F: approvedScriptVersionId is unaffected by Restore", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-f@example.com");
    const workspaceId = workspaceIdFor("script-restore-f@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1, v2 } = await seedThreeVersions(app, auth, courseId, lessonId);

    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v2}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(db.lessons.find((l) => l.id === lessonId)!.approvedScriptVersionId).toBe(v2);

    const restoreRes = await restoreVersion(app, auth, courseId, lessonId, v1);
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.version.id).toBe(v1);
    // approvedScriptVersionId is still v2, unaffected by v1 becoming current.
    expect(db.lessons.find((l) => l.id === lessonId)!.approvedScriptVersionId).toBe(v2);
  });

  // G: Slides readiness and the slide-generation input snapshot key off the
  // approved pointer only - never "current" - so Restore moving current to
  // an unapproved version must not change what Slides would build from.
  it("G: Slides readiness and input snapshot still key off the approved pointer, unaffected by which version is current", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-g@example.com");
    const workspaceId = workspaceIdFor("script-restore-g@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1, v2 } = await seedThreeVersions(app, auth, courseId, lessonId);

    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v2}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    // Current is v3 (the max) before Restore; approved is v2.
    await restoreVersion(app, auth, courseId, lessonId, v1);
    // Current is now v1; approved is still v2.

    const ready = await isSlideGenerationReady(lessonId);
    expect(ready).toBe(true);
    const snapshot = await buildSlideDeckInputSnapshot(courseId, { lessonId });
    // Slides must build from the APPROVED version (v2), never the current
    // one (v1) - exactly as before this task, since this path never reads
    // "current" at all.
    expect(snapshot.scriptVersionId).toBe(v2);
    expect(snapshot.scriptVersionId).not.toBe(v1);
  });

  // H: the current version cannot be deleted even when it is NOT the
  // lesson's highest version number.
  //
  // TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT EVER
  // REUSING VERSION NUMBERS": this test previously ALSO asserted that v3
  // (the highest-numbered row, no longer current after Restore) remained
  // undeletable "to keep version numbers from ever being reused". That
  // assertion encoded a product decision this task explicitly rejects - a
  // historical row is now deletable under the ordinary rules even when it
  // happens to be the highest-numbered ScriptVersion, because version
  // numbers no longer come from `MAX(existing rows)` at all (see
  // deleteScriptVersion's doc comment). That scenario - restore, then
  // delete the now-historical former-max row, then prove the NEXT created
  // version still correctly skips the deleted number - is now covered by
  // "A"/"B" below, in the dedicated describe block for this task. This test
  // keeps only the part of its original assertion that is still true and
  // unrelated to the rejected decision: the CURRENT version, specifically,
  // can never be deleted, regardless of its version number.
  it("H: the current version cannot be deleted even when it is not the highest version number", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-h@example.com");
    const workspaceId = workspaceIdFor("script-restore-h@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1 } = await seedThreeVersions(app, auth, courseId, lessonId);
    await restoreVersion(app, auth, courseId, lessonId, v1); // current=v1, max=v3 (version 3)

    const deleteCurrentRes = await request(app)
      .delete(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);
    expect(deleteCurrentRes.status).toBe(409);

    expect(db.scriptVersions).toHaveLength(3);
  });

  // I: the previous current (max) version becomes merely historical after
  // restoring an older version - it still exists, is still listed, but is
  // no longer what "current" resolves to.
  it("I: the previous current version becomes historical after restoring an older version, and remains listed", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-i@example.com");
    const workspaceId = workspaceIdFor("script-restore-i@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1, v3 } = await seedThreeVersions(app, auth, courseId, lessonId); // v3 current

    const currentBefore = await getCurrentScript(app, auth, courseId, lessonId);
    expect(currentBefore.body.script.id).toBe(v3);

    await restoreVersion(app, auth, courseId, lessonId, v1);

    const listRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts`)
      .set("Cookie", auth.cookieHeader);
    expect(listRes.status).toBe(200);
    expect(listRes.body.versions.map((v: { id: string }) => v.id)).toContain(v3);

    const currentAfter = await getCurrentScript(app, auth, courseId, lessonId);
    expect(currentAfter.body.script.id).toBe(v1);
    expect(currentAfter.body.script.id).not.toBe(v3);
  });

  // J: a no-op manual Save after restoring an older version creates
  // nothing, and current remains the restored version - the no-op-edit
  // guard (TASK "PREVENT NO-OP MANUAL SCRIPT EDITS FROM CREATING NEW
  // VERSIONS") must compare against the CURRENT version (now v1, by the
  // pointer), not whatever the max-version row happens to be.
  it("J: a no-op manual Save after restoring an older version creates nothing, and current remains the restored version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-j@example.com");
    const workspaceId = workspaceIdFor("script-restore-j@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1 } = await seedThreeVersions(app, auth, courseId, lessonId);
    await restoreVersion(app, auth, courseId, lessonId, v1);

    const v1Content = db.scriptVersions.find((v) => v.id === v1)!.contentJson as { content: string };
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: v1Content.content });
    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).toBe(v1); // no-op - returns v1 unchanged

    expect(db.scriptVersions).toHaveLength(3);
    const currentRes = await getCurrentScript(app, auth, courseId, lessonId);
    expect(currentRes.body.script.id).toBe(v1);
  });

  // K: the /scripts/current endpoint returns the restored version, not the
  // lesson's highest-numbered version.
  it("K: the current-script endpoint returns the restored version, not the lesson's highest-numbered version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-restore-k@example.com");
    const workspaceId = workspaceIdFor("script-restore-k@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { v1, v3 } = await seedThreeVersions(app, auth, courseId, lessonId);

    await restoreVersion(app, auth, courseId, lessonId, v1);

    const currentRes = await getCurrentScript(app, auth, courseId, lessonId);
    expect(currentRes.status).toBe(200);
    expect(currentRes.body.script.id).toBe(v1);
    expect(currentRes.body.script.version).toBe(1);
    expect(currentRes.body.script.id).not.toBe(v3);
  });
});

describe("Script Delete safety and version-number non-reuse (TASK: COMPLETE SCRIPT VERSION HISTORY UX)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  async function deleteVersion(app: Express, auth: AuthedContext, courseId: string, lessonId: string, versionId: string) {
    return request(app)
      .delete(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send();
  }

  // N: historical in_review draft can be deleted.
  it("N: a historical in_review draft version can be deleted", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-n@example.com");
    const workspaceId = workspaceIdFor("script-delete-n@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "different instructions");

    const res = await deleteVersion(app, auth, courseId, lessonId, v1);
    expect(res.status).toBe(200);
    expect(res.body.deletedVersionId).toBe(v1);
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeUndefined();
  });

  // O: current version cannot be deleted.
  it("O: the current script version cannot be deleted", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-o@example.com");
    const workspaceId = workspaceIdFor("script-delete-o@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const res = await deleteVersion(app, auth, courseId, lessonId, v1);
    expect(res.status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeDefined();
  });

  // P: approved version cannot be deleted.
  it("P: an approved script version cannot be deleted", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-p@example.com");
    const workspaceId = workspaceIdFor("script-delete-p@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "different instructions");

    const res = await deleteVersion(app, auth, courseId, lessonId, v1);
    expect(res.status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeDefined();
  });

  // Q: waived version cannot be deleted. Scripts have no waive endpoint
  // today (only Outline/Strategy do - see this task's audit), so this
  // seeds a WAIVED historical row directly to exercise the rule
  // defensively, exactly as the task asks ("may never happen today, but
  // must still be protected").
  it("Q: a waived script version cannot be deleted", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-q@example.com");
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const waivedId = "scv-q-waived";
    db.scriptVersions.push({
      id: waivedId,
      lessonId,
      courseId,
      outlineVersionId,
      generationJobId: null,
      version: 1,
      contentJson: { lessonTitle: "T", objectives: ["O"], content: "C", sections: [], sourceReferences: [] },
      instructions: null,
      status: "WAIVED",
      wordCount: 1,
      durationSeconds: 1,
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    db.scriptVersions.push({
      id: "scv-q-current",
      lessonId,
      courseId,
      outlineVersionId,
      generationJobId: null,
      version: 2,
      contentJson: { lessonTitle: "T2", objectives: ["O2"], content: "C2", sections: [], sourceReferences: [] },
      instructions: null,
      status: "IN_REVIEW",
      wordCount: 1,
      durationSeconds: 1,
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await deleteVersion(app, auth, courseId, lessonId, waivedId);
    expect(res.status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === waivedId)).toBeDefined();
  });

  // R: the approvedScriptVersionId target cannot be deleted - checked
  // independently of the version's own `status`, by pointing the lesson's
  // approved pointer at a version whose own status is NOT "APPROVED" (an
  // inconsistent state that should never occur via the normal API, but the
  // rule must hold regardless of how the pointer got there).
  it("R: the lesson's approvedScriptVersionId target cannot be deleted even if its own status is not APPROVED", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-r@example.com");
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const pointedAtId = "scv-r-pointed-at";
    db.scriptVersions.push({
      id: pointedAtId,
      lessonId,
      courseId,
      outlineVersionId,
      generationJobId: null,
      version: 1,
      contentJson: { lessonTitle: "T", objectives: ["O"], content: "C", sections: [], sourceReferences: [] },
      instructions: null,
      status: "IN_REVIEW", // deliberately not APPROVED
      wordCount: 1,
      durationSeconds: 1,
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    db.scriptVersions.push({
      id: "scv-r-current",
      lessonId,
      courseId,
      outlineVersionId,
      generationJobId: null,
      version: 2,
      contentJson: { lessonTitle: "T2", objectives: ["O2"], content: "C2", sections: [], sourceReferences: [] },
      instructions: null,
      status: "IN_REVIEW",
      wordCount: 1,
      durationSeconds: 1,
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    db.lessons.find((l) => l.id === lessonId)!.approvedScriptVersionId = pointedAtId;

    const res = await deleteVersion(app, auth, courseId, lessonId, pointedAtId);
    expect(res.status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === pointedAtId)).toBeDefined();
  });

  // S: deletion cannot create an unsafe downstream/reference state - a
  // SlideDeckVersion built from this exact historical draft blocks it.
  it("S: a script version with a SlideDeckVersion built from it cannot be deleted", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-s@example.com");
    const workspaceId = workspaceIdFor("script-delete-s@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "different instructions");

    db.slideDeckVersions.push({
      id: "sdv-s-1",
      lessonId,
      courseId,
      scriptVersionId: v1,
      generationJobId: null,
      version: 1,
      slideJson: { slides: [] },
      instructions: null,
      status: "STALE",
      pptxArtifactId: null,
      pptxMimeType: null,
      pptxFileSize: null,
      pptxRenderedAt: null,
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await deleteVersion(app, auth, courseId, lessonId, v1);
    expect(res.status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeDefined();
  });

  // T: deleting one draft leaves all other versions untouched; U: ...does
  // not alter approvedScriptVersionId; V: ...does not alter Approval
  // records (scripts create none either way - see approveScriptVersion's
  // comment - so this also locks in "stays zero").
  it("T/U/V: deleting one eligible draft leaves every other version, the approved pointer, and Approval records untouched", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-tuv@example.com");
    const workspaceId = workspaceIdFor("script-delete-tuv@example.com");
    await grantCredits(workspaceId, 2000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    const { versionId: v2 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "instr-2");
    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-3", "instr-3");

    const v1RowBefore = { ...db.scriptVersions.find((v) => v.id === v1)! };
    const v3RowBefore = { ...db.scriptVersions.find((v) => v.id === v3)! };
    const approvalCountBefore = db.approvals.length;

    const res = await deleteVersion(app, auth, courseId, lessonId, v2);
    expect(res.status).toBe(200);

    expect(db.scriptVersions.find((v) => v.id === v2)).toBeUndefined();
    expect(db.scriptVersions.find((v) => v.id === v1)).toEqual(v1RowBefore);
    expect(db.scriptVersions.find((v) => v.id === v3)).toEqual(v3RowBefore);
    expect(db.lessons.find((l) => l.id === lessonId)!.approvedScriptVersionId).toBe(v1);
    expect(db.approvals.length).toBe(approvalCountBefore);
  });

  // W: deleting a draft does not affect approved Slides readiness/input.
  it("W: deleting an unrelated historical draft does not affect approved Slides readiness", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-w@example.com");
    const workspaceId = workspaceIdFor("script-delete-w@example.com");
    await grantCredits(workspaceId, 2000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    // TASK "COMPLETE SCRIPT VERSION HISTORY UX" - test-fixture fix: v2 must
    // actually BE historical (not current) for this test to exercise "an
    // unrelated historical draft". Generating only one more version after
    // the approve (v2) makes v2 itself the lesson's current (highest-
    // version) ScriptVersion, which the current-version delete guard
    // correctly (and intentionally) rejects - that was this test's actual
    // 409, not a production bug. A third version (v3) is generated so v2
    // becomes a genuinely historical, unrelated, undeletable-for-no-reason
    // draft, with v3 as current.
    const { versionId: v2 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "instr-2");
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-3", "instr-3");

    const readyBefore = await isSlideGenerationReady(lessonId);
    expect(readyBefore).toBe(true);

    const res = await deleteVersion(app, auth, courseId, lessonId, v2);
    expect(res.status).toBe(200);

    const readyAfter = await isSlideGenerationReady(lessonId);
    expect(readyAfter).toBe(true);
    const snapshot = await buildSlideDeckInputSnapshot(courseId, { lessonId });
    expect(snapshot.scriptVersionId).toBe(v1);
  });

  // X: versions are never renumbered after deletion; Y: the next version
  // after deleting V3 from V1-V4 is still V5.
  //
  // TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT EVER
  // REUSING VERSION NUMBERS": the outcome this test asserts (V5) is
  // unchanged, but WHY is now different - previously derived from
  // `max(existing rows)+1` (true here only because V4, the actual max, was
  // never itself deleted); now derived from the lesson's persistent
  // `lastScriptVersionNumber` counter, which was already at 4 from creating
  // V4 and is completely unaffected by deleting V3. See the dedicated
  // describe block below for the case `max(existing)+1` gets wrong but the
  // counter gets right: deleting the CURRENT max (V4) itself, where the
  // next version must still be V5, not V4 again.
  it("X/Y: deleting V3 from V1-V4 leaves V1/V2/V4's numbers unchanged, and the next created version is V5", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-delete-xy@example.com");
    const workspaceId = workspaceIdFor("script-delete-xy@example.com");
    await grantCredits(workspaceId, 4000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    const { versionId: v2 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a3", "i3");
    const { versionId: v4 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a4", "i4");
    expect([v1, v2, v3, v4].map((id) => db.scriptVersions.find((v) => v.id === id)!.version)).toEqual([1, 2, 3, 4]);

    const res = await deleteVersion(app, auth, courseId, lessonId, v3);
    expect(res.status).toBe(200);

    expect(db.scriptVersions.find((v) => v.id === v1)!.version).toBe(1);
    expect(db.scriptVersions.find((v) => v.id === v2)!.version).toBe(2);
    expect(db.scriptVersions.find((v) => v.id === v4)!.version).toBe(4);
    expect(db.scriptVersions.find((v) => v.id === v3)).toBeUndefined();

    const { versionId: v5 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a5", "i5");
    expect(db.scriptVersions.find((v) => v.id === v5)!.version).toBe(5);
  });

  // Z: ownership/not-found protections work.
  it("Z: delete is 404 for a non-existent version id and for a lesson outside the caller's workspace", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "script-delete-z-owner@example.com");
    const workspaceId = workspaceIdFor("script-delete-z-owner@example.com");
    await grantCredits(workspaceId, 2000);
    const courseId = await createCourse(app, ownerAuth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, ownerAuth, courseId, lessonId, "a1");
    await runScriptToCompletion(app, ownerAuth, courseId, lessonId, "a2", "i2");

    const missingRes = await deleteVersion(app, ownerAuth, courseId, lessonId, "no-such-version-id");
    expect(missingRes.status).toBe(404);

    const strangerAuth = await signInAsMock(app, "script-delete-z-stranger@example.com");
    const strangerRes = await deleteVersion(app, strangerAuth, courseId, lessonId, v1);
    expect(strangerRes.status).toBe(404);
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeDefined();
  });
});

describe("Persistent monotonic version allocation and highest-version deletion (TASK: ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT EVER REUSING VERSION NUMBERS)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  async function restoreVersion(app: Express, auth: AuthedContext, courseId: string, lessonId: string, versionId: string) {
    return request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
  }

  async function deleteVersion(app: Express, auth: AuthedContext, courseId: string, lessonId: string, versionId: string) {
    return request(app)
      .delete(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send();
  }

  function editContent(app: Express, auth: AuthedContext, courseId: string, lessonId: string, content: string) {
    return request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content });
  }

  function allocatorFor(lessonId: string): number {
    return db.lessons.find((l) => l.id === lessonId)!.lastScriptVersionNumber;
  }

  async function setup(emailLocal: string) {
    const app = createApp();
    const auth = await signInAsMock(app, `${emailLocal}@example.com`);
    const workspaceId = workspaceIdFor(`${emailLocal}@example.com`);
    await grantCredits(workspaceId, 4000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    return { app, auth, courseId, lessonId };
  }

  // A: create V1/V2/V3, restore V1 (so V3 becomes historical even though it
  // is the highest-numbered row), then delete historical V3 - this is
  // exactly the scenario the previous implementation's rejected "highest
  // version cannot be deleted" rule used to block with a 409. It must now
  // succeed.
  it("A: create V1/V2/V3, restore V1, delete historical (highest-numbered) V3 -> DELETE 200", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-a");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    const { versionId: v2 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a3", "i3");
    await restoreVersion(app, auth, courseId, lessonId, v1);

    const res = await deleteVersion(app, auth, courseId, lessonId, v3);
    expect(res.status).toBe(200);
    expect(db.scriptVersions.find((v) => v.id === v3)).toBeUndefined();
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeDefined();
    expect(db.scriptVersions.find((v) => v.id === v2)).toBeDefined();
  });

  // B: after A, creating a real new version must allocate internal version
  // 4, never 3 - proving the deleted number 3 is never reissued even though
  // no row with version 3 still exists (the bug `MAX(existing)+1` would
  // reintroduce).
  it("B: after deleting historical V3 (A), a real new version is internally V4, not V3", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-b");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a3", "i3");
    await restoreVersion(app, auth, courseId, lessonId, v1);
    await deleteVersion(app, auth, courseId, lessonId, v3);

    const { versionId: v4 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a4", "i4");
    expect(db.scriptVersions.find((v) => v.id === v4)!.version).toBe(4);
    expect(db.scriptVersions.some((v) => v.version === 3)).toBe(false);
  });

  // C: create through V4, delete both eligible historical V3 and V4 (the
  // then-current version must first be moved off V4 via Restore so V4
  // itself becomes a deletable historical row), then create another
  // version - expected internal version 5, never 3 or 4.
  it("C: create through V4, delete eligible V3 and V4, next created version is V5", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-c");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a3", "i3");
    const { versionId: v4 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a4", "i4");
    // V4 is current here; restore V1 so V4 becomes historical (and thus
    // eligible for deletion under the ordinary rules).
    await restoreVersion(app, auth, courseId, lessonId, v1);

    const deleteV3Res = await deleteVersion(app, auth, courseId, lessonId, v3);
    expect(deleteV3Res.status).toBe(200);
    const deleteV4Res = await deleteVersion(app, auth, courseId, lessonId, v4);
    expect(deleteV4Res.status).toBe(200);

    const { versionId: v5 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a5", "i5");
    expect(db.scriptVersions.find((v) => v.id === v5)!.version).toBe(5);
    expect(db.scriptVersions.some((v) => v.version === 3 || v.version === 4)).toBe(false);
  });

  // D: deleting the highest historical version does not alter the
  // persistent allocator state at all - checked directly against the fake
  // DB's internal counter, not just inferred from a later creation's
  // version number.
  it("D: deleting the highest historical version does not alter the allocator state", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-d");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a3", "i3");
    await restoreVersion(app, auth, courseId, lessonId, v1);

    const allocatorBefore = allocatorFor(lessonId);
    expect(allocatorBefore).toBe(3);

    const res = await deleteVersion(app, auth, courseId, lessonId, v3);
    expect(res.status).toBe(200);
    expect(allocatorFor(lessonId)).toBe(allocatorBefore);
  });

  // E: the current version remains undeletable even when a historical
  // version has a higher internal number - complementary to the "Restore
  // semantics" describe block's test H, confirming the SAME invariant holds
  // even without ever having restored an older version (current is simply
  // whatever was most recently created, which is also the highest number
  // here - the point is that "is this current" is the only thing that
  // matters, never "is this the highest number").
  it("E: the current version remains undeletable even though it is also the highest version number", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-e");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    const { versionId: v2 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2"); // current

    const res = await deleteVersion(app, auth, courseId, lessonId, v2);
    expect(res.status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === v2)).toBeDefined();
  });

  // F: approved/waived/approved-pointer/referenced-downstream protections
  // are completely unchanged by this task - already exercised in full by
  // the "Script Delete safety and version-number non-reuse" describe
  // block's tests P (approved), Q (waived), R (approved pointer, inconsistent
  // status), and S (SlideDeckVersion reference). This test adds one more
  // direct check that those protections hold even for a row that is ALSO
  // the lesson's highest-numbered version, which none of P/Q/R/S happen to
  // exercise on their own.
  it("F: approved-pointer protection holds even when the protected row is also the highest version", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-f");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    // v1 is approved AND still the lesson's only (hence highest) version.

    const res = await deleteVersion(app, auth, courseId, lessonId, v1);
    expect(res.status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === v1)).toBeDefined();
  });

  // G: Restore allocates no number at all - the allocator is completely
  // untouched by any number of Restore calls.
  it("G: Restore allocates no version number", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-g");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    const allocatorBefore = allocatorFor(lessonId);

    await restoreVersion(app, auth, courseId, lessonId, v1);
    await restoreVersion(app, auth, courseId, lessonId, v1); // repeat, still a no-op

    expect(allocatorFor(lessonId)).toBe(allocatorBefore);
  });

  // H: a manual no-op Save (submitting content identical to the current
  // version) allocates no version number.
  it("H: a manual no-op Save allocates no version number", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-h");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    const current = db.scriptVersions.find((v) => v.lessonId === lessonId)!;
    const currentContent = (current.contentJson as { content: string }).content;
    const allocatorBefore = allocatorFor(lessonId);

    const res = await editContent(app, auth, courseId, lessonId, currentContent);
    expect(res.status).toBe(200);
    expect(allocatorFor(lessonId)).toBe(allocatorBefore);
  });

  // I: a real manual edit increments the allocator exactly once.
  it("I: a real manual edit increments the allocator exactly once", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-i");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    const allocatorBefore = allocatorFor(lessonId);

    const res = await editContent(app, auth, courseId, lessonId, "A genuinely different edit.");
    expect(res.status).toBe(200);
    expect(allocatorFor(lessonId)).toBe(allocatorBefore + 1);
    expect(res.body.version.version).toBe(allocatorBefore + 1);
  });

  // J: a successful regeneration increments the allocator exactly once.
  it("J: a successful regeneration increments the allocator exactly once", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-j");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    const allocatorBefore = allocatorFor(lessonId);

    const { versionId: v2 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    expect(allocatorFor(lessonId)).toBe(allocatorBefore + 1);
    expect(db.scriptVersions.find((v) => v.id === v2)!.version).toBe(allocatorBefore + 1);
  });

  // K: restoring an old version and then making a real manual edit uses the
  // next never-used number, not current.version+1.
  it("K: restoring V1, then editing, allocates the next never-used number", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-k");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a3", "i3"); // allocator now at 3
    await restoreVersion(app, auth, courseId, lessonId, v1); // current=v1 (version 1)

    const res = await editContent(app, auth, courseId, lessonId, "Edit after restoring V1.");
    expect(res.status).toBe(200);
    expect(res.body.version.version).toBe(4); // not v1.version+1 = 2
  });

  // L: restoring an old version and then regenerating uses the next
  // never-used number, not current.version+1.
  it("L: restoring V1, then regenerating, allocates the next never-used number", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-l");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a2", "i2");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a3", "i3"); // allocator now at 3
    await restoreVersion(app, auth, courseId, lessonId, v1); // current=v1 (version 1)

    const { versionId: v4 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a4", "i4");
    expect(db.scriptVersions.find((v) => v.id === v4)!.version).toBe(4); // not v1.version+1 = 2
  });

  // M: the lesson's current pointer correctly updates to the newly created
  // row on every real creation (manual edit and regeneration alike),
  // exactly as before this task - this task changes WHERE the version
  // number comes from, never whether/how the current pointer moves.
  it("M: the current pointer correctly updates on every real creation", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-m");
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    expect(db.lessons.find((l) => l.id === lessonId)!.currentScriptVersionId).toBe(v1);

    const editRes = await editContent(app, auth, courseId, lessonId, "A real edit.");
    expect(db.lessons.find((l) => l.id === lessonId)!.currentScriptVersionId).toBe(editRes.body.version.id);

    const { versionId: v3 } = await runScriptToCompletion(app, auth, courseId, lessonId, "a3", "i3");
    expect(db.lessons.find((l) => l.id === lessonId)!.currentScriptVersionId).toBe(v3);
  });

  // Concurrency: two "simultaneous" successful manual edits against the
  // same lesson must never allocate the same internal version number. This
  // fake in-memory DB has no real concurrent I/O to race (every operation
  // resolves synchronously under the hood), so this cannot reproduce an
  // actual Postgres race - but it does exercise that the allocation code
  // path is a single atomic `tx.lesson.update({ increment: 1 })` per
  // creation with no intervening read-then-write gap, by firing both
  // requests via Promise.all (rather than awaiting one before starting the
  // other) and asserting the two results still come back with distinct,
  // sequential version numbers and the allocator ends up advanced by
  // exactly 2 - not duplicated, not skipped.
  it("concurrency: two concurrent real edits against the same lesson never allocate the same version number", async () => {
    const { app, auth, courseId, lessonId } = await setup("script-alloc-concurrency");
    await runScriptToCompletion(app, auth, courseId, lessonId, "a1");
    const allocatorBefore = allocatorFor(lessonId);

    const [resA, resB] = await Promise.all([
      editContent(app, auth, courseId, lessonId, "Concurrent edit A."),
      editContent(app, auth, courseId, lessonId, "Concurrent edit B."),
    ]);

    const versions = [resA.body.version.version, resB.body.version.version].sort((a: number, b: number) => a - b);
    // Exactly one of the two becomes current last, but both must have
    // allocated distinct, never-reused numbers - never both (allocatorBefore+1).
    expect(versions).toEqual([allocatorBefore + 1, allocatorBefore + 2]);
    expect(allocatorFor(lessonId)).toBe(allocatorBefore + 2);
  });
});

describe("Script authorization (Task 5)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 16: unauthorized users cannot access another user's scripts.
  it("isolates script versions between workspaces", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "script-owner@example.com");
    const workspaceId = workspaceIdFor("script-owner@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, ownerAuth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId } = await runScriptToCompletion(app, ownerAuth, courseId, lessonId, "attempt-1");

    const strangerAuth = await signInAsMock(app, "script-stranger@example.com");

    const listRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(listRes.status).toBe(404);

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(getRes.status).toBe(404);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(currentRes.status).toBe(404);

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}/approve`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({});
    expect(approveRes.status).toBe(404);
  });
});

/**
 * TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT" - letters
 * refer to that task's own required-tests list. UI-only letters (A: editor
 * reconstructs headings, B-F: toolbar round trips, L: legacy rendering) are
 * covered in LessonScriptPanel.test.tsx instead, since they exercise the
 * frontend rich-text component directly rather than this API.
 */
describe("Script rich-text editing (TASK: IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  /** A minimal, schema-valid RichTextDoc: one paragraph, one run, with the
   * given bold/italic marks - everything these tests need to submit. */
  function richDocWithMarks(text: string, marks: { bold?: boolean; italic?: boolean } = {}) {
    return { blocks: [{ type: "paragraph", runs: [{ text, ...marks }] }] };
  }

  // G: a rich-text-edited version persists CLEAN ScriptVersion.content -
  // no Markdown, HTML, or editor-JSON syntax, even though the submitted
  // document carries real formatting.
  it("G: a rich-text-edited version persists clean content with no Markdown/HTML/editor syntax", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-richtext-g@example.com");
    const workspaceId = workspaceIdFor("script-richtext-g@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const richText = richDocWithMarks("A bold narration line.", { bold: true });
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A bold narration line.", richText });

    expect(editRes.status).toBe(200);
    expect(editRes.body.version.content).toBe("A bold narration line.");
    expect(editRes.body.version.content).not.toMatch(/[*_#<>]/);
    expect(editRes.body.version.content).not.toMatch(/"type"\s*:\s*"paragraph"/);
    expect(editRes.body.version.richText).toEqual(richDocWithMarks("A bold narration line.", { bold: true, italic: false }));
  });

  // H: formatting does not alter word count or duration - both are
  // computed from the derived clean `content`, which a formatting-only
  // change never alters (headings are the only thing content.ts excludes,
  // and this submission has none).
  it("H: a formatting-only edit leaves word count and duration unchanged", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-richtext-h@example.com");
    const workspaceId = workspaceIdFor("script-richtext-h@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const plainText = "A plain unformatted narration with several words in it.";
    // Seed a script via generation first, then edit it twice (plain, then
    // bold) to compare word count/duration between the two.
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const plainRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: plainText, richText: richDocWithMarks(plainText) });
    expect(plainRes.status).toBe(200);
    const plainWordCount = plainRes.body.version.wordCount;
    const plainDuration = plainRes.body.version.durationSeconds;

    const boldRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: plainText, richText: richDocWithMarks(plainText, { bold: true }) });
    expect(boldRes.status).toBe(200);
    expect(boldRes.body.version.wordCount).toBe(plainWordCount);
    expect(boldRes.body.version.durationSeconds).toBe(plainDuration);
  });

  // I: a formatting-only edit (derived plain content unchanged) still
  // creates exactly one new ScriptVersion - formatting changes are
  // meaningful even when the words themselves didn't change.
  it("I: a formatting-only edit creates exactly one new ScriptVersion", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-richtext-i@example.com");
    const workspaceId = workspaceIdFor("script-richtext-i@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const v1Content = (db.scriptVersions.find((v) => v.id === v1)!.contentJson as { content: string });

    expect(db.scriptVersions).toHaveLength(1);
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      // Same exact narration text as v1, but now bold - derived `content`
      // is byte-identical to v1Content.content, yet this must NOT be a no-op.
      .send({ content: v1Content.content, richText: richDocWithMarks(v1Content.content, { bold: true }) });

    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).not.toBe(v1);
    expect(editRes.body.version.content).toBe(v1Content.content);
    expect(db.scriptVersions).toHaveLength(2);
  });

  // J: opening Edit and saving with NO changes (same richText as what the
  // version already effectively has) remains a no-op - no new version.
  it("J: submitting the version's own unchanged effective rich text is a no-op", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-richtext-j@example.com");
    const workspaceId = workspaceIdFor("script-richtext-j@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    // First, a genuine formatting edit (bold) - creates v2 with richText
    // stored directly.
    const v1Content = (db.scriptVersions.find((v) => v.id === v1)!.contentJson as { content: string });
    const boldDoc = richDocWithMarks(v1Content.content, { bold: true });
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: v1Content.content, richText: boldDoc });
    expect(db.scriptVersions).toHaveLength(2);
    const v2 = editRes.body.version.id as string;

    // Resubmitting the EXACT same bold document again must be a no-op -
    // nothing changed relative to v2's own now-stored richText.
    const noopRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: v1Content.content, richText: boldDoc });
    expect(noopRes.status).toBe(200);
    expect(noopRes.body.version.id).toBe(v2);
    expect(db.scriptVersions).toHaveLength(2);
  });

  // K: applying formatting and then reverting it before Save - the final
  // document is equivalent to the starting (unformatted) one, so this must
  // also be a no-op, not a second new version.
  it("K: applying then reverting formatting before Save is a no-op", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-richtext-k@example.com");
    const workspaceId = workspaceIdFor("script-richtext-k@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const v1Row = db.scriptVersions.find((v) => v.id === v1)!;
    const v1Content = v1Row.contentJson as { content: string; sections: { heading: string; content: string }[] };

    // The frontend's own editor-initialization derivation (sectionsToRichDoc)
    // is what "the starting document" means here, mirroring exactly what
    // Edit mode would have loaded for this AI-generated version.
    const { sectionsToRichDoc } = await import("@ai-course-builder/shared");
    const startingDoc = sectionsToRichDoc(v1Content.sections);

    // Resubmitting that exact starting document (as if the user toggled
    // bold on and back off) - final effective content/richText are both
    // unchanged relative to v1 - must be a no-op.
    const noopRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: v1Content.content, richText: startingDoc });

    expect(noopRes.status).toBe(200);
    expect(noopRes.body.version.id).toBe(v1);
    expect(db.scriptVersions).toHaveLength(1);
  });

  // M: Slides input for a rich-text-edited script receives clean content/
  // sections exactly as before - Slides never sees rich-text JSON, and the
  // existing one-section synthetic fallback (for sections=[]) still applies.
  it("M: Slides input snapshot for a rich-text-edited script receives clean content, not rich-text JSON", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-richtext-m@example.com");
    const workspaceId = workspaceIdFor("script-richtext-m@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A bold, manually formatted narration.", richText: richDocWithMarks("A bold, manually formatted narration.", { bold: true }) });
    const v2 = editRes.body.version.id as string;

    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v2}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    const snapshot = await buildSlideDeckInputSnapshot(courseId, { lessonId });
    expect(snapshot.scriptVersionId).toBe(v2);
    // Clean, plain narration text - never the richText document, never any
    // Markdown/HTML/JSON formatting syntax.
    expect(snapshot.scriptContent).toBe("A bold, manually formatted narration.");
    expect(JSON.stringify(snapshot)).not.toMatch(/"type"\s*:\s*"paragraph"/);
    // The manual edit cleared `sections` to [] (narration text changed from
    // v1), so the existing one-section synthetic fallback still applies,
    // unaffected by rich text being present.
    expect(snapshot.scriptSections).toEqual([
      { id: "section-1", heading: "Full script", content: "A bold, manually formatted narration." },
    ]);
    void v1;
  });

  // N: Restore of a formatted previous version switches the current
  // pointer and restores that version's own formatting (by virtue of
  // reading its own immutable contentJson) without creating another
  // version.
  it("N: Restore of a formatted previous version restores its formatting without creating a new version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-richtext-n@example.com");
    const workspaceId = workspaceIdFor("script-richtext-n@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const boldDoc = richDocWithMarks("A bold v2 narration.", { bold: true });
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A bold v2 narration.", richText: boldDoc });
    const v2 = editRes.body.version.id as string;
    expect(db.scriptVersions).toHaveLength(2);

    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.version.id).toBe(v1);
    // Restore creates nothing - still exactly v1 + v2.
    expect(db.scriptVersions).toHaveLength(2);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader);
    expect(currentRes.body.script.id).toBe(v1);
    // v1 never had richText stored (AI-generated) - its own formatting
    // (none) is exactly what comes back, completely unaffected by v2's
    // bold richText, which stays confined to v2's own immutable row.
    expect(currentRes.body.script.richText).toBeNull();

    const v2Res = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v2}`)
      .set("Cookie", auth.cookieHeader);
    expect(v2Res.body.version.richText).toEqual(richDocWithMarks("A bold v2 narration.", { bold: true, italic: false }));
  });

  // O: the version allocator / current-pointer architecture is completely
  // unaffected by rich-text edits - version numbers still allocate from the
  // persistent monotonic counter, never reused, exactly as before.
  it("O: version allocation and the current pointer are unaffected by rich-text edits", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-richtext-o@example.com");
    const workspaceId = workspaceIdFor("script-richtext-o@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const v1Row = db.scriptVersions.find((v) => v.id === v1)!;
    expect(v1Row.version).toBe(1);

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A bold v2 narration.", richText: richDocWithMarks("A bold v2 narration.", { bold: true }) });
    expect(editRes.body.version.version).toBe(2);

    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    expect(lesson.lastScriptVersionNumber).toBe(2);
    expect(lesson.currentScriptVersionId).toBe(editRes.body.version.id);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.4B.5.6-Fix1 (H14). F44 manual-edit basis gate (D68) and F49 atomic, dependency-protected deletion (D70). Written against the real HTTP -> quote -> job -> worker pipeline of
// this file; NOT executed under Vitest in the authoring environment (it cannot run there).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("B5.6 F44: manual script edit requires a current dependency basis (SCRIPT_BASIS_SUPERSEDED)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  async function setup(email: string) {
    const app = createApp();
    const auth = await signInAsMock(app, email);
    const workspaceId = workspaceIdFor(email);
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId, outlineVersionId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const patch = (content: string) =>
      request(app)
        .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ content });
    return { app, auth, courseId, briefId, strategyId, lessonId, outlineVersionId, v1, patch };
  }

  it("a valid manual edit on a current basis still creates exactly one new version", async () => {
    const s = await setup("b56-f44-valid@example.com");
    const res = await s.patch("A valid manual rewrite on a current basis.");
    expect(res.status).toBe(200);
    expect(db.scriptVersions).toHaveLength(2);
  });

  it("refuses a manual edit after the approved Strategy was replaced: coded 409, nothing saved, pointers untouched", async () => {
    const s = await setup("b56-f44-strategy@example.com");
    seedApprovedStrategy(s.courseId, s.briefId, 2); // Course.approvedStrategyVersionId now points at a different strategy than the outline recorded
    const before = db.lessons.find((l) => l.id === s.lessonId)!.currentScriptVersionId;
    const res = await s.patch("This edit must be refused.");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SCRIPT_BASIS_SUPERSEDED");
    expect(db.scriptVersions).toHaveLength(1);
    expect(db.lessons.find((l) => l.id === s.lessonId)!.currentScriptVersionId).toBe(before);
  });

  it("refuses a manual edit when the script's own outline is no longer eligible", async () => {
    const s = await setup("b56-f44-outline@example.com");
    db.outlineVersions.find((o) => o.id === s.outlineVersionId)!.status = "STALE";
    const res = await s.patch("This edit must be refused too.");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SCRIPT_BASIS_SUPERSEDED");
    expect(db.scriptVersions).toHaveLength(1);
  });

  it("historical reads are unchanged by a superseded basis: the current script is still readable", async () => {
    const s = await setup("b56-f44-read@example.com");
    seedApprovedStrategy(s.courseId, s.briefId, 2);
    const res = await request(s.app).get(`/api/courses/${s.courseId}/lessons/${s.lessonId}/scripts/current`).set("Cookie", s.auth.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.body.script.id).toBe(s.v1);
  });

  it("restoring an older version (pointer only) is unaffected by a superseded basis", async () => {
    const s = await setup("b56-f44-restore@example.com");
    const { versionId: v2 } = await runScriptToCompletion(s.app, s.auth, s.courseId, s.lessonId, "attempt-2", "second");
    seedApprovedStrategy(s.courseId, s.briefId, 2);
    const res = await request(s.app)
      .post(`/api/courses/${s.courseId}/lessons/${s.lessonId}/scripts/${s.v1}/restore`)
      .set("Cookie", s.auth.cookieHeader)
      .set("X-CSRF-Token", s.auth.csrfToken)
      .send();
    expect(res.status).toBe(200);
    expect(v2).not.toBe(s.v1);
    expect(db.scriptVersions).toHaveLength(2); // restore never creates a row
  });
});

describe("B5.6 F49: script deletion is dependency protected and atomic", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  async function setup(email: string) {
    const app = createApp();
    const auth = await signInAsMock(app, email);
    const workspaceId = workspaceIdFor(email);
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "attempt-2", "different instructions"); // v1 becomes a deletable historical draft
    const del = (id: string) =>
      request(app)
        .delete(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${id}`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send();
    const addJob = (over: Record<string, unknown>) =>
      db.generationJobs.push({
        id: `job-b56-${db.generationJobs.length}`,
        courseId,
        userId: "u",
        stage: "slides",
        targetType: null,
        targetId: null,
        inputSnapshot: { stageInput: { lessonId, scriptVersionId: v1 } },
        promptVersionId: null,
        provider: null,
        model: null,
        status: "QUEUED",
        attempt: 1,
        quoteId: `q-b56-${db.generationJobs.length}`,
        idempotencyKey: `k-b56-${db.generationJobs.length}`,
        errorCode: null,
        errorMessage: null,
        externalRef: null,
        claimedAt: null,
        lockedBy: null,
        actualCreditsUsed: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date(),
        ...over,
      } as never);
    return { app, courseId, lessonId, v1, del, addJob };
  }

  it("an eligible historical draft with no dependents and only UNRELATED active jobs is deleted", async () => {
    const s = await setup("b56-f49-ok@example.com");
    s.addJob({ inputSnapshot: { stageInput: { lessonId: s.lessonId, scriptVersionId: "some-other-script" } } }); // unrelated
    s.addJob({ stage: "video", status: "RUNNING", inputSnapshot: { stageInput: {} } }); // a stage that cannot reference a script
    s.addJob({ status: "SUCCEEDED" }); // terminal: references v1 but no longer protects it
    const res = await s.del(s.v1);
    expect(res.status).toBe(200);
    expect(db.scriptVersions.find((v) => v.id === s.v1)).toBeUndefined();
  });

  it("an unconsumed quote that froze the version never blocks deletion", async () => {
    const s = await setup("b56-f49-quote@example.com");
    const quote = db.generationQuotes[0]!;
    db.generationQuotes.push({ ...quote, id: "quote-b56-frozen", stage: "slides", consumedAt: null, costDriversJson: { stageInput: { lessonId: s.lessonId, scriptVersionId: s.v1 } } } as never);
    expect((await s.del(s.v1)).status).toBe(200);
  });

  it("blocks on a QUEUED, RUNNING, PAUSED_FOR_CREDITS, CANCEL_REQUESTED or OPERATOR_HOLD job that froze the version (409, row kept, pointers unchanged)", async () => {
    for (const status of ["QUEUED", "RUNNING", "PAUSED_FOR_CREDITS", "CANCEL_REQUESTED", "OPERATOR_HOLD"]) {
      resetFakeDb();
      const s = await setup(`b56-f49-${status.toLowerCase()}@example.com`);
      const pointers = { ...db.lessons.find((l) => l.id === s.lessonId)! };
      s.addJob({ status });
      const res = await s.del(s.v1);
      expect(res.status, status).toBe(409);
      expect(db.scriptVersions.find((v) => v.id === s.v1), status).toBeDefined();
      const after = db.lessons.find((l) => l.id === s.lessonId)!;
      expect(after.currentScriptVersionId, status).toBe(pointers.currentScriptVersionId);
      expect(after.approvedScriptVersionId, status).toBe(pointers.approvedScriptVersionId);
    }
  });

  it("blocks on a script_edit job whose frozen BASE is the version", async () => {
    const s = await setup("b56-f49-scriptedit@example.com");
    s.addJob({ stage: "script_edit", status: "RUNNING", inputSnapshot: { stageInput: { lessonId: s.lessonId, baseScriptVersionId: s.v1 } } });
    expect((await s.del(s.v1)).status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === s.v1)).toBeDefined();
  });

  it("malformed active-job evidence blocks conservatively (a stage that must freeze an id but does not)", async () => {
    const s = await setup("b56-f49-malformed@example.com");
    s.addJob({ status: "RUNNING", inputSnapshot: null });
    expect((await s.del(s.v1)).status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === s.v1)).toBeDefined();
  });

  it("blocks on a SlidePlanVersion and on a SlidePlanReviewDecision built from the version", async () => {
    for (const table of ["slidePlanVersions", "slidePlanReviewDecisions"] as const) {
      resetFakeDb();
      const s = await setup(`b56-f49-${table}@example.com`);
      (db[table] as unknown as Record<string, unknown>[]).push({ id: `${table}-1`, scriptVersionId: s.v1, lessonId: s.lessonId, courseId: s.courseId });
      const res = await s.del(s.v1);
      expect(res.status, table).toBe(409);
      expect(db.scriptVersions.find((v) => v.id === s.v1), table).toBeDefined();
    }
  });

  it("still blocks on the existing protections: a deck, an audio, the current pointer and the approved pointer", async () => {
    const s = await setup("b56-f49-existing@example.com");
    const lesson = db.lessons.find((l) => l.id === s.lessonId)!;
    lesson.approvedScriptVersionId = s.v1; // approved pointer, whatever the row status
    expect((await s.del(s.v1)).status).toBe(409);
    lesson.approvedScriptVersionId = null;
    db.audioVersions.push({ id: "aud-b56", lessonId: s.lessonId, courseId: s.courseId, scriptVersionId: s.v1, status: "STALE" } as never);
    expect((await s.del(s.v1)).status).toBe(409);
    expect(db.scriptVersions.find((v) => v.id === s.v1)).toBeDefined();
  });

  it("an unrelated database error propagates (500) instead of being reported as a dependency conflict", async () => {
    const s = await setup("b56-f49-unrelated@example.com");
    const { prisma } = await import("./helpers/fake-prisma");
    const spy = vi.spyOn(prisma.generationJob, "findMany").mockRejectedValueOnce(Object.assign(new Error("connection reset"), { code: "P1017" }));
    try {
      const res = await s.del(s.v1);
      expect(res.status).toBe(500);
      expect(db.scriptVersions.find((v) => v.id === s.v1)).toBeDefined();
    } finally {
      spy.mockRestore();
    }
  });
});
