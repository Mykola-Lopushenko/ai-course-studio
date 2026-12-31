import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { env } = await import("../src/config/env");
const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { pollOnce } = await import("../src/modules/generation/generation.worker");
const { normalizeNarrationText, chunkNarrationText, measureMp3DurationSeconds, runVoiceGeneration } = await import(
  "../src/modules/voice/voice.service"
);
const { storageAdapter } = await import("../src/lib/storage");
const { mockTtsProvider } = await import("../src/providers/tts/mockTtsProvider");
const { getTtsModelCapability, UnknownTtsModelCapabilityError } = await import("../src/providers/tts/capabilities");

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Voice Test Course") {
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title });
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
      content,
      sections: [],
      sourceReferences: [],
    },
    instructions: null,
    status: approve ? "APPROVED" : "IN_REVIEW",
    wordCount: content.split(/\s+/).length,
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

async function seedLessonWithApprovedScript(courseId: string, content = "This is the lesson's narration text.") {
  const briefId = seedApprovedCanonicalBrief(courseId);
  const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, 1);
  const scriptVersionId = seedScriptVersion(courseId, lessonId, outlineVersionId, 1, content);
  return { briefId, outlineVersionId, lessonId, scriptVersionId };
}

async function createVoiceQuote(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  lessonId: string,
  voiceId = "mock-voice-alex",
) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "voice", stageInput: { lessonId, voiceId } });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

async function runVoiceToCompletion(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  lessonId: string,
  key: string,
  voiceId = "mock-voice-alex",
) {
  const quoteRes = await createVoiceQuote(app, auth, courseId, lessonId, voiceId);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  return { quote: quoteRes.body.quote, job: finishedJob };
}

function binaryParser(res: NodeJS.ReadableStream & { setEncoding: (enc: string) => void }, callback: (err: Error | null, body: Buffer) => void) {
  res.setEncoding("binary");
  const chunks: Buffer[] = [];
  res.on("data", (chunk: string) => chunks.push(Buffer.from(chunk, "binary")));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

/**
 * Task 14G test helper: runs a real voice generation (mock provider) to
 * completion, through the real HTTP -> quote -> job -> worker pipeline,
 * so the resulting Artifact's bytes are ACTUALLY written to disk via the
 * real LocalFilesystemStorageAdapter (never mocked) - Range/seeking
 * support has to be proven against a real file, not a fake Buffer.
 */
async function seedDownloadableAudio(
  app: Express,
  auth: AuthedContext,
  courseId: string,
  content: string,
  key: string,
): Promise<{ lessonId: string; versionId: string; size: number }> {
  const { lessonId } = await seedLessonWithApprovedScript(courseId, content);
  const { job } = await runVoiceToCompletion(app, auth, courseId, lessonId, key);
  const audioVersion = db.audioVersions.find((a) => a.id === job.targetId)!;
  const artifact = db.artifacts.find((a) => a.id === audioVersion.audioArtifactId)!;
  return { lessonId, versionId: audioVersion.id, size: artifact.size as number };
}

describe("Voice generation (Task 14)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  // #1/#2: ownership + approved-script requirement.
  it("rejects a voice quote when the lesson has no approved (or waived) script yet", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-no-script@example.com");
    const courseId = await createCourse(app, auth);
    const briefId = seedApprovedCanonicalBrief(courseId);
    const { lessonId } = seedApprovedOutline(courseId, briefId, 1);

    const res = await createVoiceQuote(app, auth, courseId, lessonId);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/script/i);

    const workspaceId = workspaceIdFor("voice-no-script@example.com");
    await grantCredits(workspaceId, 1000);
    expect((await getBalance(workspaceId)).reservedCredits).toBe(0);
  });

  it("404s a voice quote/version lookup for a lesson belonging to a different workspace's course", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "voice-owner@example.com");
    const courseId = await createCourse(app, ownerAuth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const intruderAuth = await signInAsMock(app, "voice-intruder@example.com");
    const res = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/audio/current`)
      .set("Cookie", intruderAuth.cookieHeader);
    expect(res.status).toBe(404);
  });

  // #3/#4: quote uses normalized narration character count and TTS
  // character-rate pricing, never LLM token pricing.
  it("quotes voice generation using the normalized narration character count and TTS pricing, not LLM token pricing", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-quote@example.com");
    const courseId = await createCourse(app, auth);
    const narration = "A fairly short piece of narration text for this lesson.";
    const { lessonId } = await seedLessonWithApprovedScript(courseId, narration);

    const res = await createVoiceQuote(app, auth, courseId, lessonId);
    expect(res.status).toBe(201);
    expect(res.body.quote.costDriversJson.pricingModel).toBe("tts-character-rate-v1");
    expect(res.body.quote.costDriversJson.characterCount).toBe(narration.length);
    // Task 14C review finding: this previously only checked
    // estimatedCredits > 0, which would pass even if the pricing formula
    // were wrong (e.g. off by 10x, or using the wrong margin/credit-value
    // config) as long as it returned something positive. Compute the
    // EXACT expected value from the same formula the implementation uses
    // ($0.04 per 1,000 characters -> usdCostToCredits's documented
    // ceil((usd / (1 - TARGET_GROSS_MARGIN)) / USD_PER_CREDIT)) using this
    // test's own actual configured env values, so a real pricing/formula
    // regression is caught exactly, not just "some positive number".
    const expectedUsdCost = (narration.length / 1000) * 0.04;
    const expectedCredits = Math.ceil((expectedUsdCost / (1 - env.TARGET_GROSS_MARGIN)) / env.USD_PER_CREDIT);
    expect(res.body.quote.estimatedCredits).toBe(expectedCredits);
  });

  // #5: credits reserve correctly at job creation.
  it("reserves credits for the quoted amount when the voice job is created", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-reserve@example.com");
    const workspaceId = workspaceIdFor("voice-reserve@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const quoteRes = await createVoiceQuote(app, auth, courseId, lessonId);
    await createJob(app, auth, courseId, quoteRes.body.quote.id, "reserve-1");
    expect((await getBalance(workspaceId)).reservedCredits).toBe(quoteRes.body.quote.estimatedCredits);
  });

  // #6/#7/#8/#9: successful mock generation creates an AudioVersion that
  // references the exact ScriptVersion, has an Artifact before SUCCEEDED,
  // and reconciles actual credits.
  it("successfully generates audio via the mock provider: creates an AudioVersion pinned to the approved ScriptVersion, with a persisted Artifact, and reconciles credits", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-success@example.com");
    const workspaceId = workspaceIdFor("voice-success@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);

    const { job } = await runVoiceToCompletion(app, auth, courseId, lessonId, "success-1");
    expect(job.status).toBe("SUCCEEDED");
    expect(job.targetType).toBe("AudioVersion");

    const audio = db.audioVersions.find((a) => a.id === job.targetId)!;
    expect(audio.scriptVersionId).toBe(scriptVersionId);
    expect(audio.version).toBe(1);
    expect(audio.status).toBe("IN_REVIEW");
    expect(audio.audioArtifactId).not.toBeNull();
    expect(audio.audioMimeType).toBe("audio/mpeg");

    const artifact = db.artifacts.find((a) => a.id === audio.audioArtifactId)!;
    expect(artifact).toBeTruthy();
    expect(artifact.type).toBe("lesson_audio_mp3");

    expect(job.actualCreditsUsed).not.toBeNull();
    const balance = await getBalance(workspaceId);
    expect(balance.reservedCredits).toBe(0);
    expect(balance.availableCredits).toBe(1000 - (job.actualCreditsUsed as number));
  });

  // Task 14E, Section G (fixed in 14E.1): the quote pins the voiceId it
  // was created with, and generation must use that pinned voiceId even
  // if a later request tries to smuggle a different one in at
  // job-creation time (simulating "user selects Voice A, gets a quote,
  // changes the UI selector to Voice B, then confirms the old quote").
  // createGenerationJobInputSchema only accepts {quoteId,
  // idempotencyKey} - no stageInput - so this also proves the
  // server-side guarantee can't be bypassed by a buggy or hostile
  // client that sends an extra field anyway.
  //
  // 14E.1 fix: the wire-level GenerationJob (toWireJob in
  // generation.service.ts) deliberately never exposes inputSnapshot -
  // it's an internal implementation detail, not part of the public API
  // - so asserting on jobRes.body.job.inputSnapshot was an invalid
  // intermediate assertion against a field the API never returns. The
  // strongest, most observable proof of pinning is the actual
  // *persisted* effect once the worker runs: this now inspects the fake
  // DB's own job row directly (rather than expanding the public API
  // response) to confirm the smuggled voiceId never reached
  // inputSnapshot, and - the real product guarantee - asserts the
  // resulting AudioVersion.voiceId is still the quote's original voice.
  it("pins full narration to the voiceId the quote was created with, even if the job-creation request also sends a different voiceId", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-pin@example.com");
    const workspaceId = workspaceIdFor("voice-pin@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const quoteRes = await createVoiceQuote(app, auth, courseId, lessonId, "mock-female-01");
    expect(quoteRes.status).toBe(201);
    expect(quoteRes.body.quote.costDriversJson.stageInput.voiceId).toBe("mock-female-01");

    // Smuggle a different voiceId directly in the job-creation POST body.
    // The shared createGenerationJobInputSchema strips unknown keys, and
    // createGenerationJob never reads anything but quote.costDriversJson
    // for inputSnapshot, so this must be silently ignored.
    const jobRes = await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({
        quoteId: quoteRes.body.quote.id,
        idempotencyKey: "pin-1",
        stageInput: { lessonId, voiceId: "mock-male-01" },
      });
    expect(jobRes.status).toBe(201);

    // Inspect the fake DB's job row directly - inputSnapshot is an
    // internal field, never part of the public GenerationJob response.
    const createdJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    const createdSnapshot = createdJob.inputSnapshot as { stageInput?: { voiceId?: string } } | null;
    expect(createdSnapshot?.stageInput?.voiceId).toBe("mock-female-01");

    const didWork = await pollOnce("worker-1");
    expect(didWork).toBe(true);
    const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
    expect(finishedJob.status).toBe("SUCCEEDED");

    // The real, observable product guarantee: the persisted AudioVersion
    // was narrated with Voice A, never the smuggled Voice B.
    const audio = db.audioVersions.find((a) => a.id === finishedJob.targetId)!;
    expect(audio.voiceId).toBe("mock-female-01");
  });

  // #10/#11: a forced TTS failure creates no AudioVersion and releases the reservation.
  it("a failed TTS generation creates no AudioVersion and fully releases the reservation", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-fail@example.com");
    const workspaceId = workspaceIdFor("voice-fail@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { job } = await runVoiceToCompletion(app, auth, courseId, lessonId, "fail-1", "__force_failure__");
    expect(job.status).toBe("FAILED");
    expect(db.audioVersions.length).toBe(0);
    expect((await getBalance(workspaceId)).reservedCredits).toBe(0);
    expect((await getBalance(workspaceId)).availableCredits).toBe(1000);
  });

  it("a forced TTS validation failure fails the job as FAILED_VALIDATION", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-validation-fail@example.com");
    await grantCredits(workspaceIdFor("voice-validation-fail@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const { job } = await runVoiceToCompletion(app, auth, courseId, lessonId, "fail-2", "__force_validation_failure__");
    expect(job.status).toBe("FAILED_VALIDATION");
  });

  // Task 14C review finding: Decision 8's fallback chunking path
  // (splitting narration into multiple TTS requests, then Buffer.concat-ing
  // each chunk's independently-encoded MP3 response) was never exercised
  // end-to-end, and concatenating multiple independently-encoded MP3
  // buffers cannot be proven safe without a real provider response to
  // inspect (see voice.service.ts's own comment at this check). Narration
  // long enough to require more than one chunk must therefore be rejected
  // as a validation failure, never silently concatenated into possibly
  // corrupt audio.
  // Task 14F.1: the request-size ceiling is now model-aware (see
  // providers/tts/capabilities.ts) rather than a flat, provider-wide
  // 4,500-character placeholder - so this test now needs narration that
  // exceeds the MOCK provider's own configured safe limit (40,000,
  // mirroring eleven_flash_v2_5's real limit for dev/test parity - see
  // capabilities.ts's "mock:mock" entry), not the old, incorrect 4,500.
  it("rejects narration that would require splitting into multiple TTS requests, rather than concatenating multiple encoded MP3 chunks", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-oversized@example.com");
    await grantCredits(workspaceIdFor("voice-oversized@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    // Comfortably over the mock provider's safeMaxCharactersPerRequest (40,000).
    const longContent = "This sentence is part of a very long narration script. ".repeat(800);
    expect(longContent.length).toBeGreaterThan(40000);
    const { lessonId } = await seedLessonWithApprovedScript(courseId, longContent);

    const { job } = await runVoiceToCompletion(app, auth, courseId, lessonId, "oversized-1");
    expect(job.status).toBe("FAILED_VALIDATION");
    expect(job.errorMessage).toMatch(/too long for a single text-to-speech request/i);
    // The new, model-aware message should cite the real figures, never
    // the old, incorrect flat 4,500 limit.
    expect(job.errorMessage).toMatch(/application safe limit 40000/i);
    expect(job.errorMessage).toMatch(/provider documented limit 40000/i);
    expect(job.errorMessage).not.toMatch(/4,?500/);
    expect(db.audioVersions.length).toBe(0);
    expect((await getBalance(workspaceIdFor("voice-oversized@example.com"))).reservedCredits).toBe(0);
  });

  // #13: a DB failure AFTER the audio was already durably stored triggers
  // best-effort orphan cleanup, and the job still fails (never SUCCEEDED).
  it("cleans up the already-stored audio file (best-effort) if the DB success transaction fails after storage succeeded", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-db-fail@example.com");
    await grantCredits(workspaceIdFor("voice-db-fail@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const quoteRes = await createVoiceQuote(app, auth, courseId, lessonId);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, "db-fail-1");

    const deleteSpy = vi.spyOn(storageAdapter, "delete");
    // Force handleVoiceSuccess's course lookup to fail AFTER
    // runVoiceGeneration has already written the audio file to storage -
    // simulates "storage succeeded, DB transaction then fails".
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
    expect(db.audioVersions.length).toBe(0);
    expect(deleteSpy).toHaveBeenCalled();

    db.courses.push(removedCourse!); // restore for balance assertions below
    expect((await getBalance(workspaceIdFor("voice-db-fail@example.com"))).reservedCredits).toBe(0);
    deleteSpy.mockRestore();
  });

  // #14/#16: script-approval staleness cascade stales dependent audio, and
  // is never triggered by a slide-only change.
  it("stales dependent AudioVersions when a different ScriptVersion becomes approved, but not merely because slides changed", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-stale@example.com");
    await grantCredits(workspaceIdFor("voice-stale@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId);

    const { job } = await runVoiceToCompletion(app, auth, courseId, lessonId, "stale-1");
    const audioId = job.targetId as string;
    expect(db.audioVersions.find((a) => a.id === audioId)!.status).toBe("IN_REVIEW");

    // A manual slide-deck-only edit must NOT stale the audio (audio depends
    // on its ScriptVersion, not SlideDeckVersion).
    db.slideDeckVersions.push({
      id: "sdv-unrelated",
      lessonId,
      courseId,
      scriptVersionId,
      generationJobId: null,
      version: 1,
      slideJson: { slides: [] },
      instructions: null,
      status: "IN_REVIEW",
      pptxArtifactId: null,
      pptxMimeType: null,
      pptxFileSize: null,
      pptxRenderedAt: null,
      approvedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    expect(db.audioVersions.find((a) => a.id === audioId)!.status).toBe("IN_REVIEW");

    // Now approve a *different* ScriptVersion for the same lesson - this
    // must stale the audio built from the superseded one.
    const outlineVersionId = db.scriptVersions.find((s) => s.id === scriptVersionId)!.outlineVersionId as string;
    const newScriptId = seedScriptVersion(courseId, lessonId, outlineVersionId, 2, "Revised narration text.", {
      approve: false,
    });
    const approveRes = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${newScriptId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send();
    expect(approveRes.status).toBe(200);
    expect(db.audioVersions.find((a) => a.id === audioId)!.status).toBe("STALE");
  });

  // #17: regeneration creates a new version rather than overwriting history.
  it("regenerating audio for the same lesson creates a new version, preserving the previous one", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-regen@example.com");
    await grantCredits(workspaceIdFor("voice-regen@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const first = await runVoiceToCompletion(app, auth, courseId, lessonId, "regen-1");
    const second = await runVoiceToCompletion(app, auth, courseId, lessonId, "regen-2");

    const firstAudio = db.audioVersions.find((a) => a.id === first.job.targetId)!;
    const secondAudio = db.audioVersions.find((a) => a.id === second.job.targetId)!;
    expect(firstAudio.version).toBe(1);
    expect(secondAudio.version).toBe(2);
    expect(db.audioVersions.length).toBe(2);
  });

  // #18: approval is optional and does not gate anything else, but is still tracked.
  it("supports optional approval of an AudioVersion, updating the lesson's approved pointer", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-approve@example.com");
    await grantCredits(workspaceIdFor("voice-approve@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);
    const { job } = await runVoiceToCompletion(app, auth, courseId, lessonId, "approve-1");

    const res = await request(app)
      .post(`/api/courses/${courseId}/lessons/${lessonId}/audio/${job.targetId}/approve`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send();
    expect(res.status).toBe(200);
    expect(res.body.version.status).toBe("approved");
    expect(db.lessons.find((l) => l.id === lessonId)!.approvedAudioVersionId).toBe(job.targetId);
  });

  // #23: duplicate/idempotent generation requests do not double-charge.
  it("a duplicate job-creation request with the same idempotency key does not reserve credits twice", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-idempotent@example.com");
    const workspaceId = workspaceIdFor("voice-idempotent@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedLessonWithApprovedScript(courseId);

    const quoteRes = await createVoiceQuote(app, auth, courseId, lessonId);
    const first = await createJob(app, auth, courseId, quoteRes.body.quote.id, "idempotent-1");
    const second = await createJob(app, auth, courseId, quoteRes.body.quote.id, "idempotent-1");
    expect(second.body.job.id).toBe(first.body.job.id);
    expect((await getBalance(workspaceId)).reservedCredits).toBe(quoteRes.body.quote.estimatedCredits);
    // Task 14C review finding: the balance check above could pass even if
    // a duplicate RESERVE ledger entry were written and some other entry
    // happened to offset it, or if reservedCredits were computed from
    // something other than the ledger. Check the ledger itself directly -
    // exactly one RESERVE entry for this job, not merely a balance that
    // happens to come out right.
    const reserveEntries = db.creditLedgerEntries.filter((e) => e.jobId === first.body.job.id && e.type === "RESERVE");
    expect(reserveEntries.length).toBe(1);
  });

  // The voice capability endpoint (Decision 2/frontend capability model).
  it("exposes the configured provider's voice catalog and controls via the capability endpoint", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-capability@example.com");
    const res = await request(app).get("/api/voice/capabilities").set("Cookie", auth.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.body.capability.provider).toBe("mock");
    expect(res.body.capability.outputFormat).toBe("mp3");
    expect(res.body.capability.voices.length).toBeGreaterThan(0);
    expect(res.body.capability.controls).toEqual([]);
  });

  // Task 14E, Section E/I: the mock catalog must be large enough (>=20)
  // and represent both genders to realistically exercise the UI locally,
  // with gender coming only from the fixtures themselves (never inferred).
  it("exposes a mock voice catalog of at least 20 voices with both female and male representation", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-catalog-size@example.com");
    const res = await request(app).get("/api/voice/capabilities").set("Cookie", auth.cookieHeader);
    expect(res.status).toBe(200);
    const voices = res.body.capability.voices as Array<{ voiceId: string; gender: string; previewAvailable: boolean }>;
    expect(voices.length).toBeGreaterThanOrEqual(20);
    expect(voices.some((v) => v.gender === "female")).toBe(true);
    expect(voices.some((v) => v.gender === "male")).toBe(true);
    // Every mock voice ships with a local preview fixture - no provider
    // credentials required to exercise preview in local development.
    expect(voices.every((v) => v.previewAvailable)).toBe(true);
  });

  // Task 14E, Section D/F: a free preview of a mock voice must stream
  // audio without creating any billing-pipeline artifact whatsoever.
  //
  // 14E.1 fix: this previously asserted db.creditLedgerEntries.length
  // === 0 outright, but grantCredits(workspaceId, 1000) above - needed
  // just to set up a funded workspace for this test - itself writes one
  // GRANT ledger entry as part of normal workspace initialization. That
  // pre-existing row has nothing to do with preview, so an absolute-zero
  // assertion was wrong, not a real finding. This now captures counts/
  // balance immediately BEFORE the preview call and asserts the AFTER
  // state is unchanged relative to that baseline - the actual product
  // invariant ("preview creates no new quote/job/AudioVersion/Artifact/
  // ledger mutation and does not change the balance"), rather than an
  // absolute count that depends on unrelated setup.
  it("streams a mock voice preview without creating any new GenerationQuote, GenerationJob, AudioVersion, Artifact, or ledger entry, and without changing the balance", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-preview@example.com");
    const workspaceId = workspaceIdFor("voice-preview@example.com");
    await grantCredits(workspaceId, 1000);

    const capRes = await request(app).get("/api/voice/capabilities").set("Cookie", auth.cookieHeader);
    const firstVoiceId = capRes.body.capability.voices[0].voiceId as string;

    // Baseline, captured immediately before the preview call - not an
    // assumed zero.
    const before = {
      quotes: db.generationQuotes.length,
      jobs: db.generationJobs.length,
      audioVersions: db.audioVersions.length,
      artifacts: db.artifacts.length,
      ledgerEntries: db.creditLedgerEntries.length,
      balance: await getBalance(workspaceId),
    };

    const res = await request(app)
      .get(`/api/voice/voices/${firstVoiceId}/preview`)
      .set("Cookie", auth.cookieHeader);

    expect(res.status).toBe(200);
    // Task 14E.4: the mock preview fixture is a short audible WAV tone
    // (never the silent fixture generate() uses) - see
    // mockTtsProvider.ts's AUDIBLE_PREVIEW_FIXTURE_BASE64 doc comment.
    expect(res.headers["content-type"]).toMatch(/audio\/wav/);
    expect(res.body.length).toBeGreaterThan(0);

    // Nothing in the billing/generation pipeline changed relative to
    // the baseline captured right before the preview request.
    expect(db.generationQuotes.length).toBe(before.quotes);
    expect(db.generationJobs.length).toBe(before.jobs);
    expect(db.audioVersions.length).toBe(before.audioVersions);
    expect(db.artifacts.length).toBe(before.artifacts);
    expect(db.creditLedgerEntries.length).toBe(before.ledgerEntries);
    const after = await getBalance(workspaceId);
    expect(after.availableCredits).toBe(before.balance.availableCredits);
    expect(after.reservedCredits).toBe(before.balance.reservedCredits);
  });

  // Task 14E, Section D: previewing an unknown/nonexistent voiceId is a
  // clean 404, never a fallback into paid generation.
  it("404s a voice preview for a voiceId the current provider does not recognize", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-preview-missing@example.com");
    const res = await request(app)
      .get("/api/voice/voices/not-a-real-voice/preview")
      .set("Cookie", auth.cookieHeader);
    expect(res.status).toBe(404);
    expect(db.generationJobs.length).toBe(0);
  });

  // Task 14E, Section D: preview requires authentication like every other
  // voice route - it must not be an unauthenticated open proxy.
  it("requires authentication to preview a voice", async () => {
    const app = createApp();
    const res = await request(app).get("/api/voice/voices/mock-female-01/preview");
    expect(res.status).toBe(401);
  });
});

describe("Generated audio download: HTTP Range / seeking support (Task 14G)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  function downloadUrl(courseId: string, lessonId: string, versionId: string): string {
    return `/api/courses/${courseId}/lessons/${lessonId}/audio/${versionId}/download`;
  }

  // A: plain GET, no Range header - the browser's very first request for
  // the <audio> element (before it ever tries to seek).
  it("A: a normal GET with no Range header returns the whole file as HTTP 200 with correct Content-Type/Content-Length", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-range-a@example.com");
    await grantCredits(workspaceIdFor("voice-range-a@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, versionId, size } = await seedDownloadableAudio(app, auth, courseId, "Range test narration, case A.", "range-a-1");

    const res = await request(app)
      .get(downloadUrl(courseId, lessonId, versionId))
      .set("Cookie", auth.cookieHeader)
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("audio/mpeg");
    // Task 14G: Accept-Ranges is now advertised even on a full (non-
    // Range) response, so the browser's native scrubber knows up front
    // that seeking is supported.
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-range"]).toBeUndefined();
    expect(res.headers["content-length"]).toBe(String(size));
    expect((res.body as Buffer).length).toBe(size);
  });

  // B: a closed, in-bounds Range - the core seeking case.
  it("B: Range: bytes=0-999 returns HTTP 206 with exactly the first 1,000 bytes", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-range-b@example.com");
    await grantCredits(workspaceIdFor("voice-range-b@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, versionId, size } = await seedDownloadableAudio(app, auth, courseId, "Range test narration, case B.", "range-b-1");
    const url = downloadUrl(courseId, lessonId, versionId);

    const full = await request(app).get(url).set("Cookie", auth.cookieHeader).buffer(true).parse(binaryParser);
    const res = await request(app)
      .get(url)
      .set("Cookie", auth.cookieHeader)
      .set("Range", "bytes=0-999")
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(206);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-range"]).toBe(`bytes 0-999/${size}`);
    expect(res.headers["content-length"]).toBe("1000");
    const body = res.body as Buffer;
    expect(body.length).toBe(1000);
    expect(body.equals((full.body as Buffer).subarray(0, 1000))).toBe(true);
  });

  // C: an open-ended Range ("from here to the end") - what a browser
  // sends when seeking to a point and playing forward indefinitely.
  it("C: Range: bytes=1000- (open-ended) returns HTTP 206 from byte 1,000 to the end", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-range-c@example.com");
    await grantCredits(workspaceIdFor("voice-range-c@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, versionId, size } = await seedDownloadableAudio(app, auth, courseId, "Range test narration, case C.", "range-c-1");
    const url = downloadUrl(courseId, lessonId, versionId);
    expect(size).toBeGreaterThan(1000);

    const full = await request(app).get(url).set("Cookie", auth.cookieHeader).buffer(true).parse(binaryParser);
    const res = await request(app)
      .get(url)
      .set("Cookie", auth.cookieHeader)
      .set("Range", "bytes=1000-")
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(206);
    expect(res.headers["content-range"]).toBe(`bytes 1000-${size - 1}/${size}`);
    expect(res.headers["content-length"]).toBe(String(size - 1000));
    const body = res.body as Buffer;
    expect(body.length).toBe(size - 1000);
    expect(body.equals((full.body as Buffer).subarray(1000))).toBe(true);
  });

  // D: a suffix Range ("the last N bytes") - less common from a browser
  // scrubber, but a standard, spec-defined Range form this endpoint
  // should still get right.
  it("D: Range: bytes=-1000 (suffix) returns HTTP 206 with exactly the final 1,000 bytes", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-range-d@example.com");
    await grantCredits(workspaceIdFor("voice-range-d@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, versionId, size } = await seedDownloadableAudio(app, auth, courseId, "Range test narration, case D.", "range-d-1");
    const url = downloadUrl(courseId, lessonId, versionId);
    expect(size).toBeGreaterThan(1000);

    const full = await request(app).get(url).set("Cookie", auth.cookieHeader).buffer(true).parse(binaryParser);
    const res = await request(app)
      .get(url)
      .set("Cookie", auth.cookieHeader)
      .set("Range", "bytes=-1000")
      .buffer(true)
      .parse(binaryParser);

    const expectedStart = size - 1000;
    expect(res.status).toBe(206);
    expect(res.headers["content-range"]).toBe(`bytes ${expectedStart}-${size - 1}/${size}`);
    expect(res.headers["content-length"]).toBe("1000");
    const body = res.body as Buffer;
    expect(body.length).toBe(1000);
    expect(body.equals((full.body as Buffer).subarray(expectedStart))).toBe(true);
  });

  // E: a well-formed Range whose start is past the end of the file - a
  // genuinely unsatisfiable request (e.g. a stale client-side duration
  // estimate), which must 416, never silently serve something wrong.
  it("E: an out-of-range Range (start >= size) returns HTTP 416 with Content-Range: bytes */<total>", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-range-e@example.com");
    await grantCredits(workspaceIdFor("voice-range-e@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, versionId, size } = await seedDownloadableAudio(app, auth, courseId, "Range test narration, case E.", "range-e-1");
    const url = downloadUrl(courseId, lessonId, versionId);

    const res = await request(app)
      .get(url)
      .set("Cookie", auth.cookieHeader)
      .set("Range", "bytes=999999999-")
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(416);
    expect(res.headers["content-range"]).toBe(`bytes */${size}`);
  });

  // F: malformed/unsupported Range values must never 4xx or 5xx - the
  // safe, spec-sanctioned behavior is to ignore them and serve the full
  // resource, exactly like no Range header at all.
  it("F: a malformed or unsupported Range header is safely ignored, serving the full file as HTTP 200", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-range-f@example.com");
    await grantCredits(workspaceIdFor("voice-range-f@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, versionId, size } = await seedDownloadableAudio(app, auth, courseId, "Range test narration, case F.", "range-f-1");
    const url = downloadUrl(courseId, lessonId, versionId);

    for (const malformed of ["bytes=abc-def", "bytes=", "bytes=-", "items=0-10", "bytes=500-100"]) {
      const res = await request(app)
        .get(url)
        .set("Cookie", auth.cookieHeader)
        .set("Range", malformed)
        .buffer(true)
        .parse(binaryParser);
      expect(res.status, `Range: ${malformed} should be ignored`).toBe(200);
      expect(res.headers["content-length"]).toBe(String(size));
      expect((res.body as Buffer).length).toBe(size);
    }
  });

  // G: ownership/authorization is checked BEFORE any Range logic runs -
  // a Range header must never let an intruder learn anything about audio
  // it doesn't own, nor bypass the existing 404.
  it("G: a Range request against another workspace's lesson audio still 404s, never reaching Range handling", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "voice-range-g-owner@example.com");
    await grantCredits(workspaceIdFor("voice-range-g-owner@example.com"), 1000);
    const courseId = await createCourse(app, ownerAuth);
    const { lessonId, versionId } = await seedDownloadableAudio(app, ownerAuth, courseId, "Range test narration, case G.", "range-g-1");

    const intruderAuth = await signInAsMock(app, "voice-range-g-intruder@example.com");
    const res = await request(app)
      .get(downloadUrl(courseId, lessonId, versionId))
      .set("Cookie", intruderAuth.cookieHeader)
      .set("Range", "bytes=0-10")
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(404);
  });

  // H: the pre-existing full-download behavior (Content-Disposition,
  // exact byte-for-byte content, and the "/current/download" convenience
  // route) must still work unchanged after adding Range support.
  it("H: full download (no Range) still returns the exact generated bytes with the correct Content-Disposition, on both the versioned and /current routes", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "voice-range-h@example.com");
    await grantCredits(workspaceIdFor("voice-range-h@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId, versionId, size } = await seedDownloadableAudio(app, auth, courseId, "Range test narration, case H.", "range-h-1");

    const versionedRes = await request(app)
      .get(downloadUrl(courseId, lessonId, versionId))
      .set("Cookie", auth.cookieHeader)
      .buffer(true)
      .parse(binaryParser);
    expect(versionedRes.status).toBe(200);
    expect(versionedRes.headers["content-disposition"]).toMatch(/attachment; filename=".*\.mp3"/);
    expect((versionedRes.body as Buffer).length).toBe(size);

    const currentRes = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/audio/current/download`)
      .set("Cookie", auth.cookieHeader)
      .buffer(true)
      .parse(binaryParser);
    expect(currentRes.status).toBe(200);
    expect(currentRes.headers["content-disposition"]).toMatch(/attachment; filename=".*\.mp3"/);
    expect((currentRes.body as Buffer)).toEqual(versionedRes.body as Buffer);

    // Also exercise /current/download WITH a Range header, to confirm
    // the fix applies to both download routes, not just the versioned one.
    const currentRanged = await request(app)
      .get(`/api/courses/${courseId}/lessons/${lessonId}/audio/current/download`)
      .set("Cookie", auth.cookieHeader)
      .set("Range", "bytes=0-99")
      .buffer(true)
      .parse(binaryParser);
    expect(currentRanged.status).toBe(206);
    expect(currentRanged.headers["content-range"]).toBe(`bytes 0-99/${size}`);
    expect((currentRanged.body as Buffer).length).toBe(100);
  });
});

describe("Narration normalization and chunking (unit-level)", () => {
  it("normalizeNarrationText derives plain narration text from a flat content string, excluding nothing speakable", () => {
    const fakeScriptVersion = {
      contentJson: { content: "Paragraph one.\n\nParagraph two.", sections: [], richText: null },
    } as never;
    expect(normalizeNarrationText(fakeScriptVersion)).toBe("Paragraph one.\n\nParagraph two.");
  });

  it("normalizeNarrationText excludes section headings from narration, same as the rest of the app's convention", () => {
    const fakeScriptVersion = {
      contentJson: {
        content: "",
        sections: [{ heading: "Intro", content: "Spoken body text." }],
        richText: null,
      },
    } as never;
    expect(normalizeNarrationText(fakeScriptVersion)).toBe("Spoken body text.");
    expect(normalizeNarrationText(fakeScriptVersion)).not.toMatch(/Intro/);
  });

  it("chunkNarrationText returns the whole text as one chunk when under the limit", () => {
    expect(chunkNarrationText("short text", 100)).toEqual(["short text"]);
  });

  // #24/#25: long-input fallback chunking splits on paragraph/sentence
  // boundaries, never mid-sentence, and never loses or duplicates characters.
  it("chunkNarrationText splits long text on paragraph boundaries without losing content", () => {
    const paragraphs = Array.from({ length: 10 }, (_, i) => `This is paragraph number ${i} with some filler words to pad it out.`);
    const text = paragraphs.join("\n\n");
    const chunks = chunkNarrationText(text, 150);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(150);
    // No chunk boundary should fall mid-sentence (every chunk ends at a
    // sentence terminator or is the final chunk).
    const rejoined = chunks.join(" ");
    for (const paragraph of paragraphs) {
      expect(rejoined.replace(/\s+/g, " ")).toContain(paragraph.replace(/\s+/g, " "));
    }
  });

  it("chunkNarrationText hard-cuts only a single sentence that alone exceeds the limit", () => {
    const longSentence = "word ".repeat(60).trim() + ".";
    const chunks = chunkNarrationText(longSentence, 50);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(longSentence);
  });
});

describe("measureMp3DurationSeconds (actual-bytes measurement, never a guess)", () => {
  it("returns null for bytes with no valid MPEG frame sync", () => {
    expect(measureMp3DurationSeconds(Buffer.from([0, 1, 2, 3, 4]))).toBeNull();
  });

  it("computes a positive duration for a well-formed constant-bitrate MP3 frame header", () => {
    // MPEG1 Layer III, 128kbps, 44100Hz frame header: 0xFF 0xFB 0x90 0x00
    const header = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
    const payload = Buffer.alloc(128000 / 8); // ~1 second of audio at 128kbps
    const buffer = Buffer.concat([header, payload]);
    const duration = measureMp3DurationSeconds(buffer);
    expect(duration).not.toBeNull();
    expect(duration as number).toBeGreaterThan(0);
  });
});

// Task 14F.1: deterministic helper for building narration of an EXACT
// character length, rather than hand-typing or `.repeat()`-approximating
// a long fixture (the limit tests below need the exact boundary, not
// "comfortably over/under it"). No whitespace at all, so
// normalizeNarrationText's trailing `.trim()` never changes the length.
function narrationOfExactLength(length: number): string {
  return "x".repeat(length);
}

function seedBareScriptVersion(id: string, content: string) {
  db.scriptVersions.push({
    id,
    lessonId: "lesson-14f1-unit",
    courseId: "course-14f1-unit",
    outlineVersionId: "ov-14f1-unit",
    generationJobId: null,
    version: 1,
    contentJson: { lessonTitle: "Unit Test Lesson", content, sections: [], richText: null },
    status: "DRAFT",
    createdAt: new Date(),
  } as never);
}

function fakeVoiceJob(overrides: {
  id: string;
  provider: string;
  model: string;
  scriptVersionId: string;
  voiceId?: string;
}) {
  return {
    id: overrides.id,
    provider: overrides.provider,
    model: overrides.model,
    inputSnapshot: {
      stageInput: {
        scriptVersionId: overrides.scriptVersionId,
        voiceId: overrides.voiceId ?? "mock-voice-alex",
        voiceSettings: null,
        instructions: null,
      },
    },
  } as never;
}

describe("Task 14F.1: TTS model capability lookup (providers/tts/capabilities.ts)", () => {
  it("returns the configured eleven_flash_v2_5 capability: provider max 40,000, application safe max 39,500", () => {
    const capability = getTtsModelCapability("elevenlabs", "eleven_flash_v2_5");
    expect(capability.providerMaxCharactersPerRequest).toBe(40000);
    expect(capability.safeMaxCharactersPerRequest).toBe(39500);
    expect(capability.provider).toBe("elevenlabs");
    expect(capability.modelId).toBe("eleven_flash_v2_5");
  });

  it("returns the mock provider's capability (no real request-size ceiling, but an explicit entry anyway)", () => {
    const capability = getTtsModelCapability("mock", "mock");
    expect(capability.providerMaxCharactersPerRequest).toBe(40000);
    expect(capability.safeMaxCharactersPerRequest).toBe(40000);
  });

  it("throws a explicit, named error for an unconfigured provider/model pair, never silently falling back to another model's limits", () => {
    expect(() => getTtsModelCapability("elevenlabs", "some-future-model-nobody-added-yet")).toThrow(
      UnknownTtsModelCapabilityError,
    );
    try {
      getTtsModelCapability("elevenlabs", "some-future-model-nobody-added-yet");
      throw new Error("expected getTtsModelCapability to throw");
    } catch (err) {
      expect((err as Error).message).toMatch(/some-future-model-nobody-added-yet/);
      expect((err as Error).message).toMatch(/TTS_MODEL_CAPABILITIES/);
    }
  });
});

describe("Task 14F.1: model-aware single-request limit, boundary tests (unit-level, mock provider)", () => {
  it("A: narration exactly at safeMaxCharactersPerRequest (40,000) is accepted as exactly one provider.generate() call", async () => {
    const generateSpy = vi.spyOn(mockTtsProvider, "generate");
    generateSpy.mockClear();
    const text = narrationOfExactLength(40000);
    seedBareScriptVersion("sv-14f1-boundary-a", text);
    const job = fakeVoiceJob({ id: "job-14f1-a", provider: "mock", model: "mock", scriptVersionId: "sv-14f1-boundary-a" });

    const { result } = await runVoiceGeneration(job);

    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(generateSpy.mock.calls[0][0].text.length).toBe(40000);
    expect(result.output.chunkCount).toBe(1);
    expect(result.usageMetadata.characterCount).toBe(40000);
    generateSpy.mockRestore();
  });

  it("B: narration one character over safeMaxCharactersPerRequest (40,001) is rejected BEFORE any provider call", async () => {
    const generateSpy = vi.spyOn(mockTtsProvider, "generate");
    generateSpy.mockClear();
    const text = narrationOfExactLength(40001);
    seedBareScriptVersion("sv-14f1-boundary-b", text);
    const job = fakeVoiceJob({ id: "job-14f1-b", provider: "mock", model: "mock", scriptVersionId: "sv-14f1-boundary-b" });

    await expect(runVoiceGeneration(job)).rejects.toThrow(/too long for a single text-to-speech request/i);
    expect(generateSpy).not.toHaveBeenCalled();
    generateSpy.mockRestore();
  });

  // Full end-to-end confirmation of B's worker-level consequences (FAILED_
  // VALIDATION, no AudioVersion, no Artifact, reservation fully released)
  // is already covered by this file's existing
  // "rejects narration that would require splitting..." test above, which
  // runs the real HTTP -> quote -> job -> worker pipeline end to end with
  // the same (now 40,000/40,000) mock:mock capability. This pair of A/B
  // tests adds the precise, exact-boundary coverage that test didn't
  // (it uses a comfortably-over-the-limit fixture, not length 40,000/
  // 40,001 exactly) - together they fully cover Task 14F.1 Section 5.

  it("C: an unconfigured provider/model capability fails deterministically before any provider call, never falling back to another model's limit", async () => {
    const generateSpy = vi.spyOn(mockTtsProvider, "generate");
    generateSpy.mockClear();
    const text = narrationOfExactLength(10);
    seedBareScriptVersion("sv-14f1-boundary-c", text);
    const job = fakeVoiceJob({
      id: "job-14f1-c",
      provider: "mock",
      model: "some-unconfigured-mock-variant",
      scriptVersionId: "sv-14f1-boundary-c",
    });

    await expect(runVoiceGeneration(job)).rejects.toThrow(UnknownTtsModelCapabilityError);
    expect(generateSpy).not.toHaveBeenCalled();
    generateSpy.mockRestore();
  });
});

// Task 14F.1, Section 4: the actual regression test for the real
// production bug this task fixes - provider=elevenlabs,
// model=eleven_flash_v2_5, normalized narration length=8,748 characters,
// which previously failed with FAILED_VALIDATION purely because of the
// old, incorrect, provider-wide hardcoded 4,500 limit.
//
// Windows fix (Task 14F.1 follow-up): the FIRST version of this test
// used `vi.resetModules()` + a fresh `await import("./helpers/fake-
// prisma")` to get a "configured" ElevenLabsTtsProvider (since env.ts
// parses process.env once per module instance). That fresh dynamic
// import of "./helpers/fake-prisma" is NOT itself mocked, so
// resetModules gave it a brand new, EMPTY `db` - a second, disconnected
// fake-Prisma identity from the one this file's single
// `vi.mock("../src/lib/prisma", ...)` factory actually delegates to
// (that factory is registered once, at this file's top, and its result
// is what every other test's `prisma`/`db` already is). The
// ScriptVersion got seeded into that throwaway second `db`; the real,
// mocked `prisma` that `runVoiceGeneration` actually calls still only
// knew about the original `db` - so `prisma.scriptVersion.findUnique`
// correctly found nothing. This was purely a test-fixture module-
// identity bug, not a production defect: the "voice job's source
// script version no longer exists" check in voice.service.ts is exactly
// the correct, intended behavior for a job whose ScriptVersion really
// doesn't exist in whichever DB it's actually querying.
//
// Fix: this test no longer touches resetModules or dynamic imports at
// all. `env` (config/env.ts) is a plain, un-frozen object - already
// imported once at this file's very top, and the SAME singleton
// elevenLabsProvider.ts's `getApiKey()` reads live on every call -
// so simply mutating `env.ELEVENLABS_API_KEY` in place is enough to
// make the real ElevenLabsTtsProvider "configured", with zero risk of
// creating a second module-instance graph. Fixture setup now reuses
// this file's own single, already-established `createApp`/
// `signInAsMock`/`createCourse`/`seedLessonWithApprovedScript`/`db` -
// the exact same helpers every other passing Voice generation test in
// this file already uses - so the ScriptVersion this test creates is
// guaranteed to live in the one real `db` `runVoiceGeneration` queries.
describe("Task 14F.1: real ElevenLabs model, the actual 8,748-character production regression", () => {
  const ORIGINAL_ELEVENLABS_API_KEY = env.ELEVENLABS_API_KEY;
  const originalFetch = global.fetch;

  afterEach(() => {
    env.ELEVENLABS_API_KEY = ORIGINAL_ELEVENLABS_API_KEY;
    global.fetch = originalFetch;
  });

  it("accepts the real observed 8,748-character eleven_flash_v2_5 narration as exactly ONE ElevenLabs request, with the full text sent unchunked", async () => {
    env.ELEVENLABS_API_KEY = "test-key-not-real";

    const app = createApp();
    const auth = await signInAsMock(app, "voice-14f1-regression@example.com");
    await grantCredits(workspaceIdFor("voice-14f1-regression@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const narration = narrationOfExactLength(8748);
    const { scriptVersionId } = await seedLessonWithApprovedScript(courseId, narration);

    const fakeAudio = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
    const fetchSpy = vi.fn(async (_url: unknown, _init?: { body?: string }) => ({
      ok: true,
      status: 200,
      headers: { get: (key: string) => (key === "xi-request-id" ? "req-8748-regression" : null) },
      arrayBuffer: async () => fakeAudio.buffer.slice(fakeAudio.byteOffset, fakeAudio.byteOffset + fakeAudio.byteLength),
    })) as unknown as typeof fetch;
    global.fetch = fetchSpy;

    const job = {
      id: "job-14f1-regression-8748",
      provider: "elevenlabs",
      model: "eleven_flash_v2_5",
      inputSnapshot: {
        stageInput: {
          scriptVersionId,
          voiceId: "elevenlabs-voice-xyz",
          voiceSettings: null,
          instructions: null,
        },
      },
    } as never;

    const { result } = await runVoiceGeneration(job);

    // The actual regression: exactly one ElevenLabs HTTP request, never
    // a FAILED_VALIDATION rejection, never a second/chunked request.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(sentBody.text.length).toBe(8748);
    expect(sentBody.text).toBe(narration);
    expect(sentBody.model_id).toBe("eleven_flash_v2_5");

    expect(result.output.chunkCount).toBe(1);
    expect(result.usageMetadata.characterCount).toBe(8748);
    expect(result.usageMetadata.provider).toBe("elevenlabs");
    expect(result.usageMetadata.model).toBe("eleven_flash_v2_5");

    // Billing: the pricing lookup for this exact (provider, model) still
    // resolves normally (unchanged by Task 14F.1 - it only touched the
    // request-SIZE limit, never pricing), proving billing behavior is
    // unaffected by this fix.
    expect(result.actualCreditsUsed).toBeGreaterThan(0);
  });
});
