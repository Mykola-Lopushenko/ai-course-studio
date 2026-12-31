import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import { buildPersistedIntakeDraft, completedIntakeRequestSchema, createCourseQuickSchema, serializeCompletedIntakeSnapshot, updateCourseIntakeSchema } from "@ai-course-builder/shared";
import type { CompletedIntakeState } from "@ai-course-builder/shared";
import { clearSlidePlanAvailabilityForTests, installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { assertConnectedToExpectedDb, failVisiblyIfRejected, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { mockApprovedScript } from "../src/lib/slides/mockSlidePlanner";

/**
 * UX-3C.5CD.R5.FIX4. REAL-POSTGRES integration tests for the English-only decision. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * Covers, against real transactions: new courses default to "en"; unsupported languages are refused by the request schemas without touching a row; a completed Setup cannot change the
 * persisted language (400 COURSE_LANGUAGE_IMMUTABLE, nothing written); a historical non-English course stays readable and byte-for-byte unchanged; new generic AND slide_plan quotes and job
 * acceptances for a non-English course are refused (409 COURSE_LANGUAGE_UNSUPPORTED) with NO new quote, job, reservation, ledger row, provider attempt or balance change; an already accepted
 * job still replays and never reserves twice; a language change that commits while a request waits for the Course lock is still refused by the authoritative check under the lock (the earlier pre-lock read is a courtesy and is not asserted to be lock-free).
 *
 * Historical non-English rows are created DIRECTLY in the database as synthetic fixtures (prisma.course.create/update on the dedicated test database); no production API can produce them.
 *
 * OPT-IN and DEDICATED (slide-plan dedicated policy): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching slideplan_r<N>_c<M>_test[_suffix] with all migrations
 * applied. Fixtures are committed and left behind on purpose (fresh disposable database per run); nothing is deleted or repaired. Every fixture uses fresh ids, so the suite does not need
 * an empty database and can share one with the other slide-plan suites. No provider is configured and no network request is made.
 *
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://postgres:<pw>@[::1]:5432/slideplan_r5_c1_test npx vitest run tests/courseLanguage.englishOnly.postgres.integration.test.ts
 *
 * ROUTING: this file has NO static path to src/lib/prisma. beforeAll validates the database identity, registers the dedicated client as the production singleton BEFORE the first evaluation
 * of src/lib/prisma, asserts singleton and database identity, and only then imports the production services.
 */
const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("R5.FIX4", setup);

const STAGE = "generic_infra_test_stage";
const UNSUPPORTED = { status: 409, errorCode: "COURSE_LANGUAGE_UNSUPPORTED" };
const CREDITS = 10_000;

type GenerationService = typeof import("../src/modules/generation/generation.service");
type CoursesService = typeof import("../src/modules/courses/courses.service");
type CompletedIntakeService = typeof import("../src/modules/courses/courses.completedIntake.service");

describe.skipIf(!setup.enabled)("R5.FIX4 English-only decision (real Postgres)", () => {
  let prisma: PrismaClient;
  let gen!: GenerationService;
  let courses!: CoursesService;
  let intake!: CompletedIntakeService;
  let initialized = false;
  const run = randomUUID().slice(0, 8);

  interface Fx {
    userId: string;
    wsId: string;
    courseId: string;
    outlineId: string;
  }

  /** A workspace with credits, and a course created DIRECTLY in the database (a synthetic fixture, in any stored language). */
  async function fixture(language: string, o: { completed?: boolean } = {}): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await prisma.user.create({ data: { email: `r5f4-${run}-${n}@example.test` } });
    const ws = await prisma.workspace.create({ data: { ownerId: user.id, name: `r5f4-${n}` } });
    await prisma.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: CREDITS, reservedCredits: 0 } });
    const state = intakeState(language);
    const course = await prisma.course.create({
      data: {
        workspaceId: ws.id,
        title: state.basics.title,
        language,
        description: state.basics.description,
        targetAudience: state.audienceAndGoals.targetAudience,
        estimatedLengthHours: state.basics.estimatedLengthHours,
        destinationPlatform: state.basics.destinationPlatform,
        intakeDraft: buildPersistedIntakeDraft(null, state) as Prisma.InputJsonValue,
        intakeCompletedAt: o.completed === false ? null : new Date(),
        status: "IN_PROGRESS",
      },
    });
    const brief = await prisma.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: serializeCompletedIntakeSnapshot(state) as Prisma.InputJsonValue } });
    const canon = await prisma.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} } });
    const outline = await prisma.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "r5f4" } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, outlineId: outline.id };
  }

  let moduleOrder = 0;
  /** A lesson with an approved script, so a slide_plan quote can be built for it. */
  async function lesson(fx: Fx): Promise<string> {
    const order = ++moduleOrder;
    const mod = await prisma.module.create({ data: { courseId: fx.courseId, outlineVersionId: fx.outlineId, order, title: `m${order}` } });
    const l = await prisma.lesson.create({ data: { courseId: fx.courseId, moduleId: mod.id, order: 1, title: `l${order}` } });
    const s = await prisma.scriptVersion.create({
      data: { lessonId: l.id, courseId: fx.courseId, outlineVersionId: fx.outlineId, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: mockApprovedScript().sections } },
    });
    await prisma.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: s.id } });
    return l.id;
  }

  /** Everything a refused request must leave exactly as it was: jobs, quotes, ledger rows (ids), provider attempts, and the balance row. */
  async function money(fx: Fx) {
    const balance = await prisma.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } });
    return {
      jobs: (await prisma.generationJob.findMany({ where: { courseId: fx.courseId }, select: { id: true }, orderBy: { id: "asc" } })).map((j) => j.id),
      quotes: (await prisma.generationQuote.findMany({ where: { courseId: fx.courseId }, select: { id: true }, orderBy: { id: "asc" } })).map((q) => q.id),
      ledger: (await prisma.creditLedgerEntry.findMany({ where: { workspaceId: fx.wsId }, select: { id: true }, orderBy: { id: "asc" } })).map((e) => e.id),
      attempts: await prisma.providerExecutionAttempt.count({ where: { workspaceId: fx.wsId } }),
      available: balance.availableCredits,
      reserved: balance.reservedCredits,
    };
  }
  const courseRow = (fx: Fx) => prisma.course.findUniqueOrThrow({ where: { id: fx.courseId } });
  const setLanguage = (fx: Fx, language: string) => prisma.course.update({ where: { id: fx.courseId }, data: { language } });
  const genericQuote = (fx: Fx) =>
    prisma.generationQuote.create({
      data: { workspaceId: fx.wsId, courseId: fx.courseId, stage: STAGE, estimatedCredits: 100, costDriversJson: { model: "flat-rate-v0", baseCredits: 100 }, expiresAt: new Date(Date.now() + 3_600_000) },
    });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: setup.url } } }); // explicit validated URL; never DATABASE_URL
    await assertConnectedToExpectedDb(prisma, setup.dbName);
    registerProductionPrismaClient(globalThis as { prisma?: unknown }, prisma);
    const prismaModule = await import("../src/lib/prisma");
    assertProductionSingletonIsDedicated(prismaModule.prisma, prisma);
    await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName);
    gen = await import("../src/modules/generation/generation.service");
    courses = await import("../src/modules/courses/courses.service");
    intake = await import("../src/modules/courses/courses.completedIntake.service");
    await installAvailableSlidePlanForTests(); // controlled trusted availability input (no database access)
    initialized = true;
  }, 60_000);
  afterAll(async () => {
    try {
      if (initialized) await clearSlidePlanAvailabilityForTests();
    } finally {
      await prisma?.$disconnect();
    }
  });

  describe("new courses and unsupported languages on write", () => {
    it("a new course is created in English (column default and explicit), and the persisted row says so", async () => {
      const user = await prisma.user.create({ data: { email: `r5f4-new-${run}@example.test` } });
      const ws = await prisma.workspace.create({ data: { ownerId: user.id, name: "r5f4-new" } });
      const created = await courses.createQuickCourse(ws.id, "Brand new course");
      expect(created.language).toBe("en");
      expect((await prisma.course.findUniqueOrThrow({ where: { id: created.id } })).language).toBe("en");
      // A row inserted with NO language at all takes the database default, which is also English.
      const bare = await prisma.course.create({ data: { workspaceId: ws.id, title: "No language given" } });
      expect(bare.language).toBe("en");
    });

    it("the request schemas refuse an unsupported language on creation and on intake writes, so no row is written or changed", async () => {
      const fx = await fixture("en", { completed: false });
      const before = await courseRow(fx);
      expect(createCourseQuickSchema.safeParse({ title: "x", language: "es" }).success).toBe(false);
      expect(createCourseQuickSchema.safeParse({ title: "x", language: "en" }).success).toBe(true);
      expect(updateCourseIntakeSchema.safeParse({ language: "Spanish" }).success).toBe(false);
      expect(updateCourseIntakeSchema.safeParse({ language: "en" }).success).toBe(true);
      expect(await courseRow(fx)).toEqual(before);
    });
  });

  describe("completed Setup and historical data", () => {
    const requestFor = async (fx: Fx, language: string, title = "API Basics") => {
      const detail = await intake.getCourseDetailWithIntake(fx.wsId, fx.courseId);
      if (!detail.intake || detail.intake.revision === null) throw new Error("fixture has no revision");
      return completedIntakeRequestSchema.parse({ baseRevision: detail.intake.revision, mode: "save", state: { ...intakeState(language, title) } });
    };
    const snapshots = (fx: Fx) => prisma.courseBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } });

    it("a completed Setup cannot change the persisted language: 400 COURSE_LANGUAGE_IMMUTABLE, no snapshot, no course change (English to Spanish)", async () => {
      const fx = await fixture("en");
      const request = await requestFor(fx, "es", "Changed title");
      const before = { course: await courseRow(fx), snaps: await snapshots(fx) };
      await expect(intake.saveCompletedIntake({ workspaceId: fx.wsId, courseId: fx.courseId, request })).rejects.toMatchObject({ status: 400, errorCode: "COURSE_LANGUAGE_IMMUTABLE" });
      expect({ course: await courseRow(fx), snaps: await snapshots(fx) }).toEqual(before);
    });

    it("a historical non-English course stays readable and unchanged; moving it to English is refused the same way, and nothing is rewritten", async () => {
      const fx = await fixture("es"); // synthetic historical record, inserted directly
      const before = { course: await courseRow(fx), snaps: await snapshots(fx) };
      const detail = await intake.getCourseDetailWithIntake(fx.wsId, fx.courseId);
      expect(detail.language).toBe("es"); // shown truthfully
      expect(await courses.getOwnedCourse(fx.wsId, fx.courseId)).toMatchObject({ id: fx.courseId, language: "es" });
      const request = await requestFor(fx, "en");
      await expect(intake.saveCompletedIntake({ workspaceId: fx.wsId, courseId: fx.courseId, request })).rejects.toMatchObject({ status: 400, errorCode: "COURSE_LANGUAGE_IMMUTABLE" });
      expect({ course: await courseRow(fx), snaps: await snapshots(fx) }).toEqual(before);
    });
  });

  describe("generic generation entry points", () => {
    it("an English course still works: one job, exactly one RESERVE ledger row, the quoted amount moved from available to reserved", async () => {
      const fx = await fixture("en");
      const q = await genericQuote(fx);
      const before = await money(fx);
      const job = await gen.createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q.id, idempotencyKey: `en-${run}` });
      const after = await money(fx);
      expect(job.courseId).toBe(fx.courseId);
      expect(after.jobs).toHaveLength(before.jobs.length + 1);
      expect(before.available - after.available).toBe(100);
      expect(after.reserved - before.reserved).toBe(100);
      expect(await prisma.creditLedgerEntry.count({ where: { quoteId: q.id, type: "RESERVE" } })).toBe(1);
    });

    it.each(["es", "Spanish", "fr"])("a %s course: job acceptance is refused with 409 and NOTHING changes (no job, quote, reservation, ledger row, attempt or balance)", async (language) => {
      const fx = await fixture(language);
      const q = await genericQuote(fx); // quote rows are inserted directly: the refusal must hold even with a valid, unexpired quote in hand
      const before = await money(fx);
      await expect(gen.createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q.id, idempotencyKey: `x-${run}` })).rejects.toMatchObject(UNSUPPORTED);
      expect(await money(fx)).toEqual(before);
      expect(await prisma.creditLedgerEntry.count({ where: { quoteId: q.id } })).toBe(0);
    });

    it("quote creation for a non-English course is refused with 409 and no quote row is written", async () => {
      const fx = await fixture("es");
      const before = await money(fx);
      await expect(gen.createGenerationQuote(fx.wsId, fx.courseId, STAGE)).rejects.toMatchObject(UNSUPPORTED);
      expect(await money(fx)).toEqual(before);
    });

    it("an accepted job still replays after the stored language became non-English: same job, no second reservation, balance and ledger untouched", async () => {
      const fx = await fixture("en");
      const q = await genericQuote(fx);
      const first = await gen.createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q.id, idempotencyKey: `replay-${run}` });
      await setLanguage(fx, "es"); // historical value appearing after acceptance (synthetic)
      const before = await money(fx);
      const again = await gen.createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q.id, idempotencyKey: `replay-${run}` });
      expect(again.id).toBe(first.id);
      expect(await money(fx)).toEqual(before);
      expect(await prisma.creditLedgerEntry.count({ where: { quoteId: q.id, type: "RESERVE" } })).toBe(1);
      // The accepted job itself is not modified.
      expect(await prisma.generationJob.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ status: "QUEUED", courseId: fx.courseId });
    });
  });

  describe("dedicated Slide Plan entry points", () => {
    it("the slide_plan QUOTE for a non-English course is refused with 409 and writes nothing", async () => {
      const fx = await fixture("es");
      const lessonId = await lesson(fx);
      const before = await money(fx);
      await expect(gen.createGenerationQuote(fx.wsId, fx.courseId, "slide_plan", { lessonId })).rejects.toMatchObject(UNSUPPORTED);
      expect(await money(fx)).toEqual(before);
    });

    it("a quote made while the course was English cannot start a NEW job once it is non-English: 409, no job, no reservation, no ledger row, balance unchanged", async () => {
      const fx = await fixture("en");
      const lessonId = await lesson(fx);
      const quote = await gen.createGenerationQuote(fx.wsId, fx.courseId, "slide_plan", { lessonId });
      await setLanguage(fx, "es");
      const before = await money(fx);
      await expect(gen.createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `sp-new-${run}` })).rejects.toMatchObject(UNSUPPORTED);
      expect(await money(fx)).toEqual(before);
      expect(await prisma.creditLedgerEntry.count({ where: { quoteId: quote.id } })).toBe(0);
    });

    it("an accepted slide_plan job replays after the language changed: the same job is returned and the reservation is made once only", async () => {
      const fx = await fixture("en");
      const lessonId = await lesson(fx);
      const quote = await gen.createGenerationQuote(fx.wsId, fx.courseId, "slide_plan", { lessonId });
      const start = await money(fx);
      const first = await gen.createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `sp-replay-${run}` });
      const accepted = await money(fx);
      expect(start.available - accepted.available).toBe(quote.estimatedCredits); // exact reservation of the quoted ceiling
      expect(accepted.reserved - start.reserved).toBe(quote.estimatedCredits);
      await setLanguage(fx, "es");
      const again = await gen.createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `sp-replay-${run}` });
      expect(again.id).toBe(first.id);
      expect(await money(fx)).toEqual(accepted); // no second reservation, no new ledger row, no new job
      expect(await prisma.creditLedgerEntry.count({ where: { quoteId: quote.id, type: "RESERVE" } })).toBe(1);
    });

    it("a language change committed while a request WAITS for the Course lock is caught by the authoritative check under the lock: 409, nothing reserved, nothing written", async () => {
      // The early (pre-lock) check is a courtesy read and can be stale. This proves the decision that counts is made again under the lock: the request passes the early check while the
      // course is still English, blocks on the Course lock held by another session, that session changes the language and commits, and the request is then refused UNDER the lock.
      const fx = await fixture("en");
      const lessonId = await lesson(fx);
      const quote = await gen.createGenerationQuote(fx.wsId, fx.courseId, "slide_plan", { lessonId });
      const before = await money(fx);
      const holder = new PrismaClient({ datasources: { db: { url: setup.url } } });
      let proceed!: () => void;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      let locked!: () => void;
      const lockHeld = new Promise<void>((resolve) => (locked = resolve));
      const holding = holder.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "Course" WHERE "id" = ${fx.courseId} FOR UPDATE`;
          locked();
          await gate; // released only after the request has been OBSERVED waiting on the lock
          await tx.course.update({ where: { id: fx.courseId }, data: { language: "es" } }); // committed when this callback returns
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
      let request: Promise<unknown> | undefined;
      try {
        await lockHeld;
        request = gen.createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `sp-race-${run}` }).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        // Observe (never infer from time) that the request is blocked waiting for a lock, i.e. it already passed every pre-lock check while the course was English.
        const started = Date.now();
        for (;;) {
          const waiting = await prisma.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query ILIKE '%FOR NO KEY UPDATE%'`;
          if (waiting[0]!.n >= 1) break;
          if (Date.now() - started > 2_000) throw new Error("the request was never observed waiting for the Course lock (it must be queued behind the lock holder within the 3 s lock timeout)");
          await new Promise((r) => setTimeout(r, 20));
        }
      } finally {
        proceed();
        await holding;
        await holder.$disconnect();
      }
      const outcome = (await request) as { ok: boolean; error?: unknown };
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toMatchObject(UNSUPPORTED);
      expect((await courseRow(fx)).language).toBe("es"); // the concurrent change itself is the only write
      expect(await money(fx)).toEqual(before);
      expect(await prisma.creditLedgerEntry.count({ where: { quoteId: quote.id } })).toBe(0);
    }, 60_000);
  });
});

function intakeState(language: string, title = "API Basics"): CompletedIntakeState {
  return completedIntakeRequestSchema.parse({
    baseRevision: `v1.-.${"a".repeat(64)}`,
    mode: "save",
    state: {
      basics: { title, language, estimatedLengthHours: 4, destinationPlatform: "udemy", destinationPlatformOther: null, format: null, description: "Intro to APIs" },
      audienceAndGoals: { targetAudience: "Junior developers", audienceExpertiseLevel: "beginner", learningOutcomes: ["Build a REST API", "Test it", "Deploy it"], commercialGoal: null },
      styleAndConstraints: { teachingStyle: "Hands-on", constraints: null, prohibitedContent: null, knownCompetitors: [], userInstructions: null },
      researchAndSources: { includeMarketResearch: false, sourceLinks: ["https://example.com/a"], sourceNotes: null },
    },
  }).state;
}
