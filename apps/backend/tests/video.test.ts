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
const { pollOnce } = await import("../src/modules/generation/generation.worker");

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Video Test Course") {
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title });
  return res.body.course.id as string;
}

// --- Fixture-seeding helpers, duplicated from voice.test.ts's own shape
// (not exported from that file) rather than imported, mirroring this
// repo's existing convention of each test file owning its own fixture
// seeding. ---

function seedApprovedCanonicalBrief(courseId: string, version = 1) {
  const briefId = `cbv-${courseId}-v${version}`;
  db.canonicalBriefVersions.push({
    id: briefId,
    courseId,
    version,
    basisBriefVersionId: null,
    contentJson: {},
    aiAnalysisJson: null,
    status: "APPROVED",
    confirmedAt: new Date(),
    createdAt: new Date(),
  });
  return briefId;
}

function seedApprovedOutline(courseId: string, canonicalBriefVersionId: string, version = 1) {
  const outlineVersionId = `ov-${courseId}-v${version}`;
  db.outlineVersions.push({
    id: outlineVersionId,
    courseId,
    canonicalBriefVersionId,
    researchRunId: null,
    strategyVersionId: null,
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
    approvedAudioVersionId: null,
    approvedVideoVersionId: null,
  } as never);
  const course = db.courses.find((c) => c.id === courseId)!;
  course.approvedOutlineVersionId = outlineVersionId;
  return { outlineVersionId, moduleId, lessonId };
}

function seedScriptVersion(
  courseId: string,
  lessonId: string,
  outlineVersionId: string,
  version: number,
  content: string,
) {
  const scriptId = `scv-${lessonId}-v${version}`;
  db.scriptVersions.push({
    id: scriptId,
    lessonId,
    courseId,
    outlineVersionId,
    generationJobId: null,
    version,
    contentJson: { lessonTitle: `Lesson Title v${version}`, content, sections: [], sourceReferences: [] },
    instructions: null,
    status: "APPROVED",
    wordCount: content.split(/\s+/).length,
    durationSeconds: 17,
    approvedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const lesson = db.lessons.find((l) => l.id === lessonId)!;
  lesson.approvedScriptVersionId = scriptId;
  return scriptId;
}

// BUGFIX (Task 15A targeted correction): accepts an optional `version` so a
// test can seed a SECOND, genuinely distinct lesson within the SAME course.
// Every id this function (and its callees) derives - outlineVersionId,
// moduleId, lessonId, scriptVersionId - is a pure function of
// `courseId` + `version` alone (never of `content`), so two calls for the
// same courseId that both omit `version` collide on every one of those
// ids. Defaulting to 1 keeps every existing single-lesson-per-course call
// site byte-for-byte unchanged.
async function seedLessonWithApprovedScript(
  courseId: string,
  content = "This is the lesson's narration text.",
  version = 1,
) {
  const briefId = seedApprovedCanonicalBrief(courseId, version);
  const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, version);
  const scriptVersionId = seedScriptVersion(courseId, lessonId, outlineVersionId, version, content);
  return { briefId, outlineVersionId, lessonId, scriptVersionId };
}

function seedApprovedSlideDeck(
  courseId: string,
  lessonId: string,
  scriptVersionId: string,
  version = 1,
  status: "APPROVED" | "IN_REVIEW" | "WAIVED" | "STALE" = "APPROVED",
) {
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
    status,
    pptxArtifactId: null,
    pptxMimeType: null,
    pptxFileSize: null,
    pptxRenderedAt: null,
    approvedAt: status === "APPROVED" || status === "WAIVED" ? new Date() : null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  if (status === "APPROVED" || status === "WAIVED") {
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    lesson.approvedSlideDeckVersionId = deckId;
  }
  return deckId;
}

function seedApprovedAudio(
  courseId: string,
  lessonId: string,
  scriptVersionId: string,
  version = 1,
  status: "APPROVED" | "IN_REVIEW" | "WAIVED" | "STALE" = "APPROVED",
  durationSeconds = 120,
) {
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
    durationSeconds,
    audioArtifactId: null,
    audioMimeType: null,
    audioFileSize: null,
    audioGeneratedAt: null,
    status,
    approvedAt: status === "APPROVED" || status === "WAIVED" ? new Date() : null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  if (status === "APPROVED" || status === "WAIVED") {
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    lesson.approvedAudioVersionId = audioId;
  }
  return audioId;
}

/** A lesson with an approved ScriptVersion, approved SlideDeckVersion, and
 * approved AudioVersion - i.e. ready for video generation.
 *
 * BUGFIX (Task 15A targeted correction): `version` is threaded through to
 * seedLessonWithApprovedScript so a test seeding a second, unrelated lesson
 * in the SAME course (e.g. to prove staleness is targeted rather than
 * course-wide) passes a different `version` and gets a genuinely distinct
 * lessonId/scriptVersionId/deckVersionId/audioVersionId - not merely a
 * different `content` string, which no id in this chain is derived from.
 * Defaulting to 1 keeps every existing call site unchanged. */
async function seedReadyLesson(
  courseId: string,
  content = "Narration text for the video foundation tests.",
  version = 1,
) {
  const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId, content, version);
  const deckVersionId = seedApprovedSlideDeck(courseId, lessonId, scriptVersionId);
  const audioVersionId = seedApprovedAudio(courseId, lessonId, scriptVersionId);
  return { lessonId, scriptVersionId, deckVersionId, audioVersionId };
}

async function createVideoQuote(app: Express, auth: AuthedContext, courseId: string, lessonId: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "video", stageInput: { lessonId } });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

async function runVideoToCompletion(app: Express, auth: AuthedContext, courseId: string, lessonId: string, key: string) {
  const quoteRes = await createVideoQuote(app, auth, courseId, lessonId);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  return { quote: quoteRes.body.quote, job: finishedJob };
}

async function approveSlideDeck(app: Express, auth: AuthedContext, courseId: string, lessonId: string, versionId: string) {
  return request(app)
    .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}/approve`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({});
}

async function approveAudio(app: Express, auth: AuthedContext, courseId: string, lessonId: string, versionId: string) {
  return request(app)
    .post(`/api/courses/${courseId}/lessons/${lessonId}/audio/${versionId}/approve`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({});
}

function binaryParser(res: NodeJS.ReadableStream & { setEncoding: (enc: string) => void }, callback: (err: Error | null, body: Buffer) => void) {
  res.setEncoding("binary");
  const chunks: Buffer[] = [];
  res.on("data", (chunk: string) => chunks.push(Buffer.from(chunk, "binary")));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

describe("Video generation foundation (Task 15A)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // A: readiness false without approved slides.
  it("rejects video generation when the lesson has no approved slide deck yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-no-slides@example.com");
    await grantCredits(workspaceIdFor("video-no-slides@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);
    seedApprovedAudio(courseId, lessonId, scriptVersionId); // audio only, no slides

    const res = await createVideoQuote(app, auth, courseId, lessonId);
    expect(res.status).toBe(400);
  });

  // B: readiness false without approved audio.
  it("rejects video generation when the lesson has no approved audio yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-no-audio@example.com");
    await grantCredits(workspaceIdFor("video-no-audio@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);
    seedApprovedSlideDeck(courseId, lessonId, scriptVersionId); // slides only, no audio

    const res = await createVideoQuote(app, auth, courseId, lessonId);
    expect(res.status).toBe(400);
  });

  // C: readiness true with both valid approved dependencies.
  it("accepts a video quote once the lesson has both an approved slide deck and an approved audio track", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-ready@example.com");
    await grantCredits(workspaceIdFor("video-ready@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, deckVersionId, audioVersionId } = await seedReadyLesson(courseId);

    const res = await createVideoQuote(app, auth, courseId, lessonId);
    expect(res.status).toBe(201);
    expect(res.body.quote.costDriversJson.stageInput.deckVersionId).toBe(deckVersionId);
    expect(res.body.quote.costDriversJson.stageInput.audioVersionId).toBe(audioVersionId);
  });

  // D: a dependency that has gone stale by quote time rejects generation.
  it("rejects a video quote once the lesson's approved slide deck has gone stale", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-stale-quote@example.com");
    await grantCredits(workspaceIdFor("video-stale-quote@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, deckVersionId } = await seedReadyLesson(courseId);

    db.slideDeckVersions.find((v) => v.id === deckVersionId)!.status = "STALE";

    const res = await createVideoQuote(app, auth, courseId, lessonId);
    expect(res.status).toBe(400);
  });

  // E: job snapshot pins the exact deckVersionId/audioVersionId.
  it("pins the exact deckVersionId/audioVersionId into the job's input snapshot", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-pin@example.com");
    await grantCredits(workspaceIdFor("video-pin@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, deckVersionId, audioVersionId } = await seedReadyLesson(courseId);

    const quoteRes = await createVideoQuote(app, auth, courseId, lessonId);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "pin-1");
    const job = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    const stageInput = (job.inputSnapshot as { stageInput?: { deckVersionId?: string; audioVersionId?: string } })
      .stageInput;
    expect(stageInput?.deckVersionId).toBe(deckVersionId);
    expect(stageInput?.audioVersionId).toBe(audioVersionId);
  });

  // F/G: successful mock render creates Artifact + VideoVersion, pinned to
  // the exact source dependencies.
  it("creates an Artifact and a VideoVersion pinned to the exact source dependencies on a successful mock render", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-success@example.com");
    await grantCredits(workspaceIdFor("video-success@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, deckVersionId, audioVersionId } = await seedReadyLesson(courseId);

    const { job } = await runVideoToCompletion(app, auth, courseId, lessonId, "success-1");
    expect(job.status).toBe("SUCCEEDED");
    expect(job.targetType).toBe("VideoVersion");

    const videoVersion = db.videoVersions.find((v) => v.id === job.targetId);
    expect(videoVersion).toBeDefined();
    expect(videoVersion!.deckVersionId).toBe(deckVersionId);
    expect(videoVersion!.audioVersionId).toBe(audioVersionId);
    expect(videoVersion!.status).toBe("IN_REVIEW");
    expect(videoVersion!.videoArtifactId).not.toBeNull();

    const artifact = db.artifacts.find((a) => a.id === videoVersion!.videoArtifactId);
    expect(artifact).toBeDefined();
    expect(artifact!.mimeType).toBe("video/mp4");
    expect(artifact!.size).toBeGreaterThan(0);
  });

  // H: version numbering increments per lesson.
  it("numbers successive VideoVersions for the same lesson sequentially", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-versions@example.com");
    await grantCredits(workspaceIdFor("video-versions@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedReadyLesson(courseId);

    const { job: job1 } = await runVideoToCompletion(app, auth, courseId, lessonId, "ver-1");
    const { job: job2 } = await runVideoToCompletion(app, auth, courseId, lessonId, "ver-2");

    const v1 = db.videoVersions.find((v) => v.id === job1.targetId)!;
    const v2 = db.videoVersions.find((v) => v.id === job2.targetId)!;
    expect(v1.version).toBe(1);
    expect(v2.version).toBe(2);
  });

  // I: approval updates Lesson.approvedVideoVersionId.
  it("sets Lesson.approvedVideoVersionId when a VideoVersion is approved", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-approve@example.com");
    await grantCredits(workspaceIdFor("video-approve@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedReadyLesson(courseId);
    const { job } = await runVideoToCompletion(app, auth, courseId, lessonId, "approve-1");
    const videoId = job.targetId as string;

    const res = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/video/${videoId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(res.status).toBe(200);
    expect(db.lessons.find((l) => l.id === lessonId)!.approvedVideoVersionId).toBe(videoId);
  });

  // J/L: approving a new slide deck version stales only the video(s)
  // pinned to the superseded deck version - never an unrelated lesson's.
  //
  // BUGFIX (Task 15A targeted correction): the "unrelated" lesson below
  // must be seeded with a DIFFERENT `version` from the original. Every id
  // seedReadyLesson derives (lessonId, scriptVersionId, deckVersionId,
  // audioVersionId) is a pure function of courseId + version, never of the
  // `content` string - so two seedReadyLesson(courseId, <content>) calls
  // for the SAME course, differing only in content, silently collide on
  // every one of those ids. That collision (not a production or
  // fake-Prisma defect) was why the "unrelated" video was previously
  // pinned to the literal same deckVersionId as the original and so was
  // legitimately (if confusingly) staled by the correctly-scoped
  // production staleVideosForDeckVersions - it genuinely depended on the
  // deck being superseded. Passing version 2 here gives the "other" lesson
  // its own distinct lessonId/deckVersionId, which the assertions below
  // now explicitly verify before relying on them.
  it("stales only the video pinned to a superseded slide deck version, never an unrelated lesson's video", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-stale-deck@example.com");
    await grantCredits(workspaceIdFor("video-stale-deck@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId, deckVersionId } = await seedReadyLesson(courseId);
    const { job } = await runVideoToCompletion(app, auth, courseId, lessonId, "deck-stale-1");
    const videoId = job.targetId as string;
    expect(db.videoVersions.find((v) => v.id === videoId)!.status).toBe("IN_REVIEW");

    // An unrelated lesson/video, in the SAME course - must remain
    // untouched. Seeded with a distinct `version` so it gets a genuinely
    // distinct lessonId/deckVersionId (see bugfix note above) - a
    // same-course-but-different-dependency case is exactly what would
    // expose an overly broad courseId-only (or lessonId-only) filter.
    const other = await seedReadyLesson(courseId, "A different lesson's narration.", 2);
    expect(other.lessonId).not.toBe(lessonId);
    expect(other.deckVersionId).not.toBe(deckVersionId);
    const { job: otherJob } = await runVideoToCompletion(app, auth, courseId, other.lessonId, "deck-stale-1-other");
    const otherVideoId = otherJob.targetId as string;
    expect(db.videoVersions.find((v) => v.id === otherVideoId)!.deckVersionId).toBe(other.deckVersionId);
    expect(db.videoVersions.find((v) => v.id === otherVideoId)!.deckVersionId).not.toBe(deckVersionId);

    // A new, not-yet-approved SlideDeckVersion for the ORIGINAL lesson.
    const newDeckId = "sdv-new-v2";
    db.slideDeckVersions.push({
      id: newDeckId,
      lessonId,
      courseId,
      scriptVersionId,
      generationJobId: null,
      version: 2,
      slideJson: { slides: [{ id: "s1", order: 1, mapping: { scriptVersionId, scriptSectionId: "sec-1" } }] },
      instructions: null,
      status: "IN_REVIEW",
      pptxArtifactId: null,
      pptxMimeType: null,
      pptxFileSize: null,
      pptxRenderedAt: null,
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const approveRes = await approveSlideDeck(app, auth, courseId, lessonId, newDeckId);
    expect(approveRes.status).toBe(200);

    expect(db.videoVersions.find((v) => v.id === videoId)!.status).toBe("STALE");
    // Same course as the staled video, but pinned to a DIFFERENT
    // deckVersionId - must remain exactly as it was.
    expect(db.videoVersions.find((v) => v.id === otherVideoId)!.status).toBe("IN_REVIEW");
  });

  // K: approving a new audio version stales only the video(s) pinned to
  // the superseded audio version.
  it("stales only the video pinned to a superseded audio version", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-stale-audio@example.com");
    await grantCredits(workspaceIdFor("video-stale-audio@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedReadyLesson(courseId);
    const { job } = await runVideoToCompletion(app, auth, courseId, lessonId, "audio-stale-1");
    const videoId = job.targetId as string;

    const newAudioId = "av-new-v2";
    db.audioVersions.push({
      id: newAudioId,
      lessonId,
      courseId,
      scriptVersionId,
      generationJobId: null,
      version: 2,
      voiceId: "mock-voice-alex",
      voiceSettingsJson: null,
      instructions: null,
      durationSeconds: 90,
      audioArtifactId: null,
      audioMimeType: null,
      audioFileSize: null,
      audioGeneratedAt: null,
      status: "IN_REVIEW",
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const approveRes = await approveAudio(app, auth, courseId, lessonId, newAudioId);
    expect(approveRes.status).toBe(200);

    expect(db.videoVersions.find((v) => v.id === videoId)!.status).toBe("STALE");
  });

  // M: a DB failure after the video file was already durably stored
  // triggers best-effort orphan cleanup, and the job still fails.
  it("cleans up the already-stored video file (best-effort) if the DB success transaction fails after storage succeeded", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-db-fail@example.com");
    const workspaceId = workspaceIdFor("video-db-fail@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedReadyLesson(courseId);

    const quoteRes = await createVideoQuote(app, auth, courseId, lessonId);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "db-fail-1");

    const { storageAdapter } = await import("../src/lib/storage");
    const deleteSpy = vi.spyOn(storageAdapter, "delete");
    // B5.6 R2-Fix1: the F47 pre-provider validation (correctly) defers a job whose
    // Course is already gone, so the Course is now removed AFTER the preflight,
    // right after the file was durably stored (the "storage ok, DB then fails" window).
    let removedCourse: (typeof db.courses)[number] | undefined;
    const origStore = storageAdapter.put.bind(storageAdapter);
    const storeSpy = vi.spyOn(storageAdapter, "put").mockImplementation((async (...args: unknown[]) => {
      const stored = await (origStore as (...a: unknown[]) => Promise<string>)(...args);
      const courseIndex = db.courses.findIndex((c) => c.id === courseId);
      removedCourse = db.courses.splice(courseIndex, 1)[0];
      return stored;
    }) as never);

    await pollOnce("worker-1");
    storeSpy.mockRestore();

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED");
    expect(db.videoVersions.length).toBe(0);
    expect(deleteSpy).toHaveBeenCalled();

    db.courses.push(removedCourse!);
    expect((await getBalance(workspaceId)).reservedCredits).toBe(0);
    deleteSpy.mockRestore();
  });

  // N: authorization/ownership - a different user's lesson is 404, not 403.
  it("returns 404 (not the owner's video data) when a different user requests the same lesson/version ids", async () => {
    const app = createApp();
    const owner = await signInAsMock(app, "video-owner@example.com");
    await grantCredits(workspaceIdFor("video-owner@example.com"), 1000);
    const courseId = await createCourse(app, owner);
    const { lessonId } = await seedReadyLesson(courseId);
    const { job } = await runVideoToCompletion(app, owner, courseId, lessonId, "own-1");
    const videoId = job.targetId as string;

    const intruder = await signInAsMock(app, "video-intruder@example.com");
    const listRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/video`)
      .set("Cookie", intruder.cookieHeader);
    expect(listRes.status).toBe(404);

    const getRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/video/${videoId}`)
      .set("Cookie", intruder.cookieHeader);
    expect(getRes.status).toBe(404);

    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/video/${videoId}/approve`)
      .set("Cookie", intruder.cookieHeader)
      .set("X-CSRF-Token", intruder.csrfToken)
      .send({});
    expect(approveRes.status).toBe(404);

    const downloadRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/video/${videoId}/download`)
      .set("Cookie", intruder.cookieHeader);
    expect(downloadRes.status).toBe(404);
  });

  // O/P/Q: download Range behavior, mirroring Task 14G's established
  // audio behavior exactly (now shared via lib/http/rangeDownload.ts).
  describe("video download: HTTP Range / seeking support", () => {
    async function seedDownloadableVideo(app: Express, auth: AuthedContext, courseId: string, key: string) {
      const { lessonId } = await seedReadyLesson(courseId);
      const { job } = await runVideoToCompletion(app, auth, courseId, lessonId, key);
      const videoVersion = db.videoVersions.find((v) => v.id === job.targetId)!;
      const artifact = db.artifacts.find((a) => a.id === videoVersion.videoArtifactId)!;
      return { lessonId, versionId: videoVersion.id, size: artifact.size as number };
    }

    it("O: a plain GET returns the full file as 200 with Accept-Ranges and Content-Length", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "video-download-plain@example.com");
      await grantCredits(workspaceIdFor("video-download-plain@example.com"), 1000);
      const courseId = await createCourse(app, auth);
      const { lessonId, versionId, size } = await seedDownloadableVideo(app, auth, courseId, "dl-plain-1");

      const res = await request(app)
        .get(`/api/courses/${courseId}/lessons/${lessonId}/video/${versionId}/download`)
        .set("Cookie", auth.cookieHeader)
        .parse(binaryParser);
      expect(res.status).toBe(200);
      expect(res.headers["accept-ranges"]).toBe("bytes");
      expect(res.headers["content-type"]).toBe("video/mp4");
      expect(Number(res.headers["content-length"])).toBe(size);
      expect((res.body as Buffer).length).toBe(size);
    });

    it("P: a valid byte Range returns 206 with the correct Content-Range/Content-Length and exact bytes", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "video-download-range@example.com");
      await grantCredits(workspaceIdFor("video-download-range@example.com"), 1000);
      const courseId = await createCourse(app, auth);
      const { lessonId, versionId, size } = await seedDownloadableVideo(app, auth, courseId, "dl-range-1");

      const full = await request(app)
        .get(`/api/courses/${courseId}/lessons/${lessonId}/video/${versionId}/download`)
        .set("Cookie", auth.cookieHeader)
        .parse(binaryParser);

      const res = await request(app)
        .get(`/api/courses/${courseId}/lessons/${lessonId}/video/${versionId}/download`)
        .set("Cookie", auth.cookieHeader)
        .set("Range", "bytes=0-9")
        .parse(binaryParser);
      expect(res.status).toBe(206);
      expect(res.headers["content-range"]).toBe(`bytes 0-9/${size}`);
      expect(Number(res.headers["content-length"])).toBe(10);
      expect((res.body as Buffer).equals((full.body as Buffer).subarray(0, 10))).toBe(true);
    });

    it("Q: an unsatisfiable Range returns 416 with Content-Range: bytes */<total>", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "video-download-416@example.com");
      await grantCredits(workspaceIdFor("video-download-416@example.com"), 1000);
      const courseId = await createCourse(app, auth);
      const { lessonId, versionId, size } = await seedDownloadableVideo(app, auth, courseId, "dl-416-1");

      const res = await request(app)
        .get(`/api/courses/${courseId}/lessons/${lessonId}/video/${versionId}/download`)
        .set("Cookie", auth.cookieHeader)
        .set("Range", "bytes=999999999-")
        .parse(binaryParser);
      expect(res.status).toBe(416);
      expect(res.headers["content-range"]).toBe(`bytes */${size}`);
    });

    it("Q: a malformed Range header is ignored and the full file is served as 200", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "video-download-malformed@example.com");
      await grantCredits(workspaceIdFor("video-download-malformed@example.com"), 1000);
      const courseId = await createCourse(app, auth);
      const { lessonId, versionId, size } = await seedDownloadableVideo(app, auth, courseId, "dl-malformed-1");

      for (const malformed of ["items=0-10", "bytes=", "bytes=-", "bytes=abc-10", "bytes=10-5"]) {
        const res = await request(app)
          .get(`/api/courses/${courseId}/lessons/${lessonId}/video/${versionId}/download`)
          .set("Cookie", auth.cookieHeader)
          .set("Range", malformed)
          .parse(binaryParser);
        expect(res.status).toBe(200);
        expect(Number(res.headers["content-length"])).toBe(size);
      }
    });

    // R: confirms the pre-existing audio Range behavior (Task 14G) is
    // unaffected by this task's shared-helper extraction - the full
    // behavior matrix is already covered by voice.test.ts's own Range
    // suite; this is a direct smoke-check from within THIS file.
    it("R: the existing generated-audio Range download still returns 206 for a valid Range", async () => {
      const app = createApp();
      const auth = await signInAsMock(app, "video-audio-regression@example.com");
      await grantCredits(workspaceIdFor("video-audio-regression@example.com"), 1000);
      const courseId = await createCourse(app, auth);
      const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);
      const quoteRes = await request(app)
        .post(`/api/generation/courses/${courseId}/quotes`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ stage: "voice", stageInput: { lessonId, voiceId: "mock-voice-alex" } });
      const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "audio-regression-1");
      await pollOnce("worker-1");
      const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
      const audioVersionId = finishedJob.targetId as string;

      const res = await request(app)
        .get(`/api/courses/${courseId}/lessons/${lessonId}/audio/${audioVersionId}/download`)
        .set("Cookie", auth.cookieHeader)
        .set("Range", "bytes=0-9")
        .parse(binaryParser);
      expect(res.status).toBe(206);
      expect(Number(res.headers["content-length"])).toBe(10);
    });
  });

  // D continued / S: a dependency that goes stale AFTER job creation but
  // BEFORE execution is caught by runVideoGeneration's own revalidation,
  // and the failure does not charge or double-charge credits.
  it("S: a dependency that goes stale between job creation and execution fails the job without charging credits", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-stale-execution@example.com");
    const workspaceId = workspaceIdFor("video-stale-execution@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, deckVersionId } = await seedReadyLesson(courseId);

    const quoteRes = await createVideoQuote(app, auth, courseId, lessonId);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "exec-stale-1");

    // Simulate a deck version going stale in the window between job
    // creation and execution (e.g. another deck version was approved in
    // the interim).
    db.slideDeckVersions.find((v) => v.id === deckVersionId)!.status = "STALE";

    await pollOnce("worker-1");

    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("FAILED_VALIDATION");
    expect(db.videoVersions.length).toBe(0);
    expect((await getBalance(workspaceId)).reservedCredits).toBe(0);
    expect(finishedJob.actualCreditsUsed).toBeNull();
  });

  // T: idempotency follows existing GenerationJob behavior.
  it("T: a duplicate job-creation request with the same idempotency key does not reserve credits twice", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "video-idempotent@example.com");
    const workspaceId = workspaceIdFor("video-idempotent@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedReadyLesson(courseId);

    const quoteRes = await createVideoQuote(app, auth, courseId, lessonId);
    const first = await createJob(app, auth, courseId, quoteRes.body.quote.id, "idempotent-1");
    const second = await createJob(app, auth, courseId, quoteRes.body.quote.id, "idempotent-1");
    expect(second.body.job.id).toBe(first.body.job.id);
    expect((await getBalance(workspaceId)).reservedCredits).toBe(quoteRes.body.quote.estimatedCredits);
    const reserveEntries = db.creditLedgerEntries.filter((e) => e.jobId === first.body.job.id && e.type === "RESERVE");
    expect(reserveEntries.length).toBe(1);
  });
});
