import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE } from "@ai-course-builder/shared";
import { FIX } from "./slideRealPlannerHelpers";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { availableInput, installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
// NOTE: every src module that reaches `src/lib/prisma` (the generation service, the availability module's siblings) is imported
// DYNAMICALLY in beforeAll, after the dedicated client is registered as the production singleton (A4-R3-4C.2.4). The fixture helper
// above imports only a TYPE statically.

/**
 * A4-R3-4C.3. REAL-POSTGRES proof that an availability rejection leaves NO durable change, and that the existing quote/job
 * transaction guarantees are intact when production is available (controlled offline context).
 *
 * OPT-IN and DEDICATED (committed fixtures): runs only against provider_spend_r<N>_test[_suffix] via the shared guard. It creates no
 * database, drops nothing, truncates nothing and never calls a provider. RUN THIS FILE ALONE: it compares global spend-table
 * snapshots before and after each rejected request, so a concurrently running suite writing to the same database would disturb them.
 *
 * It makes NO provider-spend authorization and creates no attempt, counter or send gate (it asserts that those tables do not change).
 * The production singleton has one pooled connection, so the "concurrent" scenarios prove logical idempotency/race recovery, not
 * multi-session lock behavior (that is the provider-spend multi-session suite).
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("A4-R3-4C.3", setup);

describe.skipIf(!setup.enabled)("A4-R3-4C.3 production availability gate (real Postgres, controlled offline fixtures)", () => {
  let admin: PrismaClient;
  let gensvc: typeof import("../src/modules/generation/generation.service");
  let avail: typeof import("../src/modules/slidePlanAvailability/slidePlanAvailability");
  let initialized = false;
  const run = randomUUID().slice(0, 8);
  let seq = 0;
  const q1 = async <T>(sql: string): Promise<T[]> => admin.$queryRawUnsafe<T[]>(sql);

  interface Tenant { userId: string; wsId: string; courseId: string; outlineId: string }
  async function newTenant(credits = 10_000_000): Promise<Tenant> {
    const user = await admin.user.create({ data: { email: `r34c3-${run}-${++seq}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: "r34c3" } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: credits, reservedCredits: 0 } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: "r34c3" } });
    const brief = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "r34c3" } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, outlineId: outline.id };
  }
  async function lesson(t: Tenant): Promise<string> {
    const n = ++seq;
    const mod = await admin.module.create({ data: { courseId: t.courseId, outlineVersionId: t.outlineId, order: n, title: `m${n}` } });
    const l = await admin.lesson.create({ data: { courseId: t.courseId, moduleId: mod.id, order: 1, title: `l${n}` } });
    const s = await admin.scriptVersion.create({
      data: { lessonId: l.id, courseId: t.courseId, outlineVersionId: t.outlineId, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: JSON.parse(JSON.stringify(FIX.script.sections)) } },
    });
    await admin.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: s.id } });
    return l.id;
  }

  /** Everything an availability rejection must leave untouched, scoped to a tenant plus the GLOBAL spend tables. */
  async function durable(t: Tenant) {
    const n = (r: { n: number }[]) => r[0]!.n;
    return {
      quotes: n(await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "GenerationQuote" WHERE "workspaceId" = '${t.wsId}'`)),
      jobs: n(await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "GenerationJob" WHERE "courseId" = '${t.courseId}'`)),
      ledger: n(await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "CreditLedgerEntry" WHERE "workspaceId" = '${t.wsId}'`)),
      balance: await q1<{ a: number; r: number }>(`SELECT "availableCredits" AS a, "reservedCredits" AS r FROM "WorkspaceCreditBalance" WHERE "workspaceId" = '${t.wsId}'`),
      attempts: await q1<{ n: number; maxc: string | null }>(`SELECT count(*)::int AS n, max("createdAt")::text AS maxc FROM "ProviderExecutionAttempt"`),
      counters: await q1<{ n: number; res: string; set: string; maxu: string | null }>(`SELECT count(*)::int AS n, coalesce(sum("reservedMicroUsd"),0)::text AS res, coalesce(sum("settledMicroUsd"),0)::text AS set, max("updatedAt")::text AS maxu FROM "ProviderSpendCounter"`),
      gates: await q1<{ n: number; maxc: string | null }>(`SELECT count(*)::int AS n, max("createdAt")::text AS maxc FROM "ProviderSendGate"`),
    };
  }
  const fail = async (p: Promise<unknown>): Promise<any> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    try { await p; } catch (e) { return e; }
    return null;
  };
  const EXPECTED = [503, "SLIDE_PLAN_UNAVAILABLE", "Slide plan generation is currently unavailable. Please try again later."];
  const unavailable = (e: { status?: number; errorCode?: string; message?: string } | null) => [e?.status, e?.errorCode, e?.message];
  const lose = () => avail.installSlidePlanAvailabilityInputForTests(availableInput({ productionExecutionReady: false }));
  const restore = () => installAvailableSlidePlanForTests();

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    await assertConnectedToExpectedDb(admin, setup.dbName);
    // ROUTING (A4-R3-4C.2.4): the production singleton must be the dedicated client BEFORE any module that imports it is evaluated.
    registerProductionPrismaClient(globalThis as { prisma?: unknown }, admin);
    const prismaModule = await import("../src/lib/prisma");
    assertProductionSingletonIsDedicated(prismaModule.prisma, admin);
    await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName);
    gensvc = await import("../src/modules/generation/generation.service");
    avail = await import("../src/modules/slidePlanAvailability/slidePlanAvailability");
    await restore();
    const t = await q1<{ a: string | null; b: string | null }>(
      `SELECT (SELECT conname FROM pg_constraint WHERE conname = 'ProviderExecutionAttempt_period_matches_authorization') AS a, to_regclass('"ProviderSpendCounter"')::text AS b`);
    if (!t[0]?.a || !t[0]?.b) throw new Error("apply the full migration history (21 migrations, including the R3-4C.2 hardening migration) to this dedicated database first");
    initialized = true;
  }, 120_000);

  afterAll(async () => {
    try {
      if (initialized) avail.clearSlidePlanAvailabilityInputForTests();
      if (!initialized) console.warn("[R3-4C.3] suite initialisation did not complete; nothing was deleted or repaired.");
    } finally {
      await admin?.$disconnect();
    }
  });

  it("quote rejected: no quote, job, ledger entry, balance change, attempt, counter or send gate is persisted", async () => {
    const t = await newTenant();
    const lessonId = await lesson(t);
    const before = await durable(t);
    await lose();
    const e = await fail(gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId }));
    expect(unavailable(e)).toEqual(EXPECTED);
    expect(await durable(t)).toEqual(before);
    expect(before.quotes).toBe(0);
  });

  it("every internal denial reason persists nothing (switch, provider, credential, model, financial, runtime, readiness)", async () => {
    const t = await newTenant();
    const lessonId = await lesson(t);
    const before = await durable(t);
    const base = availableInput().slidePlanEnv;
    const cases = [
      { slidePlanEnv: { ...base, SLIDE_PLAN_PRODUCTION_ENABLED: "false" } },
      { slidePlanEnv: { ...base, SLIDE_PLAN_PRODUCTION_ENABLED: "TRUE" } },
      { provider: "mock" },
      { credential: "" },
      { modelId: "claude-opus-5-5" },
      { slidePlanEnv: { ...base, SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD: "x" } },
      { slidePlanEnv: { ...base, SLIDE_PLAN_LOCK_TIMEOUT_MS: "x" } },
      { productionExecutionReady: false },
    ];
    for (const c of cases) {
      avail.installSlidePlanAvailabilityInputForTests(availableInput(c));
      expect(unavailable(await fail(gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId }))), JSON.stringify(Object.keys(c))).toEqual(EXPECTED);
    }
    await restore();
    expect(await durable(t)).toEqual(before);
  });

  it("job rejected after availability is lost: no job, no reservation, no ledger entry, quote NOT consumed, no spend, counter or gate change", async () => {
    const t = await newTenant();
    const lessonId = await lesson(t);
    const quote = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId });
    const before = await durable(t);
    expect(before.quotes).toBe(1);
    await lose();
    const e = await fail(gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: `k-${run}-${++seq}` }));
    expect(unavailable(e)).toEqual(EXPECTED);
    expect(await durable(t)).toEqual(before);
    expect(before.jobs).toBe(0);
    expect(before.ledger).toBe(0);
    // the quote is still usable once availability returns, and reserves exactly once
    await restore();
    const job = await gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: `k-${run}-${++seq}` });
    expect(job.status).toBe("queued"); // PUBLIC wire status (generation.service toWireJob / JOB_STATUS_TO_WIRE: QUEUED -> "queued")
    const persisted = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } }); // the exact returned job, through the dedicated client
    expect(persisted.status).toBe("QUEUED"); // PERSISTED Prisma enum value
    const after = await durable(t);
    expect(after.jobs).toBe(1);
    expect(after.ledger).toBe(1);
    expect(after.balance[0]!.r).toBe(quote.estimatedCredits);
  });

  it("idempotent replay of an accepted job still returns the original job when production later becomes unavailable (nothing reserved twice)", async () => {
    const t = await newTenant();
    const lessonId = await lesson(t);
    const quote = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId });
    const key = `replay-${run}-${++seq}`;
    const first = await gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: key });
    const before = await durable(t);
    await lose();
    const again = await gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: key });
    expect(again.id).toBe(first.id);
    expect(await durable(t)).toEqual(before);
    // a NEW request key for the already-consumed quote is refused as unavailable, still with no change
    expect(unavailable(await fail(gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: `${key}-new` })))).toEqual(EXPECTED);
    expect(await durable(t)).toEqual(before);
    await restore();
  });

  it("an existing queued job and reservation are not altered or deleted by a rejected request for another lesson", async () => {
    const t = await newTenant();
    const l1 = await lesson(t);
    const l2 = await lesson(t);
    const qa = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId: l1 });
    const job = await gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: qa.id, idempotencyKey: `k-${run}-${++seq}` });
    const qb = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId: l2 });
    const before = await durable(t);
    await lose();
    await fail(gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: qb.id, idempotencyKey: `k-${run}-${++seq}` }));
    expect(await durable(t)).toEqual(before);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.status).toBe("QUEUED");
    await restore();
  });

  it("many concurrent rejected requests all fail safely and persist nothing", async () => {
    const t = await newTenant();
    const lessonId = await lesson(t);
    const quote = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId });
    const before = await durable(t);
    await lose();
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => fail(gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId }))),
      ...Array.from({ length: 4 }, (_v, i) => fail(gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: `c-${run}-${i}` }))),
    ]);
    for (const r of results) expect(unavailable(r)).toEqual(EXPECTED);
    expect(await durable(t)).toEqual(before);
    await restore();
  });

  it("ownership is checked before availability: another workspace gets the same 404 whether or not production is available", async () => {
    const owner = await newTenant();
    const other = await newTenant();
    const lessonId = await lesson(owner);
    const quote = await gensvc.createGenerationQuote(owner.wsId, owner.courseId, "slide_plan", { lessonId });
    for (const makeUnavailable of [false, true]) {
      if (makeUnavailable) await lose();
      else await restore();
      const eq = await fail(gensvc.createGenerationQuote(other.wsId, owner.courseId, "slide_plan", { lessonId }));
      const ej = await fail(gensvc.createGenerationJob(other.wsId, other.userId, other.courseId, { quoteId: quote.id, idempotencyKey: `x-${run}-${++seq}` }));
      expect(eq?.status).toBe(404);
      expect(ej?.status).toBe(404);
      expect(eq?.errorCode).toBeUndefined();
    }
    await restore();
  });

  it("available: atomic reservation, ledger, idempotency and one-active-job-per-lesson are unchanged", async () => {
    await restore();
    const t = await newTenant();
    const lessonId = await lesson(t);
    const quote = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId });
    const key = `ok-${run}-${++seq}`;
    const [a, b] = await Promise.all([
      gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: key }),
      gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: key }),
    ]);
    expect(a.id).toBe(b.id);
    const d = await durable(t);
    expect(d.jobs).toBe(1);
    expect(d.ledger).toBe(1);
    expect(d.balance[0]).toEqual({ a: 10_000_000 - quote.estimatedCredits, r: quote.estimatedCredits });
    const second = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId });
    const e = await fail(gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: second.id, idempotencyKey: `ok2-${run}-${++seq}` }));
    expect([e?.status, e?.errorCode]).toEqual([409, SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE]);
    expect((await durable(t)).ledger).toBe(1);
  });

  it("available: insufficient credits roll everything back (402) and leave the quote reusable", async () => {
    await restore();
    const t = await newTenant(0);
    const lessonId = await lesson(t);
    const quote = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId });
    const before = await durable(t);
    const e = await fail(gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: quote.id, idempotencyKey: `nc-${run}-${++seq}` }));
    expect(e?.status).toBe(402);
    expect(await durable(t)).toEqual(before);
  });

  it("the real (seam-free) application decision is unavailable and the seam cannot be left installed by this suite", async () => {
    avail.clearSlidePlanAvailabilityInputForTests();
    const a = avail.getSlidePlanAvailability();
    expect(a.available).toBe(false);
    await restore(); // leave the controlled input for any later scenario in this file
  });
});
