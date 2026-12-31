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

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Slides Test Course") {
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

/** Seeds a full APPROVED OutlineVersion (one Module, one Lesson) and points
 * Course.approvedOutlineVersionId at it - just enough scaffolding to get a
 * real Lesson row; Task 6's own generation gate (isSlideGenerationReady)
 * only cares about the lesson's approved script, not the outline. */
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
    approvedSlideDeckVersionId: null,
  });
  const course = db.courses.find((c) => c.id === courseId)!;
  course.approvedOutlineVersionId = outlineVersionId;
  return { outlineVersionId, moduleId, lessonId };
}

/**
 * Seeds a ScriptVersion row directly (not through the real script-generation
 * pipeline, which is Task 5's concern) with known, stable section ids, so
 * slide-to-script mapping assertions can target exact section ids. Defaults
 * to APPROVED and points Lesson.approvedScriptVersionId at it; pass
 * `approve: false` to seed a non-approved version (e.g. a newer draft that
 * must NOT be what slide generation uses).
 */
function seedScriptVersion(
  courseId: string,
  lessonId: string,
  outlineVersionId: string,
  version: number,
  sections: { id: string; heading: string; content: string }[],
  options: { approve?: boolean } = {},
) {
  const approve = options.approve ?? true;
  const id = `scv-${lessonId}-v${version}`;
  db.scriptVersions.push({
    id,
    lessonId,
    courseId,
    outlineVersionId,
    generationJobId: null,
    version,
    contentJson: {
      lessonTitle: `Lesson Title v${version}`,
      content: sections.map((s) => s.content).join("\n\n"),
      sections,
      sourceReferences: [],
    },
    instructions: null,
    status: approve ? "APPROVED" : "IN_REVIEW",
    wordCount: 42,
    durationSeconds: 17,
    approvedAt: approve ? new Date() : null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  if (approve) {
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    lesson.approvedScriptVersionId = id;
  }
  return id;
}

const defaultSections = [
  { id: "section-1", heading: "Intro", content: "This lesson introduces the core idea." },
  { id: "section-2", heading: "Deep Dive", content: "We go deeper into the mechanics here." },
  { id: "section-3", heading: "Wrap-up", content: "We summarize what was covered." },
];

async function createSlidesQuote(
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
    .send({ stage: "slides", stageInput: { lessonId, ...(instructions ? { instructions } : {}) } });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

/** Runs a slide-deck generation job end-to-end (quote -> job -> worker). */
async function runSlidesToCompletion(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  lessonId: string,
  key: string,
  instructions?: string,
) {
  const quoteRes = await createSlidesQuote(app, auth, courseId, lessonId, instructions);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  expect(finishedJob.status).toBe("SUCCEEDED");
  return { versionId: finishedJob.targetId as string, jobId: finishedJob.id };
}

/** Full scaffolding helper: brief -> strategy -> outline -> lesson -> an
 * APPROVED script version with known sections. Returns everything a test
 * might need. */
async function seedLessonWithApprovedScript(courseId: string, sections = defaultSections) {
  const briefId = seedApprovedCanonicalBrief(courseId);
  const strategyId = seedApprovedStrategy(courseId, briefId);
  const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
  const scriptVersionId = seedScriptVersion(courseId, lessonId, outlineVersionId, 1, sections);
  return { briefId, strategyId, outlineVersionId, lessonId, scriptVersionId };
}

describe("Slide generation prerequisites and script-version pinning (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 1: cannot quote/generate slides without an approved lesson script.
  it("rejects a slides quote when the lesson has no approved (or waived) script yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-no-script@example.com");
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const res = await createSlidesQuote(app, auth, courseId, lessonId);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/script/i);

    // No credits should have been reserved for a quote that never resolved.
    const workspaceId = workspaceIdFor("slides-no-script@example.com");
    await grantCredits(workspaceId, 1000);
    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(0);
  });

  // Scenario 2: an approved script allows slide generation.
  it("allows slide generation once the lesson has an approved script version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-ready@example.com");
    const workspaceId = workspaceIdFor("slides-ready@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const row = db.slideDeckVersions.find((v) => v.id === versionId)!;
    expect(row.version).toBe(1);
    expect(row.status).toBe("IN_REVIEW");
  });

  // Scenario 3: generation uses the exact approved ScriptVersion, never
  // merely the lesson's latest script version.
  it("generates slides from the lesson's approved ScriptVersion, not a newer unapproved one", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-pinned@example.com");
    const workspaceId = workspaceIdFor("slides-pinned@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, outlineVersionId, scriptVersionId: approvedScriptId } =
      await seedLessonWithApprovedScript(courseId);

    // A newer, unapproved draft script - slide generation must ignore this.
    seedScriptVersion(
      courseId,
      lessonId,
      outlineVersionId,
      2,
      [{ id: "section-1", heading: "Different", content: "This should not be used." }],
      { approve: false },
    );

    const { versionId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const row = db.slideDeckVersions.find((v) => v.id === versionId)!;
    expect(row.scriptVersionId).toBe(approvedScriptId);
  });

  /**
   * TASK "KEEP MANUAL SCRIPT EDITS CONSISTENT WITH CANONICAL SCRIPT
   * CONTENT", test H: an approved ScriptVersion produced by a MANUAL edit
   * correctly has `sections: []` (see scripts.service.ts's
   * editScriptVersion) - its flattened `content` is the only authoritative
   * narration. Before this task's fix, slides.service.ts's
   * buildSlideDeckInputSnapshot passed that empty array straight through,
   * and mockProvider.ts's buildSlideDeckOutput silently substituted a
   * generic, hardcoded placeholder ("This lesson covers the core idea.")
   * instead of the real edited narration - i.e. Slides would have ignored
   * the user's actual edit entirely. This test seeds exactly that shape
   * directly (bypassing the Edit Script HTTP flow, which is Task 5's own
   * concern) and confirms the generated deck's content is built from the
   * REAL edited narration, never that placeholder and never a stale
   * section.
   */
  it("generates slides from a manually-edited approved script's current content when it has no structured sections", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-manual-script@example.com");
    const workspaceId = workspaceIdFor("slides-manual-script@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { lessonId, outlineVersionId } = seedApprovedOutline(courseId, briefId, strategyId, 1);

    const manualScriptId = `scv-manual-${lessonId}`;
    const manualNarration = "This is the real, manually rewritten narration the author actually wrote.";
    db.scriptVersions.push({
      id: manualScriptId,
      lessonId,
      courseId,
      // B5.3-Fix3: a persisted ScriptVersion.outlineVersionId is a REQUIRED foreign key and editScriptVersion copies it from the base version, so a manually edited script always references a real
      // outline row. The previous dangling placeholder is not a state production can reach and is (correctly) refused by the strategy-basis validator (OUTLINE_MISSING).
      outlineVersionId,
      generationJobId: null,
      version: 1,
      contentJson: {
        lessonTitle: "Manually edited lesson",
        objectives: ["Manual objective"],
        content: manualNarration,
        sections: [], // The exact shape a manual edit produces.
        sourceReferences: [],
      },
      instructions: null,
      status: "APPROVED",
      wordCount: manualNarration.split(/\s+/).length,
      durationSeconds: 1,
      approvedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    db.lessons.find((l) => l.id === lessonId)!.approvedScriptVersionId = manualScriptId;

    const { versionId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const row = db.slideDeckVersions.find((v) => v.id === versionId)!;
    expect(row.scriptVersionId).toBe(manualScriptId);

    const slideJson = row.slideJson as { slides: { bullets?: string[]; notes?: string; mapping?: { excerpt?: string } }[] };
    const allText = JSON.stringify(slideJson.slides);
    // The real edited narration made it into the deck somewhere...
    expect(allText).toContain("real, manually rewritten narration");
    // ...and the old hardcoded placeholder did NOT silently take its place.
    expect(allText).not.toContain("This lesson covers the core idea.");
  });

  // Scenario 4: generation goes through the existing quote/job/credit
  // pipeline, not a bespoke flow.
  it("reserves and reconciles credits for a slides generation job through the existing billing infra", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-credits@example.com");
    const workspaceId = workspaceIdFor("slides-credits@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");

    // Same flat-rate/80%-actual-cost worked example as every other stage.
    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(920);
    expect(balance.reservedCredits).toBe(0);
  });
});

describe("Slide deck generation output (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 5: valid provider output creates deck version 1.
  it("creates slide deck version 1 from valid provider output", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-v1@example.com");
    const workspaceId = workspaceIdFor("slides-v1@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    expect(db.slideDeckVersions).toHaveLength(1);
    expect(db.slideDeckVersions[0].id).toBe(versionId);
    expect(db.slideDeckVersions[0].version).toBe(1);
  });

  // Scenario 6: the generated deck contains multiple ordered slides.
  it("generates multiple ordered slides from a multi-section script", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-ordered@example.com");
    const workspaceId = workspaceIdFor("slides-ordered@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const row = db.slideDeckVersions.find((v) => v.id === versionId)!;
    const slides = (row.slideJson as { slides: { id: string; order: number }[] }).slides;
    expect(slides.length).toBeGreaterThan(1);
    // Title slide plus one per section (3 sections here).
    expect(slides.length).toBe(defaultSections.length + 1);
    const orders = slides.map((s) => s.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    expect(orders).toEqual(orders.map((_, idx) => idx + 1));
  });

  // Scenario 7: every slide contains a valid slide-to-script mapping.
  it("maps every generated slide back to a real section of the approved script", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-mapping@example.com");
    const workspaceId = workspaceIdFor("slides-mapping@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);

    const { versionId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const row = db.slideDeckVersions.find((v) => v.id === versionId)!;
    const slides = (
      row.slideJson as {
        slides: { mapping: { scriptVersionId: string; scriptSectionId: string } }[];
      }
    ).slides;
    const validSectionIds = new Set(defaultSections.map((s) => s.id));
    for (const slide of slides) {
      expect(slide.mapping.scriptVersionId).toBe(scriptVersionId);
      expect(validSectionIds.has(slide.mapping.scriptSectionId)).toBe(true);
    }
  });

  // Scenario 8: malformed (empty) slide output is rejected.
  it("rejects an empty slide deck, releases credits, and leaves no SlideDeckVersion row", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-invalid-empty@example.com");
    const workspaceId = workspaceIdFor("slides-invalid-empty@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const quoteRes = await createSlidesQuote(app, auth, courseId, lessonId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    expect(jobRes.status).toBe(201);

    const restoreProvider = overrideMockProviderPayload({ forceSlidesEmptyDeck: true }); // injected at the provider boundary; the accepted snapshot stays equal to its quote

    const claimed = await claimNextJob("worker-1");
    expect(claimed?.id).toBe(jobRes.body.job.id);
    await runClaimedJob(claimed!);
    restoreProvider();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(finishedJob.errorCode).toBe("VALIDATION_FAILED");
    expect(db.slideDeckVersions).toHaveLength(0);

    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(1000);
    expect(balance.reservedCredits).toBe(0);
  });

  // Scenario 9: a slide missing its mapping entirely is rejected.
  it("rejects slide output where a slide is missing its script mapping", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-missing-mapping@example.com");
    const workspaceId = workspaceIdFor("slides-missing-mapping@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const quoteRes = await createSlidesQuote(app, auth, courseId, lessonId);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    const restoreProvider = overrideMockProviderPayload({ forceSlidesMissingMapping: true }); // injected at the provider boundary; the accepted snapshot stays equal to its quote

    const claimed = await claimNextJob("worker-1");
    await runClaimedJob(claimed!);
    restoreProvider();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(db.slideDeckVersions).toHaveLength(0);
  });

  // Scenario 10: a slide mapped to the wrong script version is rejected.
  it("rejects slide output where a slide maps to the wrong script version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-wrong-version@example.com");
    const workspaceId = workspaceIdFor("slides-wrong-version@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const quoteRes = await createSlidesQuote(app, auth, courseId, lessonId);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-1");
    const restoreProvider = overrideMockProviderPayload({ forceSlidesWrongScriptVersion: true }); // injected at the provider boundary; the accepted snapshot stays equal to its quote

    const claimed = await claimNextJob("worker-1");
    await runClaimedJob(claimed!);
    restoreProvider();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(db.slideDeckVersions).toHaveLength(0);
  });
});

describe("Slide deck retrieval (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 11: retrieving the current deck works.
  it("retrieves the current slide deck for a lesson", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-current@example.com");
    const workspaceId = workspaceIdFor("slides-current@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const res = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/current`)
      .set("Cookie", auth.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.body.deck.id).toBe(versionId);
    expect(res.body.deck.slides.length).toBeGreaterThan(0);
  });

  // Scenario 12: retrieving version history works.
  it("lists all slide deck versions for a lesson, newest first", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-history@example.com");
    const workspaceId = workspaceIdFor("slides-history@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId: v1 } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const { versionId: v2 } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-2");

    const listRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides`)
      .set("Cookie", auth.cookieHeader);
    expect(listRes.status).toBe(200);
    expect(listRes.body.versions.map((v: { id: string }) => v.id)).toEqual([v2, v1]);

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/${v1}`)
      .set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    expect(getRes.body.version.id).toBe(v1);
  });
});

describe("Manual slide deck editing (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 13 + 14: manual edit creates a new version and consumes no credits.
  it("manually editing a slide deck creates a new version without consuming any credits", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-manual-edit@example.com");
    const workspaceId = workspaceIdFor("slides-manual-edit@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);

    const { versionId: v1 } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const balanceBeforeEdit = await getBalance(workspaceId);

    const editedSlides = [
      {
        id: "slide-1",
        order: 1,
        title: "A manually rewritten title",
        bullets: ["A manually edited bullet point."],
        mapping: { scriptVersionId, scriptSectionId: "section-1" },
      },
    ];

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/slides/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ slides: editedSlides });
    expect(editRes.status).toBe(200);
    expect(editRes.body.version.id).not.toBe(v1);
    expect(editRes.body.version.version).toBe(2);
    expect(editRes.body.version.slides[0].title).toBe("A manually rewritten title");

    const balanceAfterEdit = await getBalance(workspaceId);
    expect(balanceAfterEdit.availableCredits).toBe(balanceBeforeEdit.availableCredits);
    expect(balanceAfterEdit.reservedCredits).toBe(balanceBeforeEdit.reservedCredits);
    expect(db.generationJobs.filter((j) => j.stage === "slides")).toHaveLength(1); // no new job created
    expect(db.slideDeckVersions).toHaveLength(2);
  });

  // Scenario 15: manual edit preserves the upstream ScriptVersion dependency.
  it("preserves the deck's upstream ScriptVersion dependency across a manual edit", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-manual-preserve@example.com");
    const workspaceId = workspaceIdFor("slides-manual-preserve@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);

    await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const editedSlides = [
      {
        id: "slide-1",
        order: 1,
        title: "Edited",
        bullets: ["Edited bullet."],
        mapping: { scriptVersionId, scriptSectionId: "section-2" },
      },
    ];
    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/slides/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ slides: editedSlides });
    expect(editRes.status).toBe(200);
    expect(editRes.body.version.scriptVersionId).toBe(scriptVersionId);
  });

  // Validation on the manual-edit path mirrors the generation path: a
  // malformed mapping must be rejected rather than silently persisted.
  it("rejects a manual edit whose mapping references a non-existent script section", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-manual-invalid@example.com");
    const workspaceId = workspaceIdFor("slides-manual-invalid@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);

    await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const editRes = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessonId}/slides/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({
        slides: [
          {
            id: "slide-1",
            order: 1,
            title: "Bad mapping",
            bullets: ["x"],
            mapping: { scriptVersionId, scriptSectionId: "no-such-section" },
          },
        ],
      });
    expect(editRes.status).toBe(400);
  });
});

describe("Slide deck approval (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 17: approving a deck updates the lesson approval pointer.
  it("approving a slide deck version updates Lesson.approvedSlideDeckVersionId", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-approve@example.com");
    const workspaceId = workspaceIdFor("slides-approve@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.version.status).toBe("approved");
    expect(db.lessons.find((l) => l.id === lessonId)?.approvedSlideDeckVersionId).toBe(versionId);
  });

  // Scenario 16: approved versions are never overwritten - a later
  // regeneration must not alter the already-approved row's own status.
  it("never overwrites an approved slide deck version when a newer version is generated", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-no-overwrite@example.com");
    const workspaceId = workspaceIdFor("slides-no-overwrite@example.com");
    await grantCredits(workspaceId, 2000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId: v1 } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${v1}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-2");

    const v1Row = db.slideDeckVersions.find((v) => v.id === v1)!;
    expect(v1Row.status).toBe("APPROVED");
    expect(db.lessons.find((l) => l.id === lessonId)?.approvedSlideDeckVersionId).toBe(v1);
  });
});

describe("Slide deck regeneration and restore (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 18: regeneration creates a new version.
  it("regenerating slides creates a new version and preserves the previous one", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-regen@example.com");
    const workspaceId = workspaceIdFor("slides-regen@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId: v1 } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const { versionId: v2 } = await runSlidesToCompletion(
      app,
      auth,
      courseId,
      lessonId,
      "attempt-2",
      "Make it punchier",
    );
    expect(v1).not.toBe(v2);
    const v1Row = db.slideDeckVersions.find((v) => v.id === v1)!;
    const v2Row = db.slideDeckVersions.find((v) => v.id === v2)!;
    expect(v2Row.version).toBe(v1Row.version + 1);
    expect(db.slideDeckVersions).toHaveLength(2);
  });

  // Scenario 19: restore creates a new version and preserves history.
  it("restores a prior slide deck version as a new version without deleting history", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-restore@example.com");
    const workspaceId = workspaceIdFor("slides-restore@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId: v1 } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    const { versionId: v2 } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-2");

    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${v1}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(restoreRes.status).toBe(200);
    const v3 = restoreRes.body.version.id as string;
    expect(v3).not.toBe(v1);
    expect(v3).not.toBe(v2);
    expect(restoreRes.body.version.version).toBe(3);

    const v1Slides = (db.slideDeckVersions.find((v) => v.id === v1)!.slideJson as { slides: unknown[] }).slides;
    expect(restoreRes.body.version.slides).toEqual(v1Slides);

    expect(db.slideDeckVersions).toHaveLength(3);
    expect(db.slideDeckVersions.find((v) => v.id === v1)).toBeDefined();
    expect(db.slideDeckVersions.find((v) => v.id === v2)).toBeDefined();

    // Restoration itself must not have consumed any credits.
    expect(db.generationJobs.filter((j) => j.stage === "slides")).toHaveLength(2); // only the two real generations
  });
});

describe("Slide deck staleness propagation (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 20: approving a different ScriptVersion marks affected slide
  // decks stale.
  it("marks the current slide deck stale when a different script version becomes approved", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-stale@example.com");
    const workspaceId = workspaceIdFor("slides-stale@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, outlineVersionId, scriptVersionId: v1Script } = await seedLessonWithApprovedScript(courseId);

    const { versionId: deckId } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");
    expect(db.slideDeckVersions.find((v) => v.id === deckId)?.status).toBe("IN_REVIEW");

    // A new script version is generated and approved, superseding v1Script.
    const v2Script = seedScriptVersion(
      courseId,
      lessonId,
      outlineVersionId,
      2,
      [{ id: "section-1", heading: "New", content: "Updated content." }],
      { approve: false },
    );
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${v2Script}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    void v1Script;

    const deckRow = db.slideDeckVersions.find((v) => v.id === deckId)!;
    expect(deckRow.status).toBe("STALE");
  });

  // Scenario 21: an upstream change for lesson A must not affect lesson B's
  // slide decks.
  it("does not stale another lesson's slide decks when one lesson's script is re-approved", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-stale-isolated@example.com");
    const workspaceId = workspaceIdFor("slides-stale-isolated@example.com");
    await grantCredits(workspaceId, 2000);
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const strategyId = seedApprovedStrategy(courseId, briefId);
    const { outlineVersionId, lessonId: lessonA } = seedApprovedOutline(courseId, briefId, strategyId, 1);
    const scriptA = seedScriptVersion(courseId, lessonA, outlineVersionId, 1, defaultSections);

    // A second lesson under the same course, with its own approved script.
    const moduleId = db.lessons.find((l) => l.id === lessonA)!.moduleId;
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
      approvedSlideDeckVersionId: null,
    });
    seedScriptVersion(courseId, lessonB, outlineVersionId, 1, defaultSections);

    const { versionId: deckA } = await runSlidesToCompletion(app, auth, courseId, lessonA, "attempt-a");
    const { versionId: deckB } = await runSlidesToCompletion(app, auth, courseId, lessonB, "attempt-b");

    // Supersede lesson A's script only.
    const newScriptA = seedScriptVersion(
      courseId,
      lessonA,
      outlineVersionId,
      2,
      [{ id: "section-1", heading: "New", content: "Updated." }],
      { approve: false },
    );
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonA}/scripts/${newScriptA}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    void scriptA;

    expect(db.slideDeckVersions.find((v) => v.id === deckA)?.status).toBe("STALE");
    expect(db.slideDeckVersions.find((v) => v.id === deckB)?.status).toBe("IN_REVIEW");
  });
});

describe("Slide deck authorization (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 22: ownership/isolation checks prevent cross-user access.
  it("isolates slide deck versions between workspaces", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "slides-owner@example.com");
    const workspaceId = workspaceIdFor("slides-owner@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, ownerAuth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);
    const { versionId } = await runSlidesToCompletion(app, ownerAuth, courseId, lessonId, "attempt-1");

    const strangerAuth = await signInAsMock(app, "slides-stranger@example.com");

    const listRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(listRes.status).toBe(404);

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(getRes.status).toBe(404);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/current`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(currentRes.status).toBe(404);

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}/approve`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({});
    expect(approveRes.status).toBe(404);
  });
});

describe("Slide deck generation failure handling and credits (Task 6)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Scenario 23: a generic provider failure preserves the prior usable deck.
  it("maps a forced generic provider failure on the slides stage to FAILED and preserves the existing version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-generic-failure@example.com");
    const workspaceId = workspaceIdFor("slides-generic-failure@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { versionId: v1 } = await runSlidesToCompletion(app, auth, courseId, lessonId, "attempt-1");

    const quoteRes = await createSlidesQuote(app, auth, courseId, lessonId);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "attempt-2");
    const restoreProvider = overrideMockProviderPayload({ forceFailure: true }); // injected at the provider boundary; the accepted snapshot stays equal to its quote

    const claimed = await claimNextJob("worker-1");
    await runClaimedJob(claimed!);
    restoreProvider();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED");
    expect(finishedJob.errorCode).toBe("PROVIDER_FAILURE");
    expect(db.slideDeckVersions).toHaveLength(1);
    expect(db.slideDeckVersions.find((v) => v.id === v1)).toBeDefined();

    // Scenario 24: credit reconciliation behaves consistently with other
    // generation stages - a failed job releases its full reservation.
    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(0);
  });

  // Scenario 25: duplicate/concurrent version creation (same idempotency
  // key) is handled consistently with the existing generation-job pattern -
  // a retried request returns the same job rather than reserving twice or
  // creating two deck versions.
  it("returns the same job for a duplicate idempotency key instead of reserving or generating twice", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "slides-dup@example.com");
    const workspaceId = workspaceIdFor("slides-dup@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const quoteRes = await createSlidesQuote(app, auth, courseId, lessonId);
    expect(quoteRes.status).toBe(201);

    const first = await createJob(app, auth, courseId, quoteRes.body.quote.id, "same-key");
    const second = await createJob(app, auth, courseId, quoteRes.body.quote.id, "same-key");

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.job.id).toBe(first.body.job.id);
    expect(db.generationJobs.filter((j) => j.stage === "slides")).toHaveLength(1);

    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(quoteRes.body.quote.estimatedCredits);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.4B.5.6-Fix1 (H14, F44 / D68). Deck edit and restore create a NEW live version, so they require the deck's script to still be the lesson's eligible approved script on a
// current Strategy / Outline basis. Historical reads and exports are unaffected. NOT executed under Vitest in the authoring environment. Concurrent version allocation depends on the
// real Course row lock and is covered by the PostgreSQL file (b56.f44.deckVersionAllocation.postgres.integration.test.ts), not by this in-memory fake.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("B5.6 F44: slide deck edit and restore require a current script basis (SLIDE_DECK_BASIS_SUPERSEDED)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  async function setup(email: string) {
    const app = createApp();
    const auth = await signInAsMock(app, email);
    const workspaceId = workspaceIdFor(email);
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const seeded = await seedLessonWithApprovedScript(courseId);
    const { versionId: v1 } = await runSlidesToCompletion(app, auth, courseId, seeded.lessonId, "attempt-1");
    const slides = [{ id: "slide-1", order: 1, title: "Edited", bullets: ["b"], mapping: { scriptVersionId: seeded.scriptVersionId, scriptSectionId: "section-1" } }];
    const edit = () =>
      request(app).patch(`/api/courses/${courseId}/lessons/${seeded.lessonId}/slides/current`).set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ slides });
    const restore = (id: string) =>
      request(app).post(`/api/courses/${courseId}/lessons/${seeded.lessonId}/slides/${id}/restore`).set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({});
    return { app, auth, courseId, ...seeded, v1, edit, restore };
  }

  it("a valid edit and a valid restore on a current basis still create one new version each", async () => {
    const s = await setup("b56-f44-deck-valid@example.com");
    expect((await s.edit()).status).toBe(200);
    expect(db.slideDeckVersions).toHaveLength(2);
    const r = await s.restore(s.v1);
    expect(r.status).toBe(200);
    expect(r.body.version.version).toBe(3);
  });

  it("refuses an edit once a different script was approved: coded 409, no new row", async () => {
    const s = await setup("b56-f44-deck-edit@example.com");
    seedScriptVersion(s.courseId, s.lessonId, s.outlineVersionId, 2, defaultSections); // approves script v2: the deck's script is no longer the approved pointer
    const res = await s.edit();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SLIDE_DECK_BASIS_SUPERSEDED");
    expect(db.slideDeckVersions).toHaveLength(1);
  });

  it("refuses a restore on a superseded script basis: coded 409, no new row", async () => {
    const s = await setup("b56-f44-deck-restore@example.com");
    seedScriptVersion(s.courseId, s.lessonId, s.outlineVersionId, 2, defaultSections);
    const res = await s.restore(s.v1);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SLIDE_DECK_BASIS_SUPERSEDED");
    expect(db.slideDeckVersions).toHaveLength(1);
  });

  it("refuses an edit after the approved Strategy was replaced (outline strategy basis)", async () => {
    const s = await setup("b56-f44-deck-strategy@example.com");
    seedApprovedStrategy(s.courseId, s.briefId, 2);
    const res = await s.edit();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SLIDE_DECK_BASIS_SUPERSEDED");
    expect(db.slideDeckVersions).toHaveLength(1);
  });

  it("historical reads are unchanged by a superseded basis: the current deck and the version list stay readable", async () => {
    const s = await setup("b56-f44-deck-read@example.com");
    seedScriptVersion(s.courseId, s.lessonId, s.outlineVersionId, 2, defaultSections);
    const cur = await request(s.app).get(`/api/courses/${s.courseId}/lessons/${s.lessonId}/slides/current`).set("Cookie", s.auth.cookieHeader);
    expect(cur.status).toBe(200);
    expect(cur.body.deck.id).toBe(s.v1); // GET /slides/current returns the deck under `deck` (existing contract)
    const list = await request(s.app).get(`/api/courses/${s.courseId}/lessons/${s.lessonId}/slides`).set("Cookie", s.auth.cookieHeader);
    expect(list.status).toBe(200);
  });

  it("an edit with an invalid script mapping is still a 400 (existing contract unchanged)", async () => {
    const s = await setup("b56-f44-deck-existing@example.com");
    const bad = await request(s.app)
      .patch(`/api/courses/${s.courseId}/lessons/${s.lessonId}/slides/current`)
      .set("Cookie", s.auth.cookieHeader)
      .set("X-CSRF-Token", s.auth.csrfToken)
      .send({ slides: [{ id: "slide-1", order: 1, title: "x", bullets: ["b"], mapping: { scriptVersionId: s.scriptVersionId, scriptSectionId: "no-such-section" } }] });
    expect(bad.status).toBe(400);
  });
});
