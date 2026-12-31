import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";
import { fingerprintPlan, fingerprintScript, validateAssembledPlan } from "../src/lib/slides/slidePlanFacade";

/**
 * A4-R3-3. REAL-POSTGRES integration tests for job-bound Slide Plan v2 persistence: row-lock behavior, the
 * generationJobId unique backstop, transaction rollback of the version counter, script-approval races, and the
 * immutability of historical plans. OPT-IN, exactly like slidePlanPersistence.postgres.integration.test.ts: skipped
 * unless SLIDE_PLAN_DB_TEST_URL points at a DISPOSABLE database (name contains "test", "scratch" or "disposable") that
 * already had `prisma migrate deploy` applied. Append-only tables cannot be cleaned up by design: every run uses unique
 * ids and leaves its rows behind, so use a throwaway database.
 *
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://localhost/slideplan_test npx vitest run tests/slidePlanStageResultPersistence.postgres.integration.test.ts
 *
 * When the variable is unset the whole suite is reported as SKIPPED, which proves nothing about database behavior.
 */
const url = process.env.SLIDE_PLAN_DB_TEST_URL ?? "";
const safe = /^postgres(ql)?:\/\/.+\/[^/?]*(test|scratch|disposable)[^/?]*(\?.*)?$/i.test(url);
const enabled = url !== "" && safe;

(globalThis as { prisma?: unknown }).prisma = {}; // keeps lib/prisma's import inert; replaced in beforeAll
const svcP = import("../src/modules/lessonPlans/slidePlans.stageResult.service");
const writeP = import("../src/modules/lessonPlans/slidePlans.write.service");
const lockP = import("../src/modules/generation/slidePlanPublicationLock");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MOCK_SCRIPT_ID = mockApprovedScript().scriptVersionId;
const bind = (slides: unknown, id: string): unknown =>
  JSON.parse(JSON.stringify(slides).split(MOCK_SCRIPT_ID).join(id));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? "OTHER";
  }
  return null;
};

describe.skipIf(!enabled)("R3-3 job-bound slide plan persistence (real Postgres)", () => {
  let prisma: PrismaClient;
  const run = randomUUID().slice(0, 8);
  let seq = 0;
  let base: { userId: string; wsId: string; courseId: string; outlineId: string };

  async function lessonWithScript() {
    const n = ++seq;
    const mod = await prisma.module.create({
      data: { courseId: base.courseId, outlineVersionId: base.outlineId, order: n, title: `m${n}` },
    });
    const lesson = await prisma.lesson.create({
      data: { courseId: base.courseId, moduleId: mod.id, order: 1, title: `l${n}` },
    });
    const script = await newScript(lesson.id, 1);
    await prisma.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: script } });
    return { lessonId: lesson.id, scriptId: script };
  }
  async function newScript(lessonId: string, version: number) {
    const s = await prisma.scriptVersion.create({
      data: {
        lessonId,
        courseId: base.courseId,
        outlineVersionId: base.outlineId,
        version,
        status: "APPROVED",
        approvedAt: new Date(),
        contentJson: { sections: mockApprovedScript().sections },
      },
    });
    return s.id;
  }
  async function newJob(lessonId: string, over: Partial<Prisma.GenerationJobUncheckedCreateInput> = {}) {
    const quote = await prisma.generationQuote.create({
      data: {
        workspaceId: base.wsId,
        courseId: base.courseId,
        stage: "slide_plan",
        estimatedCredits: 1,
        costDriversJson: {},
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const job = await prisma.generationJob.create({
      data: {
        courseId: base.courseId,
        userId: base.userId,
        stage: "slide_plan",
        status: "RUNNING",
        inputSnapshot: { lessonId },
        quoteId: quote.id,
        idempotencyKey: `k-${run}-${++seq}`,
        ...over,
      },
    });
    return job.id;
  }
  async function stageResultFor(scriptId: string) {
    const { buildApprovedScriptInput } = await writeP;
    const contentJson = { sections: mockApprovedScript().sections };
    const scriptInput = buildApprovedScriptInput(scriptId, contentJson);
    const slides = bind(mockPlanCaseA(), scriptId) as unknown[];
    const validation = validateAssembledPlan(slides, scriptInput);
    const ids = validation.reviewItems.map((i) => i.id);
    return {
      fingerprint: fingerprintScript(scriptInput),
      planFingerprint: fingerprintPlan(slides),
      result: {
        kind: "success" as const,
        planStatus: "PLAN_READY" as const,
        lessonId: "",
        versions: { promptVersion: "test-prompt-v1", scriptVersionId: scriptId, scriptFingerprint: fingerprintScript(scriptInput) },
        plan: { slides },
        validationState: validation.state as "PASS" | "NEEDS_HUMAN_REVIEW",
        technicalRenderEligibility: { eligible: ids.length === 0, status: ids.length === 0 ? "ELIGIBLE_NO_OPEN_REVIEW_ITEMS" : "OPEN_REVIEW_ITEMS" },
        reviewItemCount: ids.length,
        reviewItemsRequireDecisions: ids.length > 0,
        openReviewItemIds: ids,
        humanDeckApprovalRequired: true as const,
        humanDeckApproved: false as const,
        autoApproved: false as const,
      },
    };
  }
  async function request(lessonId: string, scriptId: string, jobId: string) {
    const s = await stageResultFor(scriptId);
    return {
      s,
      input: {
        generationJobId: jobId,
        lessonId,
        expectedScriptVersionId: scriptId,
        expectedScriptFingerprint: s.fingerprint,
        stageResult: { ...s.result, lessonId },
      },
    };
  }
  const ctx = () => ({ workspaceId: base.wsId, courseId: base.courseId });
  /** F70 / D57 caller-lock contract (R3-Fix4 / F95): persistSlidePlanStageResultIn refuses to run unless the PRODUCTION helper recorded Course FOR KEY SHARE for this exact transaction, course and
   *  workspace. The REAL helper is called on the same transaction client as the very first statement group, i.e. before any job-row write or Script / Lesson lock (Course -> job -> Script -> Lesson). */
  const holdCourse = async (tx: Prisma.TransactionClient) => {
    const { acquirePublicationCourseLock } = await lockP;
    await acquirePublicationCourseLock(tx, { ...ctx(), lockTimeoutMs: 1_000 });
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    (globalThis as { prisma?: unknown }).prisma = prisma;
    const user = await prisma.user.create({ data: { email: `r33-${run}@example.test` } });
    const ws = await prisma.workspace.create({ data: { ownerId: user.id, name: "r33" } });
    const course = await prisma.course.create({ data: { workspaceId: ws.id, title: "r33" } });
    const brief = await prisma.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await prisma.canonicalBriefVersion.create({
      data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} },
    });
    const outline = await prisma.outlineVersion.create({
      data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "r33" },
    });
    base = { userId: user.id, wsId: ws.id, courseId: course.id, outlineId: outline.id };
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("persists a job-bound plan, born PENDING_REVIEW, and leaves approval state and v1 untouched", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const jobId = await newJob(lessonId);
    const { input } = await request(lessonId, scriptId, jobId);
    const out = await persistSlidePlanStageResult(prisma, ctx(), input);
    expect(out).toMatchObject({ version: 1, approvalStatus: "PENDING_REVIEW", replayed: false, generationJobId: jobId });
    const row = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: out.slidePlanVersionId } });
    expect(row).toMatchObject({
      lessonId,
      scriptVersionId: scriptId,
      sourceType: "AI_GENERATED",
      approvalStatus: "PENDING_REVIEW",
      approvedAt: null,
      isStale: false,
      generationJobId: jobId,
    });
    const lesson = await prisma.lesson.findUniqueOrThrow({ where: { id: lessonId } });
    expect(lesson.approvedSlidePlanVersionId).toBeNull();
    expect(lesson.lastSlidePlanVersionNumber).toBe(1);
    expect(await prisma.slideDeckVersion.count({ where: { lessonId } })).toBe(0);
    expect(JSON.stringify(row)).not.toContain("rawText");
  });

  it("replays an identical delivery and rejects a conflicting one, without advancing the counter", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const jobId = await newJob(lessonId);
    const { input } = await request(lessonId, scriptId, jobId);
    const first = await persistSlidePlanStageResult(prisma, ctx(), input);
    const again = await persistSlidePlanStageResult(prisma, ctx(), input);
    expect(again).toEqual({ ...first, replayed: true });
    const other = { ...input, stageResult: { ...input.stageResult, versions: { ...input.stageResult.versions, promptVersion: "another" } } };
    expect(await code(persistSlidePlanStageResult(prisma, ctx(), other))).toBe("CONFLICT");
    expect((await prisma.lesson.findUniqueOrThrow({ where: { id: lessonId } })).lastSlidePlanVersionNumber).toBe(1);
    expect(await prisma.slidePlanVersion.count({ where: { lessonId } })).toBe(1);
  });

  it("concurrent writes for ONE job produce exactly one row; every caller gets that record", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const jobId = await newJob(lessonId);
    const { input } = await request(lessonId, scriptId, jobId);
    const results = await Promise.all(Array.from({ length: 6 }, () => persistSlidePlanStageResult(prisma, ctx(), input)));
    expect(new Set(results.map((r) => r.slidePlanVersionId)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await prisma.slidePlanVersion.count({ where: { lessonId } })).toBe(1);
    expect((await prisma.lesson.findUniqueOrThrow({ where: { id: lessonId } })).lastSlidePlanVersionNumber).toBe(1);
  });

  it("distinct jobs for one lesson, written concurrently, get distinct gap-free versions and keep their history", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const jobs = await Promise.all([newJob(lessonId), newJob(lessonId), newJob(lessonId)]);
    const results = await Promise.all(
      jobs.map(async (j) => persistSlidePlanStageResult(prisma, ctx(), (await request(lessonId, scriptId, j)).input)),
    );
    expect(results.map((r) => r.version).sort()).toEqual([1, 2, 3]);
    expect(new Set(results.map((r) => r.slidePlanVersionId)).size).toBe(3);
    expect(await prisma.slidePlanVersion.count({ where: { lessonId } })).toBe(3);
  });

  it("the generationJobId unique index is the database backstop", async () => {
    const { lessonId, scriptId } = await lessonWithScript();
    const jobId = await newJob(lessonId);
    const raw = (version: number) => ({
      lessonId,
      courseId: base.courseId,
      scriptVersionId: scriptId,
      version,
      generationJobId: jobId,
      sourceType: "AI_GENERATED" as const,
      planJson: [],
      planFingerprint: "1".repeat(64),
      scriptFingerprint: "2".repeat(64),
      planSchemaVersion: "2.0",
      validationState: "NEEDS_HUMAN_REVIEW" as const,
      validationDiagnosticsJson: {},
      reviewItemsJson: [],
      approvalStatus: "PENDING_REVIEW" as const,
    });
    await prisma.lesson.update({ where: { id: lessonId }, data: { lastSlidePlanVersionNumber: 2 } });
    await prisma.slidePlanVersion.create({ data: raw(1) });
    await expect(prisma.slidePlanVersion.create({ data: raw(2) })).rejects.toMatchObject({ code: "P2002" });
  });

  it("a script approval racing the write: the writer waits on the lesson lock, then rejects with SNAPSHOT_CHANGED", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const script2 = await newScript(lessonId, 2);
    const jobId = await newJob(lessonId);
    const { input } = await request(lessonId, scriptId, jobId);
    let settled = false;
    let pending: Promise<string | null> = Promise.resolve(null);
    await prisma.$transaction(async (tx) => {
      // the "approval": moves the pointer and holds the lesson row lock until this transaction commits
      await tx.lesson.update({ where: { id: lessonId }, data: { approvedScriptVersionId: script2 } });
      pending = code(persistSlidePlanStageResult(prisma, ctx(), input)).then((c) => {
        settled = true;
        return c;
      });
      await sleep(600);
      expect(settled).toBe(false); // blocked on Lesson FOR UPDATE: the row lock really serialises them
    });
    expect(await pending).toBe("SNAPSHOT_CHANGED"); // the waiting writer, once released, sees the moved pointer
    expect(await code(persistSlidePlanStageResult(prisma, ctx(), input))).toBe("SNAPSHOT_CHANGED");
    expect(await prisma.slidePlanVersion.count({ where: { lessonId } })).toBe(0);
    expect((await prisma.lesson.findUniqueOrThrow({ where: { id: lessonId } })).lastSlidePlanVersionNumber).toBe(0);
  });

  it("a script already switched before persistence is rejected; nothing is inserted and the counter is untouched", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const script2 = await newScript(lessonId, 2);
    await prisma.lesson.update({ where: { id: lessonId }, data: { approvedScriptVersionId: script2 } });
    const jobId = await newJob(lessonId);
    const { input } = await request(lessonId, scriptId, jobId);
    expect(await code(persistSlidePlanStageResult(prisma, ctx(), input))).toBe("SNAPSHOT_CHANGED");
    expect(await prisma.slidePlanVersion.count({ where: { lessonId } })).toBe(0);
    expect((await prisma.lesson.findUniqueOrThrow({ where: { id: lessonId } })).lastSlidePlanVersionNumber).toBe(0);
  });

  it("a caller-owned transaction that rolls back after a successful persist leaves no row and no counter advance", async () => {
    const { persistSlidePlanStageResultIn } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const jobId = await newJob(lessonId);
    const { input } = await request(lessonId, scriptId, jobId);
    await expect(
      prisma.$transaction(async (tx) => {
        await holdCourse(tx);
        const out = await persistSlidePlanStageResultIn(tx, ctx(), input);
        expect(out.version).toBe(1);
        throw new Error("simulated later failure in the worker's success transaction");
      }),
    ).rejects.toThrow("simulated");
    expect(await prisma.slidePlanVersion.count({ where: { lessonId } })).toBe(0);
    expect((await prisma.lesson.findUniqueOrThrow({ where: { id: lessonId } })).lastSlidePlanVersionNumber).toBe(0);
    // and the job can still persist afterwards
    const { persistSlidePlanStageResult } = await svcP;
    expect((await persistSlidePlanStageResult(prisma, ctx(), input)).version).toBe(1);
  });

  it("works inside the worker's success transaction (job already SUCCEEDED, completedAt still null); a finished job cannot create", async () => {
    const { persistSlidePlanStageResultIn, persistSlidePlanStageResult } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const jobId = await newJob(lessonId);
    const { input } = await request(lessonId, scriptId, jobId);
    const out = await prisma.$transaction(async (tx) => {
      await holdCourse(tx);
      await tx.generationJob.updateMany({ where: { id: jobId, status: "RUNNING" }, data: { status: "SUCCEEDED" } });
      return persistSlidePlanStageResultIn(tx, ctx(), input);
    });
    expect(out.replayed).toBe(false);
    const finished = await newJob(lessonId, { status: "SUCCEEDED", completedAt: new Date() });
    const second = await request(lessonId, scriptId, finished);
    expect(await code(persistSlidePlanStageResult(prisma, ctx(), second.input))).toBe("JOB_STATE");
    expect(await prisma.slidePlanVersion.count({ where: { lessonId } })).toBe(1);
  });

  it("a COMMITTED SUCCEEDED job with a null completedAt is refused: only the transaction that wrote the job row may persist", async () => {
    const { persistSlidePlanStageResult, persistSlidePlanStageResultIn } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const seeded = await newJob(lessonId, { status: "SUCCEEDED" }); // completedAt stays null, committed by another transaction
    const { input } = await request(lessonId, scriptId, seeded);
    expect(await code(persistSlidePlanStageResult(prisma, ctx(), input))).toBe("JOB_STATE");
    // even inside a transaction that merely locks (but does not write) the job row
    expect(
      await code(
        prisma.$transaction(async (tx) => {
          await holdCourse(tx);
          await tx.$queryRaw`SELECT "id" FROM "GenerationJob" WHERE "id" = ${seeded} FOR UPDATE`;
          return persistSlidePlanStageResultIn(tx, ctx(), input);
        }),
      ),
    ).toBe("JOB_STATE");
    expect(await prisma.slidePlanVersion.count({ where: { lessonId } })).toBe(0);
    // while a transaction that WRITES the row (the worker's claim) is accepted
    const running = await newJob(lessonId);
    const second = await request(lessonId, scriptId, running);
    const out = await prisma.$transaction(async (tx) => {
      await holdCourse(tx);
      await tx.generationJob.updateMany({ where: { id: running, status: "RUNNING" }, data: { status: "SUCCEEDED" } });
      return persistSlidePlanStageResultIn(tx, ctx(), second.input);
    });
    expect(out.replayed).toBe(false);
  });

  it("historical plans keep their script binding after a new script is approved, are immutable, and stay undeletable", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { lessonId, scriptId } = await lessonWithScript();
    const jobId = await newJob(lessonId);
    const { input } = await request(lessonId, scriptId, jobId);
    const out = await persistSlidePlanStageResult(prisma, ctx(), input);
    const before = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: out.slidePlanVersionId } });
    const script2 = await newScript(lessonId, 2);
    await prisma.lesson.update({ where: { id: lessonId }, data: { approvedScriptVersionId: script2 } });
    const after = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: out.slidePlanVersionId } });
    expect(after.scriptVersionId).toBe(scriptId);
    expect(after.scriptFingerprint).toBe(before.scriptFingerprint);
    expect(after.planJson).toEqual(before.planJson);
    await expect(
      prisma.slidePlanVersion.update({ where: { id: out.slidePlanVersionId }, data: { planFingerprint: "3".repeat(64) } }),
    ).rejects.toThrow();
    await expect(prisma.slidePlanVersion.delete({ where: { id: out.slidePlanVersionId } })).rejects.toThrow();
    // replay still returns the historical record although the script has moved on
    expect((await persistSlidePlanStageResult(prisma, ctx(), input)).replayed).toBe(true);
  });

  it("an existing approved-plan pointer and other lessons' plans are never touched", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const a = await lessonWithScript();
    const b = await lessonWithScript();
    const jobA = await newJob(a.lessonId);
    const outA = await persistSlidePlanStageResult(prisma, ctx(), (await request(a.lessonId, a.scriptId, jobA)).input);
    const snapshotA = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: outA.slidePlanVersionId } });
    const jobB = await newJob(b.lessonId);
    await persistSlidePlanStageResult(prisma, ctx(), (await request(b.lessonId, b.scriptId, jobB)).input);
    expect(await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: outA.slidePlanVersionId } })).toEqual(snapshotA);
    expect((await prisma.lesson.findUniqueOrThrow({ where: { id: a.lessonId } })).approvedSlidePlanVersionId).toBeNull();
    expect((await prisma.lesson.findUniqueOrThrow({ where: { id: b.lessonId } })).approvedSlidePlanVersionId).toBeNull();
  });
});
