import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": end-to-end backend coverage for the new
 * "script_edit" generation stage - the full quote -> job -> worker ->
 * wire-job data flow, server-side context resolution, selection extraction
 * from the submitted (possibly-unsaved) working document, proposal
 * persistence (never a ScriptVersion), and the `baseVersionId` staleness
 * guard on Apply (editScriptVersion). Uses the exact same fake-prisma/HTTP
 * harness as scripts.test.ts (createApp, signInAsMock, seedApproved*), not a
 * new one, so this exercises the real routes/controllers/services, not a
 * reimplementation of them.
 */

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { pollOnce } = await import("../src/modules/generation/generation.worker");

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Script Edit Test Course") {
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

// REGRESSION (FK-ORDERING BUGFIX, "script edit P2003"): minimal local
// fixtures mirroring the exact FakeAudioVersion/FakeSlideDeckVersion shapes
// (fake-prisma.ts) used by video.test.ts/voice.test.ts/slides.test.ts -
// just enough to seed an APPROVED dependency pinned to a given
// scriptVersionId, so a script-edit test can prove that dependency is
// never repointed or deleted when the CURRENT script changes.
function seedApprovedAudioForScript(courseId: string, lessonId: string, scriptVersionId: string, version = 1) {
  const audioId = `av-${lessonId}-v${version}`;
  db.audioVersions.push({
    id: audioId,
    lessonId,
    courseId,
    scriptVersionId,
    generationJobId: null,
    version,
    voiceId: "mock-voice-alex",
    voiceSettingsJson: null,
    instructions: null,
    durationSeconds: 90,
    audioArtifactId: null,
    audioMimeType: null,
    audioFileSize: null,
    audioGeneratedAt: null,
    status: "APPROVED",
    approvedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const lesson = db.lessons.find((l) => l.id === lessonId)!;
  lesson.approvedAudioVersionId = audioId;
  return audioId;
}

function seedApprovedSlideDeckForScript(courseId: string, lessonId: string, scriptVersionId: string, version = 1) {
  const deckId = `sdv-${lessonId}-v${version}`;
  db.slideDeckVersions.push({
    id: deckId,
    lessonId,
    courseId,
    scriptVersionId,
    generationJobId: null,
    version,
    slideJson: { slides: [{ id: "s1", order: 1, mapping: { scriptVersionId, scriptSectionId: "sec-1" } }] },
    instructions: null,
    status: "APPROVED",
    pptxArtifactId: null,
    pptxMimeType: null,
    pptxFileSize: null,
    pptxRenderedAt: null,
    approvedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const lesson = db.lessons.find((l) => l.id === lessonId)!;
  lesson.approvedSlideDeckVersionId = deckId;
  return deckId;
}

async function runScriptToCompletion(app: Express, auth: AuthedContext, courseId: string, lessonId: string, key: string) {
  const quoteRes = await request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "script", stageInput: { lessonId } });
  expect(quoteRes.status).toBe(201);
  const jobRes = await request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId: quoteRes.body.quote.id, idempotencyKey: key });
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  expect(finishedJob.status).toBe("SUCCEEDED");
  return { versionId: finishedJob.targetId as string, jobId: finishedJob.id };
}

const workingDoc = {
  blocks: [{ type: "paragraph", runs: [{ text: "Hello there, this is the lesson script." }] }],
};

function scriptEditStageInput(overrides: Record<string, unknown> = {}) {
  return {
    workingDoc,
    selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } },
    command: "make_simpler",
    ...overrides,
  };
}

async function requestScriptEditQuote(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  stageInput: Record<string, unknown>,
) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "script_edit", stageInput });
}

async function runScriptEditToCompletion(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  stageInput: Record<string, unknown>,
  key: string,
) {
  const quoteRes = await requestScriptEditQuote(app, auth, courseId, stageInput);
  expect(quoteRes.status).toBe(201);
  const jobRes = await request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId: quoteRes.body.quote.id, idempotencyKey: key });
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const jobId = jobRes.body.job.id as string;
  const getRes = await request(app)
    .get(`/api/generation/jobs/${jobId}`)
    .set("Cookie", auth.cookieHeader);
  expect(getRes.status).toBe(200);
  // Returns both the WIRE job (what the frontend actually sees - never
  // exposes targetType/targetId/resultPayloadJson/inputSnapshot/
  // usageMetadataJson at all, for any stage) and the raw persisted DB row
  // (for asserting on the things toWireJob deliberately never exposes).
  return { wireJob: getRes.body.job, dbJob: db.generationJobs.find((j) => j.id === jobId)! };
}

describe("AI-assisted script editing - quote/job data flow (TASK: AI-ASSISTED SCRIPT EDITING)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("accepts a script_edit quote for a lesson with an existing script, selection extracted from the submitted workingDoc", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-quote@example.com");
    const workspaceId = workspaceIdFor("script-edit-quote@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: baseScriptVersionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    const quoteRes = await requestScriptEditQuote(
      app,
      auth,
      courseId,
      scriptEditStageInput({ lessonId, baseScriptVersionId }),
    );
    expect(quoteRes.status).toBe(201);
    expect(quoteRes.body.quote.stage).toBe("script_edit");
    expect(typeof quoteRes.body.quote.estimatedCredits).toBe("number");
  });

  // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS" - item 18 of
  // the requested test matrix: a full end-to-end quote -> job -> Apply
  // cycle for a selection that spans two blocks, through the REAL
  // routes/services (not a reimplementation) - proving the whole pipeline,
  // not just the shared helper functions, accepts and correctly carries a
  // multi-block selection.
  it("a multi-block selection (spanning two paragraph blocks of the submitted workingDoc) quotes, generates, and applies correctly", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-multiblock@example.com");
    const workspaceId = workspaceIdFor("script-edit-multiblock@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: baseScriptVersionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    // "AAA " (block 0 prefix, kept) + "selected" (rest of block 0) /
    // "middle" (block 1, selected in full, the complete-middle-block case
    // is folded into this same two-block span by selecting ALL of block 1)
    // - the client's own working draft, independent of whatever the
    // persisted ScriptVersion actually contains (buildScriptEditInputSnapshot
    // extracts from THIS submitted document, never the persisted one).
    const multiBlockWorkingDoc = {
      blocks: [
        { type: "paragraph", runs: [{ text: "AAA selected" }] },
        { type: "paragraph", runs: [{ text: "middle BBB" }] },
      ],
    };
    const multiBlockSelection = {
      start: { blockIndex: 0, offset: 4 }, // after "AAA "
      end: { blockIndex: 1, offset: 6 }, // after "middle"
    };

    const quoteRes = await requestScriptEditQuote(
      app,
      auth,
      courseId,
      scriptEditStageInput({
        lessonId,
        baseScriptVersionId,
        workingDoc: multiBlockWorkingDoc,
        selection: multiBlockSelection,
      }),
    );
    expect(quoteRes.status).toBe(201);

    const jobRes = await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ quoteId: quoteRes.body.quote.id, idempotencyKey: "multiblock-1" });
    expect(jobRes.status).toBe(201);
    const didWork = await pollOnce("worker-1");
    expect(didWork).toBe(true);
    const jobId = jobRes.body.job.id as string;
    const getRes = await request(app).get(`/api/generation/jobs/${jobId}`).set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);

    const proposal = getRes.body.job.scriptEditProposal;
    expect(proposal).toBeTruthy();
    // The selection echoed back on the proposal is byte-for-byte the
    // multi-block selection that was submitted - the server never
    // collapses or re-derives it.
    expect(proposal.selection).toEqual(multiBlockSelection);
    // The mock provider's deterministic output embeds the selected text it
    // was given - proving the server actually extracted "selected\nmiddle"
    // (both halves of the span, joined across the block boundary) rather
    // than silently truncating to one block.
    expect(proposal.replacementText).toContain("selected\nmiddle");

    // Applying still goes through the ordinary, unchanged manual-edit/
    // baseVersionId-guarded PATCH path - Apply itself has no idea the
    // content it's given came from a multi-block AI proposal; it is just
    // the plain text/richText the client (the frontend's
    // replaceRichTextSelection) already merged.
    const versionsBefore = db.scriptVersions.length;
    const applyRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({
        content: "AAA (revised across two blocks) BBB",
        richText: { blocks: [{ type: "paragraph", runs: [{ text: "AAA (revised across two blocks) BBB" }] }] },
        baseVersionId: baseScriptVersionId,
      });
    expect(applyRes.status).toBe(200);
    expect(db.scriptVersions.length).toBe(versionsBefore + 1);
  });

  it("rejects a quote whose selection is empty or out of range against the submitted workingDoc", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-bad-selection@example.com");
    const workspaceId = workspaceIdFor("script-edit-bad-selection@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: baseScriptVersionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    const emptySelection = await requestScriptEditQuote(
      app,
      auth,
      courseId,
      scriptEditStageInput({
        lessonId,
        baseScriptVersionId,
        selection: { start: { blockIndex: 0, offset: 4 }, end: { blockIndex: 0, offset: 4 } },
      }),
    );
    expect(emptySelection.status).toBe(400);

    const outOfRange = await requestScriptEditQuote(
      app,
      auth,
      courseId,
      scriptEditStageInput({
        lessonId,
        baseScriptVersionId,
        selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 9999 } },
      }),
    );
    expect(outOfRange.status).toBe(400);

    const missingBlock = await requestScriptEditQuote(
      app,
      auth,
      courseId,
      scriptEditStageInput({
        lessonId,
        baseScriptVersionId,
        selection: { start: { blockIndex: 7, offset: 0 }, end: { blockIndex: 7, offset: 1 } },
      }),
    );
    expect(missingBlock.status).toBe(400);
  });

  it("requires a non-empty custom instruction when command is 'custom'", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-custom@example.com");
    const workspaceId = workspaceIdFor("script-edit-custom@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: baseScriptVersionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    const missing = await requestScriptEditQuote(
      app,
      auth,
      courseId,
      scriptEditStageInput({ lessonId, baseScriptVersionId, command: "custom" }),
    );
    expect(missing.status).toBe(400);

    const present = await requestScriptEditQuote(
      app,
      auth,
      courseId,
      scriptEditStageInput({
        lessonId,
        baseScriptVersionId,
        command: "custom",
        instructions: "Make this sound more enthusiastic",
      }),
    );
    expect(present.status).toBe(201);
  });

  it(
    "a successful script_edit job persists a validated proposal on the job itself, creates NO ScriptVersion, " +
      "and leaves current/approved pointers untouched",
    async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "script-edit-success@example.com");
      const workspaceId = workspaceIdFor("script-edit-success@example.com");
      await grantCredits(workspaceId, 1000);
      const courseId = await createCourse(app, auth);
      const briefId = seedApprovedCanonicalBrief(courseId);
      const strategyId = seedApprovedStrategy(courseId, briefId);
      const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
      const { versionId: baseScriptVersionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

      const lessonBefore = db.lessons.find((l) => l.id === lessonId)!;
      const versionsBefore = db.scriptVersions.length;
      const balanceBefore = await getBalance(workspaceId);

      const { wireJob, dbJob } = await runScriptEditToCompletion(
        app,
        auth,
        courseId,
        scriptEditStageInput({ lessonId, baseScriptVersionId }),
        "edit-1",
      );

      expect(wireJob.status).toBe("succeeded");
      expect(wireJob.scriptEditProposal).toBeTruthy();
      expect(wireJob.scriptEditProposal.baseScriptVersionId).toBe(baseScriptVersionId);
      expect(wireJob.scriptEditProposal.selection).toEqual({
        start: { blockIndex: 0, offset: 0 },
        end: { blockIndex: 0, offset: 5 },
      });
      expect(typeof wireJob.scriptEditProposal.replacementText).toBe("string");
      expect(wireJob.scriptEditProposal.replacementText.length).toBeGreaterThan(0);

      // No domain row created for this stage - checked against the raw
      // persisted row, since toWireJob never exposes targetType/targetId at
      // all, for any stage.
      expect(dbJob.targetType).toBeNull();
      expect(dbJob.targetId).toBeNull();
      expect(dbJob.resultPayloadJson).toBeTruthy();
      expect(db.scriptVersions.length).toBe(versionsBefore);

      // Current/approved pointers on the lesson are completely untouched.
      const lessonAfter = db.lessons.find((l) => l.id === lessonId)!;
      expect(lessonAfter.currentScriptVersionId).toBe(lessonBefore.currentScriptVersionId);
      expect(lessonAfter.approvedScriptVersionId).toBe(lessonBefore.approvedScriptVersionId);

      // Billing still reconciled through the existing pipeline - reservation
      // released/charged, nothing left dangling.
      const balanceAfter = await getBalance(workspaceId);
      expect(balanceAfter.reservedCredits).toBe(balanceBefore.reservedCredits);
    },
  );

  it("does not expose the raw resultPayloadJson column on the wire - only the narrow scriptEditProposal field", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-wire@example.com");
    const workspaceId = workspaceIdFor("script-edit-wire@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: baseScriptVersionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    const { wireJob, dbJob } = await runScriptEditToCompletion(
      app,
      auth,
      courseId,
      scriptEditStageInput({ lessonId, baseScriptVersionId }),
      "edit-1",
    );
    // The wire job never carries these fields, for any stage - toWireJob
    // only ever derives the narrow scriptEditProposal field from
    // resultPayloadJson, never exposes that column (or inputSnapshot/
    // usageMetadataJson) itself.
    expect(wireJob.resultPayloadJson).toBeUndefined();
    expect(wireJob.usageMetadataJson).toBeUndefined();
    expect(wireJob.inputSnapshot).toBeUndefined();
    // ...even though the raw row genuinely has a resultPayloadJson value.
    expect(dbJob.resultPayloadJson).toBeTruthy();
  });

  it("an ordinary whole-script generation ('script' stage) is unaffected - still has no scriptEditProposal", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-unaffected@example.com");
    const workspaceId = workspaceIdFor("script-edit-unaffected@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const { jobId, versionId } = await runScriptToCompletion(app, auth, courseId, lessonId, "whole-script-1");
    const getRes = await request(app).get(`/api/generation/jobs/${jobId}`).set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    expect(getRes.body.job.scriptEditProposal).toBeNull();
    // targetType/targetId are never on the wire at all - check the raw row.
    const dbJob = db.generationJobs.find((j) => j.id === jobId)!;
    expect(dbJob.targetType).toBe("ScriptVersion");
    expect(dbJob.targetId).toBe(versionId);
  });
});

describe("AI-assisted script editing - Apply reuses editScriptVersion, with baseVersionId staleness guard", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // BUG "VALID AI EDIT PROPOSAL IS IMMEDIATELY STALE" - required regression
  // (edited-in-between half): A -> script actually changes, producing a new
  // current version -> Apply based on stale A -> rejected (409). Already
  // covered by this existing test; included here as the explicit second half
  // of that bug's required regression pair (see the "accepts an Apply..."
  // test below for the first half).
  it("rejects an Apply (manual-edit PATCH) whose baseVersionId no longer matches the lesson's current version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-stale@example.com");
    const workspaceId = workspaceIdFor("script-edit-stale@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    // The persisted current version moves on (a second whole-script
    // generation, or any other edit) after a proposal targeting v1 was
    // generated but before it was applied.
    await runScriptToCompletion(app, auth, courseId, lessonId, "seed-2");

    const applyRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "Applying a stale AI proposal's merged content.", baseVersionId: v1 });
    expect(applyRes.status).toBe(409);
  });

  it("accepts an Apply whose baseVersionId matches the lesson's current version, creating exactly one new version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-fresh@example.com");
    const workspaceId = workspaceIdFor("script-edit-fresh@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");
    const versionsBefore = db.scriptVersions.length;

    const applyRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "Applying a fresh AI proposal's merged content.", baseVersionId: v1 });
    expect(applyRes.status).toBe(200);
    expect(applyRes.body.version.id).not.toBe(v1);
    expect(db.scriptVersions.length).toBe(versionsBefore + 1);

    // BUG "VALID AI EDIT PROPOSAL IS IMMEDIATELY STALE" - required regression
    // (happy path half): existing current ScriptVersion A (v1) -> Apply using
    // baseVersionId A -> succeeds -> creates ScriptVersion B -> Lesson.
    // currentScriptVersionId becomes B. This exact backend-level scenario
    // already passed before the frontend fix below - confirming the root
    // cause of the reported bug was never here, only in LessonScriptPanel.tsx's
    // own pre-flight JSON.stringify guard (see that file's updated comments).
    const lessonAfter = db.lessons.find((l) => l.id === lessonId)!;
    expect(lessonAfter.currentScriptVersionId).toBe(applyRes.body.version.id);
    expect(lessonAfter.currentScriptVersionId).not.toBe(v1);
  });

  /**
   * AUDIT FINDING #2 ("Apply concurrency race") - the TOCTOU window this
   * task closes: two near-simultaneous Apply requests both based on the
   * same ScriptVersion A could previously both read A as current, both
   * pass the (pre-transaction) staleness check, and both commit a new
   * ScriptVersion - whichever committed last silently won, with no 409 for
   * the loser. Issued via Promise.all (never sequentially - a sequential
   * pair cannot exercise this race at all, since the second request would
   * correctly and trivially see the first's already-committed pointer
   * through the ORIGINAL pre-transaction check alone) so both requests
   * reach editScriptVersion while `current` is still A for both - the fake
   * DB's lesson.updateMany (fake-prisma.ts) is a synchronous
   * read-check-write with no `await` inside it, so whichever request's
   * compare-and-swap statement is scheduled first completes atomically
   * before the other's runs, exactly mirroring the row-level-locking
   * guarantee a single conditional UPDATE gives under real Postgres -
   * deterministic, not a timing-dependent flake.
   */
  it("two concurrent Applies based on the same baseVersionId - only one succeeds, the other is rejected as stale, and version state stays internally consistent", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-race@example.com");
    const workspaceId = workspaceIdFor("script-edit-race@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");
    const versionsBefore = db.scriptVersions.length;

    const patchBaseOn = (content: string) =>
      request(app)
        .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ content, baseVersionId: v1 });

    const [resA, resB] = await Promise.all([
      patchBaseOn("Request A's merged content, applied concurrently."),
      patchBaseOn("Request B's merged content, applied concurrently."),
    ]);

    // Only ONE request succeeds; the other is rejected as stale/conflict -
    // no duplicate successful Apply from the same base is possible.
    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winner = [resA, resB].find((r) => r.status === 200);
    const loser = [resA, resB].find((r) => r.status === 409);
    expect(winner).toBeDefined();
    expect(loser).toBeDefined();
    // The loser gets the SAME conflict response the pre-existing
    // non-racing stale-baseVersionId test above already asserts on - no new
    // error shape introduced to close this race.
    expect(loser!.body.error.message).toMatch(/changed since this edit was generated/i);

    // The loser never created a ScriptVersion row at all (the
    // compare-and-swap is attempted before any row exists) - exactly one
    // new version exists overall, not two.
    expect(db.scriptVersions.length).toBe(versionsBefore + 1);

    // Only the one successful successor became current.
    const lessonAfter = db.lessons.find((l) => l.id === lessonId)!;
    expect(lessonAfter.currentScriptVersionId).toBe(winner!.body.version.id);
    expect(lessonAfter.currentScriptVersionId).not.toBe(v1);

    // Version numbering stayed internally consistent: no two ScriptVersion
    // rows for this lesson share a version number (the loser's attempt
    // never allocated one at all).
    const versionNumbers = db.scriptVersions.filter((v) => v.lessonId === lessonId).map((v) => v.version);
    expect(new Set(versionNumbers).size).toBe(versionNumbers.length);
  });

  // REGRESSION (FK-ORDERING BUGFIX, "script edit P2003"): a plain manual
  // Save (no baseVersionId, no AI-edit proposal at all) is the single most
  // common call into editScriptVersion, and under real PostgreSQL it
  // previously failed EVERY time with Prisma error P2003 on
  // Lesson_currentScriptVersionId_fkey, because the transaction pointed
  // Lesson.currentScriptVersionId at a ScriptVersion id before that row
  // existed. The in-memory fake Prisma this suite runs against performs no
  // FK-integrity check at all, so this status-200 assertion alone was
  // insufficient to catch it - the additional assertions below lock in the
  // exact FK-safe invariants the fix restores: exactly one new
  // ScriptVersion is created, its version number is the correct increment,
  // and Lesson.currentScriptVersionId is moved to point at it (only
  // provable on a real Postgres run - see this task's final report for why
  // fake Prisma cannot reproduce the P2003 failure itself).
  it("existing manual-edit callers that omit baseVersionId entirely remain unaffected (backward compatible)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-compat@example.com");
    const workspaceId = workspaceIdFor("script-edit-compat@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");
    await runScriptToCompletion(app, auth, courseId, lessonId, "seed-2");
    const versionsBefore = db.scriptVersions.length;
    const lessonBefore = db.lessons.find((l) => l.id === lessonId)!;
    const versionNumberBefore = lessonBefore.lastScriptVersionNumber;

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A plain manual edit with no baseVersionId at all." });
    expect(editRes.status).toBe(200);

    // Exactly one new ScriptVersion was created (not zero, not two).
    expect(db.scriptVersions.length).toBe(versionsBefore + 1);
    // The version number incremented correctly from the lesson's running
    // counter, not reused/duplicated.
    expect(editRes.body.version.version).toBe(versionNumberBefore + 1);
    // Lesson.currentScriptVersionId now points at the NEW version, not the
    // one this manual edit started from.
    const lessonAfter = db.lessons.find((l) => l.id === lessonId)!;
    expect(lessonAfter.currentScriptVersionId).toBe(editRes.body.version.id);
    expect(lessonAfter.currentScriptVersionId).not.toBe(v1);
    expect(lessonAfter.lastScriptVersionNumber).toBe(versionNumberBefore + 1);
  });

  // REGRESSION (FK-ORDERING BUGFIX, "script edit P2003") - EDIT WITH
  // APPROVED AUDIO: the exact manual-smoke-test repro - a lesson with an
  // approved AudioVersion generated from (and still pinned to) a historical
  // ScriptVersion. Editing the CURRENT script must still succeed under
  // real Postgres (previously P2003'd unconditionally, regardless of
  // whether any audio existed - audio's presence was incidental to the
  // bug, not causal - see this task's investigation report), and the
  // historical AudioVersion must remain untouched: not repointed to the
  // new ScriptVersion, not deleted. Staleness propagation for a dependent
  // AudioVersion is established product behavior only on SCRIPT APPROVAL
  // (scripts.service.ts's approveScriptVersion calling
  // staleAudioVersionsForScriptVersions), never on a raw script edit -
  // editScriptVersion itself never calls any staleness function at all, so
  // this deliberately does NOT assert the audio becomes STALE merely from
  // this edit.
  it("editing the current script succeeds when the lesson has an approved AudioVersion pinned to a historical ScriptVersion, without repointing or deleting that AudioVersion", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-with-audio@example.com");
    const workspaceId = workspaceIdFor("script-edit-with-audio@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    const audioId = seedApprovedAudioForScript(courseId, lessonId, v1);
    const audioBefore = { ...db.audioVersions.find((a) => a.id === audioId)! };

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A manual edit made while approved audio already exists." });
    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).not.toBe(v1);

    const lessonAfter = db.lessons.find((l) => l.id === lessonId)!;
    expect(lessonAfter.currentScriptVersionId).toBe(editRes.body.version.id);

    // The historical AudioVersion is untouched: still exists, still pinned
    // to the ORIGINAL ScriptVersion it was actually generated from, still
    // approved - never repointed to the new current script, never deleted.
    const audioAfter = db.audioVersions.find((a) => a.id === audioId);
    expect(audioAfter).toBeDefined();
    expect(audioAfter!.scriptVersionId).toBe(v1);
    expect(audioAfter!.status).toBe(audioBefore.status);
    expect(audioAfter!.approvedAt).toEqual(audioBefore.approvedAt);
  });

  // REGRESSION (FK-ORDERING BUGFIX, "script edit P2003") - EDIT WITH SLIDE
  // DEPENDENCY: the analogous dependency-integrity case for
  // SlideDeckVersion - editing the current script must succeed and must
  // never repoint or delete a historical SlideDeckVersion generated from
  // an earlier ScriptVersion.
  it("editing the current script succeeds when the lesson has an approved SlideDeckVersion pinned to a historical ScriptVersion, without repointing or deleting that SlideDeckVersion", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-with-slides@example.com");
    const workspaceId = workspaceIdFor("script-edit-with-slides@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    const deckId = seedApprovedSlideDeckForScript(courseId, lessonId, v1);

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "A manual edit made while an approved slide deck already exists." });
    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).not.toBe(v1);

    // The historical SlideDeckVersion remains pinned to the ORIGINAL
    // ScriptVersion it was generated from - never repointed to the new
    // current script, never deleted.
    const deckAfter = db.slideDeckVersions.find((d) => d.id === deckId);
    expect(deckAfter).toBeDefined();
    expect(deckAfter!.scriptVersionId).toBe(v1);
    expect(deckAfter!.status).toBe("APPROVED");
  });

  it("applying an AI edit to an already-approved script behaves like an ordinary manual edit - approvedScriptVersionId unchanged", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "script-edit-approved@example.com");
    const workspaceId = workspaceIdFor("script-edit-approved@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const { versionId: v1 } = await runScriptToCompletion(app, auth, courseId, lessonId, "seed-1");

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send();
    expect(approveRes.status).toBe(200);

    const applyRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "Applying an AI edit after approval.", baseVersionId: v1 });
    expect(applyRes.status).toBe(200);

    const lessonAfter = db.lessons.find((l) => l.id === lessonId)!;
    expect(lessonAfter.approvedScriptVersionId).toBe(v1);
    expect(lessonAfter.currentScriptVersionId).toBe(applyRes.body.version.id);
  });
});
