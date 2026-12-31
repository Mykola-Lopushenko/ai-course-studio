import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { clearSlidePlanAvailabilityForTests, installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { assertConnectedToExpectedDb, failVisiblyIfRejected, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { mockApprovedScript } from "../src/lib/slides/mockSlidePlanner";

/**
 * A4-R3-4A. REAL-POSTGRES integration tests for slide_plan job creation: the D6 partial unique index, concurrent
 * same-key and different-key creation, reservation rollback on uniqueness failure, terminal-status release, scope of
 * the index (other lessons, other stages, NULL-target rows), and the exact error shape Prisma reports for the index.
 *
 * OPT-IN and DEDICATED (A4-R3-4C.3.4): skipped unless SLIDE_PLAN_DB_TEST_URL is set. A supplied URL must satisfy the shared guard AND the
 * dedicated slide-plan database policy `slideplan_r<N>_c<M>_test[_suffix]` (for example slideplan_r3_c3_test): PostgreSQL protocol,
 * explicit loopback host only (localhost, 127.0.0.1, [::1]), no host/hostaddr/service/socket/dbname/database/port override, exactly one
 * database. Anything else FAILS VISIBLY before any connection. The database must already have had `prisma migrate deploy` applied
 * (including 20261119230000_r3_4a_active_slide_plan_job_unique). Rows are created with unique ids and left behind (committed
 * fixtures), so use a database created for this purpose; it shares nothing with the provider-spend databases.
 *
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://postgres:<pw>@[::1]:5432/slideplan_r3_c3_test npx vitest run tests/slidePlanGeneration.postgres.integration.test.ts
 *
 * When the variable is unset the whole suite is reported as SKIPPED, which proves nothing about database behavior.
 * No AI provider is configured or reachable from these tests; they make no network request.
 *
 * ROUTING (A4-R3-4C.3.4): this file has NO static path to src/lib/prisma. beforeAll validates the database identity, registers the
 * dedicated client as the production singleton BEFORE the first evaluation of src/lib/prisma, asserts singleton identity and
 * database identity, and only then imports the production services.
 */
const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("A4-R3-4A", setup);
let gwP!: Promise<typeof import("../src/modules/generation/slidePlanGeneration")>; // imported in beforeAll, after the dedicated client is registered

const code = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
  } catch (e) {
    return (e as { errorCode?: string; code?: string }).errorCode ?? (e as { code?: string }).code ?? "OTHER";
  }
  return null;
};

describe.skipIf(!setup.enabled)("R3-4A slide_plan job creation (real Postgres)", () => {
  let prisma: PrismaClient;
  let initialized = false;
  const run = randomUUID().slice(0, 8);
  let seq = 0;
  let base: { userId: string; wsId: string; courseId: string; outlineId: string };
  const CREDITS = 10_000_000;

  async function lesson() {
    const n = ++seq;
    const mod = await prisma.module.create({ data: { courseId: base.courseId, outlineVersionId: base.outlineId, order: n, title: `m${n}` } });
    const l = await prisma.lesson.create({ data: { courseId: base.courseId, moduleId: mod.id, order: 1, title: `l${n}` } });
    const s = await prisma.scriptVersion.create({
      data: {
        lessonId: l.id,
        courseId: base.courseId,
        outlineVersionId: base.outlineId,
        version: 1,
        status: "APPROVED",
        approvedAt: new Date(),
        contentJson: { sections: mockApprovedScript().sections },
      },
    });
    await prisma.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: s.id } });
    return { lessonId: l.id, scriptId: s.id };
  }
  async function quote(lessonId: string) {
    const { buildSlidePlanQuote } = await gwP;
    const q = await buildSlidePlanQuote(prisma, base.courseId, { lessonId });
    return prisma.generationQuote.create({
      data: {
        workspaceId: base.wsId,
        courseId: base.courseId,
        stage: "slide_plan",
        estimatedCredits: q.estimatedCredits,
        costDriversJson: q.costDriversJson,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
  }
  async function create(q: Awaited<ReturnType<typeof quote>>, key: string) {
    const { createSlidePlanJob } = await gwP;
    return createSlidePlanJob(prisma, { workspaceId: base.wsId, userId: base.userId, courseId: base.courseId, quote: q, clientRequestId: key });
  }
  async function balance() {
    return prisma.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: base.wsId } });
  }
  async function rawJob(over: Record<string, unknown>) {
    const q = await prisma.generationQuote.create({
      data: { workspaceId: base.wsId, courseId: base.courseId, stage: "x", estimatedCredits: 1, costDriversJson: {}, expiresAt: new Date(Date.now() + 3_600_000) },
    });
    return prisma.generationJob.create({
      data: { courseId: base.courseId, userId: base.userId, stage: "slide_plan", quoteId: q.id, idempotencyKey: `raw-${run}-${++seq}`, status: "QUEUED", ...over } as never,
    });
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: setup.url } } }); // explicit validated URL; never DATABASE_URL
    await assertConnectedToExpectedDb(prisma, setup.dbName); // read-only identity check before anything else
    registerProductionPrismaClient(globalThis as { prisma?: unknown }, prisma); // refuses if a different client is already registered
    const prismaModule = await import("../src/lib/prisma");
    assertProductionSingletonIsDedicated(prismaModule.prisma, prisma);
    await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName);
    gwP = import("../src/modules/generation/slidePlanGeneration"); // production services only now
    await gwP;
    await installAvailableSlidePlanForTests(); // A4-R3-4C.3: controlled trusted availability input (no database access)
    const user = await prisma.user.create({ data: { email: `r34a-${run}@example.test` } });
    const ws = await prisma.workspace.create({ data: { ownerId: user.id, name: "r34a" } });
    await prisma.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: CREDITS, reservedCredits: 0 } });
    const course = await prisma.course.create({ data: { workspaceId: ws.id, title: "r34a" } });
    const brief = await prisma.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await prisma.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} } });
    const outline = await prisma.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "r34a" } });
    base = { userId: user.id, wsId: ws.id, courseId: course.id, outlineId: outline.id };
    initialized = true;
  });
  afterAll(async () => {
    // Fixtures are committed and left behind on purpose (fresh dedicated database per run); nothing is deleted or repaired.
    try {
      if (initialized) await clearSlidePlanAvailabilityForTests();
      else console.warn("[R3-4A] suite initialisation did not complete; nothing was deleted or repaired.");
    } finally {
      await prisma?.$disconnect();
    }
  });

  it("the migration created a PARTIAL UNIQUE index with the intended predicate", async () => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE tablename = 'GenerationJob' AND indexname = 'GenerationJob_active_slide_plan_per_lesson_key'`;
    expect(rows).toHaveLength(1);
    const def = rows[0]!.indexdef;
    expect(def).toMatch(/UNIQUE/);
    expect(def).toMatch(/\("targetId"\)/);
    expect(def).toMatch(/WHERE/);
    for (const frag of ["slide_plan", "Lesson", "QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"]) expect(def).toContain(frag);
    for (const terminal of ["SUCCEEDED", "FAILED", "CANCELLED"]) expect(def).not.toMatch(new RegExp(`'${terminal}'`));
  });

  it("creates a QUEUED job bound to the lesson and reserves the quoted ceiling exactly once", async () => {
    const { lessonId } = await lesson();
    const q = await quote(lessonId);
    const before = await balance();
    const { job, replayed } = await create(q, "k1");
    expect(replayed).toBe(false);
    expect(job).toMatchObject({ status: "QUEUED", stage: "slide_plan", targetType: "Lesson", targetId: lessonId });
    const after = await balance();
    expect(before.availableCredits - after.availableCredits).toBe(q.estimatedCredits);
    expect(after.reservedCredits - before.reservedCredits).toBe(q.estimatedCredits);
  });

  it("concurrent SAME-key requests produce exactly one job and one reservation", async () => {
    const { lessonId } = await lesson();
    const q = await quote(lessonId);
    const before = await balance();
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => create(q, "same")));
    const ok = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof create>>> => r.status === "fulfilled");
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason?.message)).toEqual([]);
    expect(ok).toHaveLength(8); // A4-R3-4C.3.7B: every concurrent same-key request is fulfilled
    expect(new Set(ok.map((r) => r.value.job.id)).size).toBe(1);
    expect(ok.filter((r) => !r.value.replayed)).toHaveLength(1); // exactly one request created the job; the other seven are replays
    expect(await prisma.generationJob.count({ where: { quoteId: q.id } })).toBe(1);
    const after = await balance();
    expect(before.availableCredits - after.availableCredits).toBe(q.estimatedCredits);
    expect(after.reservedCredits - before.reservedCredits).toBe(q.estimatedCredits);
    expect(await prisma.creditLedgerEntry.count({ where: { quoteId: q.id, type: "RESERVE" } })).toBe(1);
  });

  it("concurrent DIFFERENT-key requests for one lesson: exactly one active job, losers get ACTIVE_JOB_EXISTS, reservations roll back", async () => {
    const { lessonId } = await lesson();
    const quotes = await Promise.all(Array.from({ length: 6 }, () => quote(lessonId)));
    const before = await balance();
    const results = await Promise.allSettled(quotes.map((q, i) => create(q, `diff-${i}`)));
    const winners = results.filter((r) => r.status === "fulfilled");
    const losers = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(5);
    for (const l of losers) expect([l.reason?.status, l.reason?.errorCode]).toEqual([409, "ACTIVE_JOB_EXISTS"]);
    expect(await prisma.generationJob.count({ where: { stage: "slide_plan", targetId: lessonId, status: { in: ["QUEUED", "RUNNING"] } } })).toBe(1);
    const winnerQuote = quotes.find((q) => (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof create>>>).value.job.quoteId === q.id)!;
    const after = await balance();
    expect(after.reservedCredits - before.reservedCredits).toBe(winnerQuote.estimatedCredits); // losers' reservations rolled back
    expect(before.availableCredits - after.availableCredits).toBe(winnerQuote.estimatedCredits);
    const ids = quotes.map((q) => q.id);
    expect(await prisma.creditLedgerEntry.count({ where: { quoteId: { in: ids }, type: "RESERVE" } })).toBe(1);
  });

  it("A4-R3-4C.3.7B mixed concurrency: several requests per effective key plus competing keys: the winning key resolves to ONE job, the others get ACTIVE_JOB_EXISTS", async () => {
    const { lessonId } = await lesson();
    const groups = await Promise.all([0, 1, 2].map(async (g) => ({ g, key: `mix-${g}`, q: await quote(lessonId), n: [5, 4, 3][g]! })));
    const before = await balance();
    // distinct quotes isolate active-job conflicts from quote reuse; the winning key is NOT assumed: results are judged against the actual winner
    const reqs = groups.flatMap((x) => Array.from({ length: x.n }, () => ({ x, p: create(x.q, x.key) })));
    const settled = await Promise.allSettled(reqs.map((r) => r.p));
    const fulfilled = settled.flatMap((r, i) => (r.status === "fulfilled" ? [{ r: r.value, x: reqs[i]!.x }] : []));
    const rejected = settled.flatMap((r, i) => (r.status === "rejected" ? [{ e: r.reason as { status?: number; errorCode?: string; message?: string }, x: reqs[i]!.x }] : []));
    expect(fulfilled.length).toBeGreaterThan(0);
    const jobIds = new Set(fulfilled.map((f) => f.r.job.id));
    expect(jobIds.size).toBe(1); // only one job can exist for the lesson
    const winnerGroup = fulfilled[0]!.x;
    expect(new Set(fulfilled.map((f) => f.x.g))).toEqual(new Set([winnerGroup.g])); // fulfilled requests all belong to the winning effective key
    expect(fulfilled).toHaveLength(winnerGroup.n); // ...and every request of that key resolved to the job
    expect(fulfilled.filter((f) => !f.r.replayed)).toHaveLength(1);
    expect(rejected).toHaveLength(reqs.length - winnerGroup.n);
    for (const l of rejected) {
      expect(l.x.g).not.toBe(winnerGroup.g); // a same-key request must never be rejected
      expect([l.e.status, l.e.errorCode], l.e.message).toEqual([409, "ACTIVE_JOB_EXISTS"]);
    }
    expect(await prisma.generationJob.count({ where: { stage: "slide_plan", targetId: lessonId, status: { in: ["QUEUED", "RUNNING"] } } })).toBe(1);
    const ids = groups.map((x) => x.q.id);
    expect(await prisma.generationJob.count({ where: { quoteId: { in: ids } } })).toBe(1);
    expect(await prisma.generationJob.count({ where: { quoteId: winnerGroup.q.id } })).toBe(1);
    expect(await prisma.creditLedgerEntry.count({ where: { quoteId: { in: ids }, type: "RESERVE" } })).toBe(1);
    expect(await prisma.creditLedgerEntry.count({ where: { quoteId: winnerGroup.q.id, type: "RESERVE" } })).toBe(1);
    const after = await balance();
    expect(before.availableCredits - after.availableCredits).toBe(winnerGroup.q.estimatedCredits);
    expect(after.reservedCredits - before.reservedCredits).toBe(winnerGroup.q.estimatedCredits); // rejected requests moved nothing
  });

  it("A4-R3-4C.3.7B.1 exact balance: eight concurrent same-key requests in a workspace with credits for exactly ONE generation all resolve to one job; a new request then gets 402", async () => {
    // Isolated workspace: the shared fixture balance (10,000,000) is untouched. The balance is set from the ACTUAL quote below.
    const ws = await prisma.workspace.create({ data: { ownerId: base.userId, name: `exact-${run}` } });
    await prisma.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 0, reservedCredits: 0 } });
    const course = await prisma.course.create({ data: { workspaceId: ws.id, title: `exact-${run}` } });
    const brief = await prisma.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await prisma.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} } });
    const outline = await prisma.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: `exact-${run}` } });
    const lessonIn = async () => {
      const n = ++seq;
      const mod = await prisma.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: n, title: `m${n}` } });
      const l = await prisma.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: `l${n}` } });
      const sv = await prisma.scriptVersion.create({
        data: { lessonId: l.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: mockApprovedScript().sections } },
      });
      await prisma.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: sv.id } });
      return l.id;
    };
    const { buildSlidePlanQuote, createSlidePlanJob } = await gwP;
    const quoteIn = async (lessonId: string) => {
      const q = await buildSlidePlanQuote(prisma, course.id, { lessonId });
      return prisma.generationQuote.create({
        data: { workspaceId: ws.id, courseId: course.id, stage: "slide_plan", estimatedCredits: q.estimatedCredits, costDriversJson: q.costDriversJson, expiresAt: new Date(Date.now() + 3_600_000) },
      });
    };
    const createIn = (q: Awaited<ReturnType<typeof quoteIn>>, key: string) =>
      createSlidePlanJob(prisma, { workspaceId: ws.id, userId: base.userId, courseId: course.id, quote: q, clientRequestId: key });
    const bal = () => prisma.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: ws.id } });

    const lesson1 = await lessonIn();
    const q = await quoteIn(lesson1);
    expect(q.estimatedCredits).toBeGreaterThan(0);
    await prisma.workspaceCreditBalance.update({ where: { workspaceId: ws.id }, data: { availableCredits: q.estimatedCredits } }); // EXACTLY one reservation
    const before = await bal();
    expect([before.availableCredits, before.reservedCredits]).toEqual([q.estimatedCredits, 0]);

    const results = await Promise.allSettled(Array.from({ length: 8 }, () => createIn(q, "exact-same")));
    const ok = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof createIn>>> => r.status === "fulfilled");
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason?.message)).toEqual([]); // zero rejected
    expect(ok).toHaveLength(8);
    expect(new Set(ok.map((r) => r.value.job.id)).size).toBe(1);
    expect(ok.filter((r) => !r.value.replayed)).toHaveLength(1);
    expect(await prisma.generationJob.count({ where: { quoteId: q.id } })).toBe(1);
    expect(await prisma.generationJob.count({ where: { courseId: course.id, stage: "slide_plan" } })).toBe(1);
    expect(await prisma.creditLedgerEntry.count({ where: { workspaceId: ws.id } })).toBe(1); // no other ledger mutation at all
    expect(await prisma.creditLedgerEntry.count({ where: { workspaceId: ws.id, quoteId: q.id, type: "RESERVE", amount: q.estimatedCredits } })).toBe(1);
    const after = await bal();
    expect(after.reservedCredits - before.reservedCredits).toBe(q.estimatedCredits);
    expect(before.availableCredits - after.availableCredits).toBe(q.estimatedCredits);
    expect(after.availableCredits).toBe(0);
    expect(after.reservedCredits).toBeGreaterThanOrEqual(0);

    // a genuinely NEW request (other lesson, own quote, new key) now reaches the reservation and is refused with the established 402
    const q2 = await quoteIn(await lessonIn());
    let err: { status?: number; errorCode?: string; message?: string } | undefined;
    try {
      await createIn(q2, "exact-new");
    } catch (e) {
      err = e as typeof err;
    }
    expect([err?.status, err?.errorCode]).toEqual([402, undefined]);
    expect(err?.message).toMatch(/^Insufficient credits/);
    expect(await prisma.generationJob.count({ where: { quoteId: q2.id } })).toBe(0); // quote not consumed
    expect(await prisma.creditLedgerEntry.count({ where: { workspaceId: ws.id } })).toBe(1);
    expect(await prisma.generationJob.count({ where: { courseId: course.id, stage: "slide_plan" } })).toBe(1);
    const final = await bal();
    expect([final.availableCredits, final.reservedCredits]).toEqual([after.availableCredits, after.reservedCredits]);
    // LIMITATION: real concurrency does not control the interleaving, so this test does not guarantee that a loser reaches the
    // insufficient-credit recovery branch on every run (a loser may instead replay at an earlier check or at the unique index).
    // That branch is covered deterministically by the offline test "J" in slidePlanGeneration.test.ts.
  });

  it("a terminal job frees the lesson; any non-terminal one blocks; other lessons are unaffected", async () => {
    const a = await lesson();
    const b = await lesson();
    const q1 = await quote(a.lessonId);
    const { job } = await create(q1, "t1");
    expect(await code(create(await quote(a.lessonId), "t2"))).toBe("ACTIVE_JOB_EXISTS");
    await create(await quote(b.lessonId), "t3"); // other lesson: fine
    for (const status of ["RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"] as const) {
      await prisma.generationJob.update({ where: { id: job.id }, data: { status } });
      expect(await code(create(await quote(a.lessonId), `blocked-${status}`)), status).toBe("ACTIVE_JOB_EXISTS");
    }
    for (const status of ["FAILED", "FAILED_VALIDATION", "CANCELLED", "SUCCEEDED"] as const) {
      await prisma.generationJob.update({ where: { id: job.id }, data: { status } });
      const next = await create(await quote(a.lessonId), `free-${status}`);
      expect(next.job.id).not.toBe(job.id);
      await prisma.generationJob.update({ where: { id: next.job.id }, data: { status: "FAILED" } }); // terminal again
    }
  });

  it("the index does not touch other stages, other lessons, or slide_plan rows with a NULL target", async () => {
    const { lessonId } = await lesson();
    const mk = (over: Record<string, unknown>) => rawJob({ targetType: "Lesson", targetId: lessonId, ...over });
    await mk({ stage: "script" });
    await mk({ stage: "script" }); // two active rows of another stage on the same lesson: allowed
    await mk({ stage: "slides" });
    await rawJob({ stage: "slide_plan", targetType: null, targetId: null });
    await rawJob({ stage: "slide_plan", targetType: null, targetId: null }); // legacy NULL-target rows: allowed
    await rawJob({ stage: "slide_plan", targetType: "SlideDeckVersion", targetId: lessonId }); // other target type: allowed
    await mk({ stage: "slide_plan" });
    await mk({ stage: "slide_plan", status: "FAILED" }); // terminal rows are outside the predicate
    await mk({ stage: "slide_plan", status: "SUCCEEDED" });
    expect(await code(mk({ stage: "slide_plan", status: "RUNNING" }))).toBe("P2002");
  });

  it("Prisma reports the named index violation in the shape the classifier recognises", async () => {
    const { isActiveSlidePlanConflict } = await gwP;
    const { lessonId } = await lesson();
    await rawJob({ stage: "slide_plan", targetType: "Lesson", targetId: lessonId });
    let err: unknown;
    try {
      await rawJob({ stage: "slide_plan", targetType: "Lesson", targetId: lessonId });
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string })?.code).toBe("P2002");
    expect(isActiveSlidePlanConflict(err), JSON.stringify((err as { meta?: unknown })?.meta)).toBe(true);
    // and the other two unique constraints are NOT mistaken for it
    const q = await quote(lessonId);
    const dupKey = `dup-${run}-${++seq}`;
    await rawJob({ stage: "other", idempotencyKey: dupKey });
    let idem: unknown;
    try {
      await rawJob({ stage: "other", idempotencyKey: dupKey });
    } catch (e) {
      idem = e;
    }
    expect((idem as { code?: string })?.code).toBe("P2002");
    expect(isActiveSlidePlanConflict(idem)).toBe(false);
    expect(q.id).toBeTruthy();
  });

  it("409 SCRIPT_CHANGED when the approved script moved after the quote, with nothing reserved", async () => {
    const { lessonId } = await lesson();
    const q = await quote(lessonId);
    const s2 = await prisma.scriptVersion.create({
      data: { lessonId, courseId: base.courseId, outlineVersionId: base.outlineId, version: 2, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: mockApprovedScript().sections } },
    });
    await prisma.lesson.update({ where: { id: lessonId }, data: { approvedScriptVersionId: s2.id } });
    const before = await balance();
    expect(await code(create(q, "late"))).toBe("SCRIPT_CHANGED");
    const after = await balance();
    expect(after.reservedCredits).toBe(before.reservedCredits);
    expect(await prisma.generationJob.count({ where: { quoteId: q.id } })).toBe(0);
  });

  // F81 (Fix7). The former fixture combined the INSUFFICIENT-credit workspace with the SHARED fixture's Course and quote, which belong to ANOTHER workspace: the F46 Course-first ownership read
  // (`findFirst({ id, workspaceId })`, "Course not found") correctly refused it with 404 before any reservation was attempted. The chain below belongs to ONE workspace throughout.
  it("insufficient credits leaves no job and no reservation (a consistent chain owned by the poor workspace)", async () => {
    const n = ++seq;
    const ws2 = await prisma.workspace.create({ data: { ownerId: base.userId, name: `poor-${run}-${n}` } });
    await prisma.workspaceCreditBalance.create({ data: { workspaceId: ws2.id, availableCredits: 0, reservedCredits: 0 } });
    const course = await prisma.course.create({ data: { workspaceId: ws2.id, title: `poor-${run}-${n}` } });
    const brief = await prisma.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await prisma.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} } });
    const outline = await prisma.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: `poor-${run}-${n}` } });
    const mod = await prisma.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const l = await prisma.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const sv = await prisma.scriptVersion.create({
      data: { lessonId: l.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: mockApprovedScript().sections } },
    });
    await prisma.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: sv.id } });
    const { buildSlidePlanQuote, createSlidePlanJob } = await gwP;
    const built = await buildSlidePlanQuote(prisma, course.id, { lessonId: l.id });
    const q = await prisma.generationQuote.create({
      data: { workspaceId: ws2.id, courseId: course.id, stage: "slide_plan", estimatedCredits: built.estimatedCredits, costDriversJson: built.costDriversJson, expiresAt: new Date(Date.now() + 3_600_000) },
    });
    expect(q.estimatedCredits).toBeGreaterThan(0); // the refusal below is for a REAL, nonzero price
    const bal = () => prisma.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: ws2.id } });
    const before = await bal();
    let err: { status?: number; errorCode?: string; message?: string } | undefined;
    try {
      await createSlidePlanJob(prisma, { workspaceId: ws2.id, userId: base.userId, courseId: course.id, quote: q, clientRequestId: "poor" });
    } catch (e) {
      err = e as typeof err;
    }
    expect(err?.status).toBe(402); // the ownership guard passed (this is NOT the 404 Course guard); the refusal is the reservation's
    expect(err?.errorCode).toBeUndefined();
    expect(err?.message).toMatch(/^Insufficient credits/);
    expect(await prisma.generationJob.count({ where: { quoteId: q.id } })).toBe(0);
    expect(await prisma.generationJob.count({ where: { courseId: course.id } })).toBe(0);
    expect(await prisma.creditLedgerEntry.count({ where: { workspaceId: ws2.id } })).toBe(0);
    const after = await bal();
    expect([after.availableCredits, after.reservedCredits]).toEqual([before.availableCredits, before.reservedCredits]);
    expect([after.availableCredits, after.reservedCredits]).toEqual([0, 0]);
    // the quote is unconsumed: no job references it and it is unchanged
    expect(await prisma.generationQuote.findUniqueOrThrow({ where: { id: q.id } })).toMatchObject({ workspaceId: ws2.id, courseId: course.id, estimatedCredits: q.estimatedCredits });
  });

  it("F81 guard preserved: a workspace that does NOT own the Course (and quote) is refused 404 'Course not found' BEFORE any reservation, even with zero credits (the former mixed fixture)", async () => {
    const { lessonId } = await lesson();
    const q = await quote(lessonId); // belongs to the shared fixture workspace
    const ws2 = await prisma.workspace.create({ data: { ownerId: base.userId, name: `foreign-${run}-${++seq}` } });
    await prisma.workspaceCreditBalance.create({ data: { workspaceId: ws2.id, availableCredits: 0, reservedCredits: 0 } });
    const { createSlidePlanJob } = await gwP;
    let err: { status?: number; message?: string } | undefined;
    try {
      await createSlidePlanJob(prisma, { workspaceId: ws2.id, userId: base.userId, courseId: base.courseId, quote: q, clientRequestId: "foreign" });
    } catch (e) {
      err = e as typeof err;
    }
    expect(err?.status).toBe(404);
    expect(await prisma.generationJob.count({ where: { quoteId: q.id } })).toBe(0);
    expect(await prisma.creditLedgerEntry.count({ where: { workspaceId: ws2.id } })).toBe(0);
    expect((await prisma.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: ws2.id } })).reservedCredits).toBe(0);
  });
});
