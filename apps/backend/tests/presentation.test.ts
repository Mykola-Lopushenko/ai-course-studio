import { describe, expect, it, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import type { AuthedContext } from "./helpers/http";
import {
  slideDeckVersionSchema,
  slideSchema,
  slideLayoutSchema,
  slideVisualSchema,
} from "@ai-course-builder/shared";

// Task 7's render/download endpoints write and read real files through
// LocalFilesystemStorageAdapter, exactly like Task 3B's sources module -
// see sources.test.ts's identical isolation comment/pattern. Point
// UPLOAD_STORAGE_DIR at an isolated temp directory for this file's run so
// these tests never touch or pollute the project's real storage/uploads
// folder (or collide with sources.test.ts's own isolated directory), and
// clean it up afterwards.
const testStorageDir = path.join(os.tmpdir(), `ai-course-builder-presentation-test-${Date.now()}`);
process.env.UPLOAD_STORAGE_DIR = testStorageDir;

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

afterAll(async () => {
  await rm(testStorageDir, { recursive: true, force: true });
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { pollOnce } = await import("../src/modules/generation/generation.worker");
const { pptxGenJsPresentationProvider } = await import("../src/providers/presentation/pptxgenjsProvider");

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Presentation Test Course") {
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
    title: "Lesson 1.1: Requesting Leave",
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

function seedScriptVersion(
  courseId: string,
  lessonId: string,
  outlineVersionId: string,
  version: number,
  sections: { id: string; heading: string; content: string }[],
) {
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
    status: "APPROVED",
    wordCount: 42,
    durationSeconds: 17,
    approvedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const lesson = db.lessons.find((l) => l.id === lessonId)!;
  lesson.approvedScriptVersionId = id;
  return id;
}

const defaultSections = [
  { id: "section-1", heading: "Intro", content: "This lesson introduces the core idea." },
  { id: "section-2", heading: "Deep Dive", content: "We go deeper into the mechanics here." },
  { id: "section-3", heading: "Wrap-up", content: "We summarize what was covered." },
];

async function createSlidesQuote(app: Express, auth: AuthedContext, courseId: string, lessonId: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "slides", stageInput: { lessonId } });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

/** Generates a slide deck end-to-end through the real quote/job/mock-AI
 * pipeline - no shortcuts - so "mock provider flow" (Task 7 scenario) is
 * exercised by every test in this file, not just a dedicated one. */
async function generateSlideDeck(app: Express, auth: AuthedContext, courseId: string, lessonId: string, key: string) {
  const quoteRes = await createSlidesQuote(app, auth, courseId, lessonId);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  expect(finishedJob.status).toBe("SUCCEEDED");
  return finishedJob.targetId as string;
}

async function seedLessonWithApprovedScript(courseId: string, sections = defaultSections) {
  const briefId = seedApprovedCanonicalBrief(courseId);
  const strategyId = seedApprovedStrategy(courseId, briefId);
  const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, strategyId, 1);
  const scriptVersionId = seedScriptVersion(courseId, lessonId, outlineVersionId, 1, sections);
  return { briefId, strategyId, outlineVersionId, lessonId, scriptVersionId };
}

/** A real .pptx file is a ZIP container - every ZIP (and therefore every
 * valid .pptx) begins with this 4-byte local-file-header signature. Used
 * instead of any byte-exact comparison (explicitly disallowed by Task 7's
 * test guidance) to confirm "generated PPTX is non-empty and has the
 * expected file type" without depending on PptxGenJS's exact output. */
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function binaryParser(res: NodeJS.ReadableStream & { setEncoding: (enc: string) => void }, callback: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

describe("Presentation schema validation (Task 7)", () => {
  it("accepts a slide with a layout, subtitle, and visual placeholder", () => {
    const parsed = slideSchema.safeParse({
      id: "slide-1",
      order: 1,
      title: "Welcome",
      subtitle: "A quick overview",
      layout: "title",
      bullets: ["Point one"],
      visual: { kind: "diagram", description: "Timeline showing the leave process" },
      mapping: { scriptVersionId: "sv-1", scriptSectionId: "section-1" },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts a slide with no bullets at all (title/divider/callout slides)", () => {
    const parsed = slideSchema.safeParse({
      id: "slide-1",
      order: 1,
      title: "Section One",
      layout: "section_divider",
      mapping: { scriptVersionId: "sv-1", scriptSectionId: "section-1" },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects an unknown slide layout", () => {
    expect(slideLayoutSchema.safeParse("full_screen_video").success).toBe(false);
  });

  it("rejects a visual placeholder with an unknown kind", () => {
    expect(slideVisualSchema.safeParse({ kind: "video", description: "x" }).success).toBe(false);
  });

  it("requires pptxFile to be present (possibly null) on a wire SlideDeckVersion", () => {
    const base = {
      id: "v1",
      lessonId: "l1",
      courseId: "c1",
      scriptVersionId: "sv1",
      generationJobId: null,
      version: 1,
      slides: [],
      instructions: null,
      status: "in_review",
      approvedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    expect(slideDeckVersionSchema.safeParse(base).success).toBe(false); // missing pptxFile
    expect(slideDeckVersionSchema.safeParse({ ...base, pptxFile: null }).success).toBe(true);
    expect(
      slideDeckVersionSchema.safeParse({
        ...base,
        pptxFile: { artifactId: "a1", mimeType: "application/x", size: 1234, renderedAt: new Date().toISOString() },
      }).success,
    ).toBe(true);
  });
});

describe("PresentationProvider rendering (Task 7)", () => {
  it("renders a non-empty, valid-type .pptx buffer directly from the provider", async () => {
    const rendered = await pptxGenJsPresentationProvider.renderPresentation({
      lessonTitle: "Requesting Leave",
      courseTitle: "HR Fundamentals",
      slides: [
        {
          id: "slide-1",
          order: 1,
          title: "Requesting Leave",
          subtitle: "HR Fundamentals",
          layout: "title",
          mapping: { scriptVersionId: "sv-1", scriptSectionId: "section-1" },
        },
        {
          id: "slide-2",
          order: 2,
          title: "The Process",
          layout: "title_bullets",
          bullets: ["Step one", "Step two", "Step three"],
          visual: { kind: "diagram", description: "Timeline showing the leave process" },
          notes: "Mention the HR portal link.",
          mapping: { scriptVersionId: "sv-1", scriptSectionId: "section-1" },
        },
        {
          id: "slide-3",
          order: 3,
          title: "Key Takeaway",
          layout: "callout",
          bullets: ["Always file your request at least two weeks in advance."],
          mapping: { scriptVersionId: "sv-1", scriptSectionId: "section-1" },
        },
        {
          id: "slide-4",
          order: 4,
          title: "Compare Options",
          layout: "two_column",
          bullets: ["Paid leave", "Unpaid leave", "Must be pre-approved", "No approval needed"],
          mapping: { scriptVersionId: "sv-1", scriptSectionId: "section-1" },
        },
        {
          id: "slide-5",
          order: 5,
          title: "Summary",
          layout: "summary",
          bullets: ["Recap of the leave process."],
          mapping: { scriptVersionId: "sv-1", scriptSectionId: "section-1" },
        },
      ],
    });

    expect(rendered.mimeType).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(rendered.buffer.length).toBeGreaterThan(0);
    expect(rendered.buffer.subarray(0, 4)).toEqual(ZIP_SIGNATURE);
  });

  it("rejects rendering a deck with zero slides", async () => {
    await expect(
      pptxGenJsPresentationProvider.renderPresentation({ lessonTitle: "Empty", courseTitle: "Course", slides: [] }),
    ).rejects.toThrow();
  });
});

describe("Presentation rendering via the API (Task 7)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // Missing prerequisite content: cannot render before any slide deck exists.
  it("returns 404 when rendering a lesson with no slide deck yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "pres-no-deck@example.com");
    const workspaceId = workspaceIdFor("pres-no-deck@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const res = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/current/render`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(res.status).toBe(404);
  });

  // Mock provider flow end-to-end: generate (mock AI) -> render (PptxGenJS,
  // no AI credentials needed for rendering at all) -> persistence -> download.
  it("generates, renders, persists, and downloads a presentation end-to-end with no external AI credentials", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "pres-e2e@example.com");
    const workspaceId = workspaceIdFor("pres-e2e@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const deckVersionId = await generateSlideDeck(app, auth, courseId, lessonId, "attempt-1");

    const beforeRender = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}`)
      .set("Cookie", auth.cookieHeader);
    expect(beforeRender.body.version.pptxFile).toBeNull();

    const renderRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}/render`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(renderRes.status).toBe(200);
    expect(renderRes.body.version.pptxFile).not.toBeNull();
    expect(renderRes.body.version.pptxFile.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(renderRes.body.version.pptxFile.size).toBeGreaterThan(0);
    // Rendering must not touch the structured content or create a new version.
    expect(renderRes.body.version.id).toBe(deckVersionId);
    expect(renderRes.body.version.version).toBe(1);
    expect(db.slideDeckVersions).toHaveLength(1);

    const artifactRow = db.artifacts.find((a) => a.id === renderRes.body.version.pptxFile.artifactId);
    expect(artifactRow).toBeDefined();
    expect(artifactRow?.mimeType).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(artifactRow?.size).toBeGreaterThan(0);

    const downloadRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}/download`)
      .set("Cookie", auth.cookieHeader)
      .buffer(true)
      .parse(binaryParser);
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers["content-type"]).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(downloadRes.headers["content-disposition"]).toMatch(/attachment; filename=".*\.pptx"/);
    const body = downloadRes.body as Buffer;
    expect(body.length).toBeGreaterThan(0);
    expect(body.subarray(0, 4)).toEqual(ZIP_SIGNATURE);

    // No AI credits were spent on rendering itself - only the one earlier
    // "slides" generation job consumed any.
    const balance = await getBalance(workspaceId);
    expect(balance.availableCredits).toBe(920); // 1000 - 80 (flat-rate 100 * 80%)
  });

  // Regeneration/version behavior: re-rendering the same version replaces
  // its file without creating a new SlideDeckVersion and without leaving
  // the old Artifact behind.
  it("re-rendering the same version replaces the stored file rather than creating a new version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "pres-rerender@example.com");
    const workspaceId = workspaceIdFor("pres-rerender@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);
    const deckVersionId = await generateSlideDeck(app, auth, courseId, lessonId, "attempt-1");

    const first = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}/render`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    const firstArtifactId = first.body.version.pptxFile.artifactId as string;

    const second = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}/render`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    const secondArtifactId = second.body.version.pptxFile.artifactId as string;

    expect(secondArtifactId).not.toBe(firstArtifactId);
    expect(db.slideDeckVersions).toHaveLength(1);
    expect(second.body.version.id).toBe(deckVersionId);
    // The superseded artifact was cleaned up, not left dangling.
    expect(db.artifacts.find((a) => a.id === firstArtifactId)).toBeUndefined();
    expect(db.artifacts.find((a) => a.id === secondArtifactId)).toBeDefined();
  });

  // "current" render/download convenience routes.
  it("supports rendering and downloading via the /current alias", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "pres-current@example.com");
    const workspaceId = workspaceIdFor("pres-current@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);
    await generateSlideDeck(app, auth, courseId, lessonId, "attempt-1");

    const renderRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/current/render`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(renderRes.status).toBe(200);

    const downloadRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/current/download`)
      .set("Cookie", auth.cookieHeader)
      .buffer(true)
      .parse(binaryParser);
    expect(downloadRes.status).toBe(200);
    expect((downloadRes.body as Buffer).length).toBeGreaterThan(0);
  });

  // Invalid IDs.
  it("returns 404 for a render/download/get request against a bogus version id", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "pres-bogus-id@example.com");
    const workspaceId = workspaceIdFor("pres-bogus-id@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);
    await generateSlideDeck(app, auth, courseId, lessonId, "attempt-1");

    const bogusId = "not-a-real-version-id";
    const getRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/${bogusId}`)
      .set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(404);

    const renderRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${bogusId}/render`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(renderRes.status).toBe(404);

    const downloadRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/${bogusId}/download`)
      .set("Cookie", auth.cookieHeader);
    expect(downloadRes.status).toBe(404);
  });

  // A deck version that exists but has never been rendered yet.
  it("returns 404 when downloading a slide deck version that has not been rendered", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "pres-not-rendered@example.com");
    const workspaceId = workspaceIdFor("pres-not-rendered@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);
    const deckVersionId = await generateSlideDeck(app, auth, courseId, lessonId, "attempt-1");

    const res = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}/download`)
      .set("Cookie", auth.cookieHeader);
    expect(res.status).toBe(404);
  });

  // Ownership/access control: a stranger cannot render or download another
  // workspace's presentation by guessing/reusing IDs.
  it("isolates presentation render/download between workspaces", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "pres-owner@example.com");
    const workspaceId = workspaceIdFor("pres-owner@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, ownerAuth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);
    const deckVersionId = await generateSlideDeck(app, ownerAuth, courseId, lessonId, "attempt-1");
    await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}/render`)
      .set("Cookie", ownerAuth.cookieHeader)
      .set("X-CSRF-Token", ownerAuth.csrfToken)
      .send({});

    const strangerAuth = await signInAsMock(app, "pres-stranger@example.com");

    const renderRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}/render`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({});
    expect(renderRes.status).toBe(404);

    const downloadRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/slides/${deckVersionId}/download`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(downloadRes.status).toBe(404);
  });
});
