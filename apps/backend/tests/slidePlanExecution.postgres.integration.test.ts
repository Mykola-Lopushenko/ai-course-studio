import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { clearSlidePlanAvailabilityForTests, installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { assertConnectedToExpectedDb, failVisiblyIfRejected, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { FIX, okResponse } from "./slideRealPlannerHelpers";
import { freezeQuoteExecutionModeForTests, prismaQuoteStore } from "./helpers/slidePlanOfflineFixture";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import {
  AUTHORIZATION_PHRASE,
  createExperimentalAuthorization,
} from "../src/lib/slides/planner/realPlannerConfig";
import type { PlannerTransport } from "../src/lib/slides/planner/realClaudeAdapter";
import {
  faithfulSummaryDraft,
  validExactQuoteDraft,
} from "../src/lib/slides/experiments/mockClaudeResponses";

/**
 * A4-R3-4B. REAL-POSTGRES integration tests for the offline slide_plan worker path: claim -> offline execution -> R3-3
 * persistence -> billing reconciliation -> SUCCEEDED, driven through the real `runClaimedJob`.
 *
 * OPT-IN and DEDICATED (A4-R3-4C.3.4): skipped unless SLIDE_PLAN_DB_TEST_URL is set. A supplied URL must satisfy the shared guard AND the
 * dedicated slide-plan database policy `slideplan_r<N>_c<M>_test[_suffix]` (for example slideplan_r3_c3_test): PostgreSQL protocol,
 * explicit loopback host only (localhost, 127.0.0.1, [::1]), no host/hostaddr/service/socket/dbname/database/port override, exactly one
 * database. Anything else FAILS VISIBLY before any connection. `prisma migrate deploy` must already be applied. Rows are left behind.
 *
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://postgres:<pw>@[::1]:5432/slideplan_r3_c3_test npx vitest run tests/slidePlanExecution.postgres.integration.test.ts
 *
 * Jobs are claimed BY ID (not claimNextJob) so leftover QUEUED rows from earlier runs can never be picked up by accident.
 * The offline transport is an in-process test double; no AI provider is configured and no network request is made.
 * Unset variable => the suite is SKIPPED, which proves nothing about database behaviour.
 *
 * ROUTING (A4-R3-4C.3.4): this file has NO static path to src/lib/prisma. beforeAll validates the database identity, registers the
 * dedicated client BEFORE the first evaluation of src/lib/prisma, asserts singleton and database identity, and only then imports
 * the production services.
 */
const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("A4-R3-4B", setup);

describe.skipIf(!setup.enabled)("R3-4B offline slide_plan worker path (real Postgres)", () => {
  let prisma: PrismaClient;
  let initialized = false;
  const run = randomUUID().slice(0, 8);
  let seq = 0;
  let base: { userId: string; wsId: string; courseId: string; outlineId: string };
  const CREDITS = 10_000_000;
  /**
   * Expected sentence index of every seeded script, captured at SEED time (i.e. the script as it will be planned, before any
   * mid-flight edit). Sentence ids are `<scriptFingerprint[0..8]>-S###` and the fingerprint covers the script version id, so
   * each seeded script has its own id space even though all of them share the same fixture text.
   */
  const plannedIndexes: {
    scriptId: string;
    index: ReturnType<typeof buildSentenceIndex>;
    ids: string[];
  }[] = [];
  const timings: { label: string; ms: number }[] = [];
  /**
   * R3-4D.4.C.2. Number of requests that reached the OFFLINE transport double since the last `install()`. It is reset by every `install()` (each test installs its own runtime;
   * `afterAll` clears the runtime), so a count can never leak between tests. It lets a test PROVE that the offline executor was (or was never) invoked, instead of inferring it from the absence of a plan.
   */
  let transportSends = 0;
  let svc: typeof import("../src/modules/generation/slidePlanGeneration");
  let worker: typeof import("../src/modules/generation/generation.worker");
  let exec: typeof import("../src/modules/generation/slidePlanExecution");
  let gensvc: typeof import("../src/modules/generation/generation.service");
  let buildApprovedScriptInput: (typeof import("../src/modules/lessonPlans/slidePlans.write.service"))["buildApprovedScriptInput"];

  async function lesson() {
    const n = ++seq;
    const mod = await prisma.module.create({
      data: { courseId: base.courseId, outlineVersionId: base.outlineId, order: n, title: `m${n}` },
    });
    const l = await prisma.lesson.create({
      data: { courseId: base.courseId, moduleId: mod.id, order: 1, title: `l${n}` },
    });
    const s = await prisma.scriptVersion.create({
      data: {
        lessonId: l.id,
        courseId: base.courseId,
        outlineVersionId: base.outlineId,
        version: 1,
        status: "APPROVED",
        approvedAt: new Date(),
        contentJson: { sections: JSON.parse(JSON.stringify(FIX.script.sections)) },
      },
    });
    await prisma.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: s.id } });
    const index = buildSentenceIndex(
      buildApprovedScriptInput(s.id, s.contentJson as never) as never,
    );
    plannedIndexes.push({ scriptId: s.id, index, ids: index.sentences.map((x) => x.id) });
    return { lessonId: l.id, scriptId: s.id };
  }
  /** Quote + create through the real R3-4A path, then claim THIS job by id (RUNNING), exactly as claimNextJob would. */
  async function queued(lessonId: string, key = "k", mode: "offline_test" | "production" = "offline_test") {
    const q = await gensvc.createGenerationQuote(base.wsId, base.courseId, "slide_plan", {
      lessonId,
    });
    // R3-4D.4: every ordinary quote is frozen production-required. This offline suite re-freezes ONLY the fresh, unconsumed quote (test fixture, no production seam);
    // the real createGenerationJob then copies the matching V2 snapshot into the job.
    await freezeQuoteExecutionModeForTests(prismaQuoteStore(prisma as never), q.id, mode);
    const { id } = await gensvc.createGenerationJob(base.wsId, base.userId, base.courseId, {
      quoteId: q.id,
      idempotencyKey: `${key}-${run}-${++seq}`,
    });
    return { quote: q, jobId: id };
  }
  async function claim(jobId: string) {
    const c = await prisma.generationJob.updateMany({
      where: { id: jobId, status: "QUEUED" },
      data: {
        status: "RUNNING",
        claimedAt: new Date(),
        lockedBy: "pg-test",
        startedAt: new Date(),
      },
    });
    expect(c.count).toBe(1);
    return prisma.generationJob.findUniqueOrThrow({ where: { id: jobId } });
  }
  function install(
    opts: {
      draft?: (i: ReturnType<typeof buildSentenceIndex>) => unknown;
      onSend?: () => Promise<void>;
    } = {},
  ) {
    const mk = opts.draft ?? validExactQuoteDraft;
    transportSends = 0;
    const transport: PlannerTransport = {
      async send(req) {
        transportSends++;
        // The planner request carries the script only as fingerprint-prefixed sentence ids inside req.user (<sentence_index>);
        // it never contains the script version id. Identify the script by requiring that EVERY expected sentence id of
        // exactly one seeded script appears in req.user. No database read happens here, and the index was captured at seed time,
        // so a mid-flight edit (onSend below) cannot change the response. Zero or several matches fail with a FIXED message.
        const matches = plannedIndexes.filter(
          (e) => e.ids.length > 0 && e.ids.every((id) => req.user.includes(id)),
        );
        if (matches.length !== 1)
          throw new Error("pg test double: request did not match exactly one seeded script");
        const body = JSON.stringify(mk(matches[0]!.index));
        await opts.onSend?.();
        return okResponse(body, { model: req.model });
      },
    };
    exec.installSlidePlanOfflineRuntimeForTests({
      transport,
      authorizationFor: (b) =>
        createExperimentalAuthorization({
          confirmation: AUTHORIZATION_PHRASE,
          authorizedBy: "pg-test",
          scope: b,
        }),
    });
  }
  async function runJob(lessonId: string, key = "k", mode: "offline_test" | "production" = "offline_test") {
    const { quote, jobId } = await queued(lessonId, key, mode);
    const claimed = await claim(jobId);
    const t0 = performance.now();
    await worker.runClaimedJob(claimed);
    timings.push({ label: `runClaimedJob ${jobId}`, ms: Math.round(performance.now() - t0) });
    return {
      quote,
      jobId,
      job: await prisma.generationJob.findUniqueOrThrow({ where: { id: jobId } }),
    };
  }
  const ledger = (jobId: string) =>
    prisma.creditLedgerEntry.findMany({ where: { jobId }, orderBy: { createdAt: "asc" } });
  const balance = () =>
    prisma.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: base.wsId } });
  const plans = (lessonId: string) =>
    prisma.slidePlanVersion.findMany({ where: { lessonId }, orderBy: { version: "asc" } });
  /**
   * Whole-table snapshot of every `Provider%` table (attempts, spend counters, send gate) as text, so a test can prove that NO provider-side row or value changed. This database is dedicated and the
   * tests of this file run sequentially, so a before/after difference inside one test is attributable to that test. The tables exist because the full migration history is applied (asserted by the callers).
   */
  const providerSnapshot = async () => {
    const tables = (
      await prisma.$queryRawUnsafe<{ t: string }[]>(
        `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'Provider%' ORDER BY 1`,
      )
    ).map((r) => r.t);
    const out: Record<string, string> = {};
    for (const t of tables)
      out[t] = JSON.stringify(await prisma.$queryRawUnsafe(`SELECT to_jsonb(x)::text AS j FROM "${t}" x ORDER BY 1`));
    return out;
  };
  const PROVIDER_TABLES = ["ProviderExecutionAttempt", "ProviderSendGate", "ProviderSpendCounter"];
  const V2_LITERAL = "r3-4a-slide-plan-job-snapshot-2";

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: setup.url } } }); // explicit validated URL; never DATABASE_URL
    await assertConnectedToExpectedDb(prisma, setup.dbName); // read-only identity check before anything else
    registerProductionPrismaClient(globalThis as { prisma?: unknown }, prisma); // before ANY import of lib/prisma
    const prismaModule = await import("../src/lib/prisma");
    assertProductionSingletonIsDedicated(prismaModule.prisma, prisma);
    await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName);
    svc = await import("../src/modules/generation/slidePlanGeneration");
    worker = await import("../src/modules/generation/generation.worker");
    exec = await import("../src/modules/generation/slidePlanExecution");
    gensvc = await import("../src/modules/generation/generation.service");
    void svc;
    await installAvailableSlidePlanForTests(); // A4-R3-4C.3: controlled trusted availability input (no database access)
    buildApprovedScriptInput = (await import("../src/modules/lessonPlans/slidePlans.write.service"))
      .buildApprovedScriptInput; // after globalThis.prisma
    const user = await prisma.user.create({ data: { email: `r34b-${run}@example.test` } });
    const ws = await prisma.workspace.create({ data: { ownerId: user.id, name: "r34b" } });
    await prisma.workspaceCreditBalance.create({
      data: { workspaceId: ws.id, availableCredits: CREDITS, reservedCredits: 0 },
    });
    const course = await prisma.course.create({ data: { workspaceId: ws.id, title: "r34b" } });
    const brief = await prisma.courseBriefVersion.create({
      data: { courseId: course.id, version: 1, dataJson: {} },
    });
    const canon = await prisma.canonicalBriefVersion.create({
      data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} },
    });
    const outline = await prisma.outlineVersion.create({
      data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "r34b" },
    });
    base = { userId: user.id, wsId: ws.id, courseId: course.id, outlineId: outline.id };
    initialized = true;
  });
  afterAll(async () => {
    // Fixtures are committed and left behind on purpose (fresh dedicated database per run); nothing is deleted or repaired.
    try {
      exec?.clearSlidePlanOfflineRuntimeForTests();
      if (initialized) {
        await clearSlidePlanAvailabilityForTests();
        // D5 evidence: printed so a human reads the real numbers; the assertion below the timing test enforces the default limit.
        console.info("[R3-4B D5] worker success/failure transaction timings (ms):", JSON.stringify(timings));
      } else console.warn("[R3-4B] suite initialisation did not complete; nothing was deleted or repaired.");
    } finally {
      await prisma?.$disconnect();
    }
  });

  it("PG-D4-08. PASS: legitimate offline execution SUCCEEDED (V2 offline_test quote and job, the offline transport really invoked once) with completedAt, one PENDING_REVIEW plan, lesson target, CHARGE 0 + full release (the existing offline ledger policy), balance consistent, and NO provider attempt, counter or gate change", async () => {
    const { lessonId } = await lesson();
    install();
    const before = await balance();
    const providerBefore = await providerSnapshot();
    expect(Object.keys(providerBefore)).toEqual(expect.arrayContaining(PROVIDER_TABLES)); // the provider tables exist in this database (full migration history)
    const { quote, jobId, job } = await runJob(lessonId);
    expect(job).toMatchObject({
      status: "SUCCEEDED",
      targetType: "Lesson",
      targetId: lessonId,
      actualCreditsUsed: 0,
      errorCode: null,
    });
    expect(job.completedAt).not.toBeNull();
    const ps = await plans(lessonId);
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({
      approvalStatus: "PENDING_REVIEW",
      validationState: "PASS",
      generationJobId: jobId,
    });
    expect(
      (await prisma.lesson.findUniqueOrThrow({ where: { id: lessonId } }))
        .approvedSlidePlanVersionId,
    ).toBeNull();
    const l = await ledger(jobId);
    expect(l.map((e) => [e.type, e.amount])).toEqual([
      ["RESERVE", quote.estimatedCredits],
      ["CHARGE", 0],
      ["RELEASE", quote.estimatedCredits],
    ]);
    const after = await balance();
    expect(after.availableCredits).toBe(before.availableCredits);
    expect(after.reservedCredits).toBe(before.reservedCredits);
    // R3-4D.4.C.2: explicit frozen-mode, real-offline-execution and provider-absence evidence
    expect(transportSends).toBe(1); // the offline executor really ran (its transport double was invoked exactly once)
    const jobSnapshot = (await prisma.generationJob.findUniqueOrThrow({ where: { id: jobId } })).inputSnapshot;
    const quoteSnapshot = (await prisma.generationQuote.findUniqueOrThrow({ where: { id: quote.id } })).costDriversJson;
    expect(jobSnapshot).toMatchObject({ snapshotVersion: V2_LITERAL, executionMode: "offline_test" });
    expect(quoteSnapshot).toMatchObject({ snapshotVersion: V2_LITERAL, executionMode: "offline_test" });
    expect(await prisma.providerExecutionAttempt.count({ where: { jobId } })).toBe(0); // no paid-provider authorization
    expect(await providerSnapshot()).toEqual(providerBefore); // no attempt, spend-counter or send-gate row or value changed
  });

  it("NEEDS_HUMAN_REVIEW is persisted as PENDING_REVIEW too", async () => {
    const { lessonId } = await lesson();
    install({ draft: faithfulSummaryDraft });
    const { job } = await runJob(lessonId);
    expect(job.status).toBe("SUCCEEDED");
    expect((await plans(lessonId))[0]).toMatchObject({
      approvalStatus: "PENDING_REVIEW",
      validationState: "NEEDS_HUMAN_REVIEW",
    });
  });

  it("PG-D4-02. a valid V2 production-required job with the OFFLINE runtime installed is never executed offline (no fallback): FAILED / SLIDE_PLAN_EXECUTION_UNAVAILABLE, the offline transport never invoked, exact RESERVE+RELEASE, no provider-side change (kept in this suite because it needs the offline runtime)", async () => {
    const { lessonId } = await lesson();
    install(); // the offline runtime IS installed (with an invocation counter); admission by the frozen mode still refuses
    const before = await balance();
    const providerBefore = await providerSnapshot();
    expect(Object.keys(providerBefore)).toEqual(expect.arrayContaining(PROVIDER_TABLES));
    const { quote, jobId, job } = await runJob(lessonId, "k", "production");
    // matching V2 production snapshots on the persisted quote and job
    const jobSnapshot = (await prisma.generationJob.findUniqueOrThrow({ where: { id: jobId } })).inputSnapshot;
    const quoteSnapshot = (await prisma.generationQuote.findUniqueOrThrow({ where: { id: quote.id } })).costDriversJson;
    expect(jobSnapshot).toMatchObject({ snapshotVersion: V2_LITERAL, executionMode: "production" });
    expect(quoteSnapshot).toMatchObject({ snapshotVersion: V2_LITERAL, executionMode: "production" });
    // `GenerationJob.actualCreditsUsed` is a NULLABLE column with no default (schema.prisma `Int?`) that only the SUCCESS transaction writes (generation.worker.ts: `actualCreditsUsed: chargedAmount`);
    // the failure transaction never sets it, so a pre-authorization failure leaves it NULL. The customer-credit settlement is the ledger below (RESERVE then full RELEASE), not this field.
    expect(job).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE", actualCreditsUsed: null });
    expect(job.completedAt).toBeInstanceOf(Date); // the failure transaction stamps the terminal time
    expect(transportSends).toBe(0); // the offline executor / transport boundary was NEVER invoked (not inferred from the absence of a plan)
    expect(await plans(lessonId)).toHaveLength(0);
    // customer-credit settlement (separate from provider spend): exact RESERVE then exact full RELEASE, no CHARGE row (matches the existing no-runtime failure path)
    expect((await ledger(jobId)).map((e) => [e.type, e.amount])).toEqual([
      ["RESERVE", quote.estimatedCredits],
      ["RELEASE", quote.estimatedCredits],
    ]);
    const after = await balance();
    expect(after.availableCredits).toBe(before.availableCredits);
    expect(after.reservedCredits).toBe(before.reservedCredits);
    // no paid authorization and no provider-side mutation (separate from the credit ledger above)
    expect(await prisma.providerExecutionAttempt.count({ where: { jobId } })).toBe(0);
    expect(await providerSnapshot()).toEqual(providerBefore);
    // no additional job and no requeue for this lesson
    const jobsForLesson = await prisma.generationJob.findMany({ where: { targetId: lessonId } });
    expect(jobsForLesson.map((j) => j.id)).toEqual([jobId]);
    expect(jobsForLesson[0]!.status).toBe("FAILED");
  });

  it("no runtime installed: FAILED / UNAVAILABLE, no plan, full release", async () => {
    const { lessonId } = await lesson();
    exec.clearSlidePlanOfflineRuntimeForTests();
    const { quote, jobId, job } = await runJob(lessonId);
    expect(job).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(await plans(lessonId)).toHaveLength(0);
    expect((await ledger(jobId)).map((e) => [e.type, e.amount])).toEqual([
      ["RESERVE", quote.estimatedCredits],
      ["RELEASE", quote.estimatedCredits],
    ]);
  });

  it("script changed DURING planning: R3-3 rejects under its locks; the whole success transaction rolls back (no plan, no CHARGE)", async () => {
    const { lessonId, scriptId } = await lesson();
    install({
      onSend: async () => {
        const sc = await prisma.scriptVersion.findUniqueOrThrow({ where: { id: scriptId } });
        const content = JSON.parse(JSON.stringify(sc.contentJson));
        content.sections[1].content += " Changed while the planner was running.";
        await prisma.scriptVersion.update({
          where: { id: scriptId },
          data: { contentJson: content },
        });
      },
    });
    const { quote, jobId, job } = await runJob(lessonId);
    expect(job).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_SCRIPT_CHANGED",
    });
    expect(await plans(lessonId)).toHaveLength(0);
    expect((await ledger(jobId)).map((e) => [e.type, e.amount])).toEqual([
      ["RESERVE", quote.estimatedCredits],
      ["RELEASE", quote.estimatedCredits],
    ]);
  });

  it("duplicate execution: two concurrent runClaimedJob calls on the same claimed job yield exactly one plan and one charge", async () => {
    const { lessonId } = await lesson();
    install();
    const { jobId } = await queued(lessonId, "dup");
    const claimed = await claim(jobId);
    await Promise.allSettled([worker.runClaimedJob(claimed), worker.runClaimedJob(claimed)]);
    expect(await plans(lessonId)).toHaveLength(1);
    const l = await ledger(jobId);
    expect(l.filter((e) => e.type === "CHARGE")).toHaveLength(1);
    expect(l.filter((e) => e.type === "RELEASE")).toHaveLength(1);
    expect((await prisma.generationJob.findUniqueOrThrow({ where: { id: jobId } })).status).toBe(
      "SUCCEEDED",
    );
  });

  it("stale recovery then the late worker: nothing is persisted or charged by the late worker", async () => {
    const { lessonId } = await lesson();
    install();
    const { quote, jobId } = await queued(lessonId, "stale");
    const claimed = await claim(jobId);
    await prisma.generationJob.update({ where: { id: jobId }, data: { claimedAt: new Date(0) } });
    const stale = await prisma.generationJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(await worker.recoverStaleRunningJob(stale, new Date(Date.now() - 1000))).toBe(true);
    await worker.runClaimedJob(claimed);
    const job = await prisma.generationJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(job).toMatchObject({ status: "FAILED", errorCode: "WORKER_ABANDONED" });
    expect(await plans(lessonId)).toHaveLength(0);
    expect((await ledger(jobId)).map((e) => [e.type, e.amount])).toEqual([
      ["RESERVE", quote.estimatedCredits],
      ["RELEASE", quote.estimatedCredits],
    ]);
  });

  it("concurrent jobs for DIFFERENT lessons all succeed independently with consistent balances", async () => {
    const ls = await Promise.all(Array.from({ length: 6 }, () => lesson()));
    install();
    const before = await balance();
    const jobs: { lessonId: string; jobId: string }[] = [];
    for (const l of ls) {
      const { jobId } = await queued(l.lessonId, "cc");
      jobs.push({ lessonId: l.lessonId, jobId });
    }
    const claimed = await Promise.all(jobs.map((j) => claim(j.jobId)));
    await Promise.all(claimed.map((c) => worker.runClaimedJob(c)));
    for (const l of ls) expect((await plans(l.lessonId)).length).toBe(1);
    const after = await balance();
    expect(after.availableCredits).toBe(before.availableCredits);
    expect(after.reservedCredits).toBe(before.reservedCredits);
  });

  it("D6: a terminal job frees the lesson slot; a new job succeeds and creates plan version 2", async () => {
    const { lessonId } = await lesson();
    install();
    const first = await runJob(lessonId, "d6a");
    expect(first.job.status).toBe("SUCCEEDED");
    const second = await runJob(lessonId, "d6b");
    expect(second.job.status).toBe("SUCCEEDED");
    expect((await plans(lessonId)).map((p) => p.version)).toEqual([1, 2]);
  });

  it("D5: the success transaction stays inside Prisma's default 5000 ms interactive-transaction timeout", async () => {
    const { lessonId } = await lesson();
    install();
    const { job } = await runJob(lessonId, "d5");
    expect(job.status).toBe("SUCCEEDED");
    const t = timings[timings.length - 1]!;
    // runClaimedJob includes planning (in-process double) plus the transaction, so this is an upper bound for the transaction.
    expect(t.ms).toBeLessThan(5000);
  });
});
