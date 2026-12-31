import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

const holder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("../src/lib/prisma", () => ({
  prisma: new Proxy({}, {
    get: (_t, prop) => {
      if (!holder.client) throw new Error("the service client is not initialised (suite not enabled?)");
      const target = holder.client as Record<string | symbol, unknown>;
      const v = target[prop];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }),
}));

import { projectLiveIntake } from "@ai-course-builder/shared";
import { confirmCanonicalBrief, getCurrentCanonicalBrief } from "../src/modules/canonicalBrief/canonicalBrief.service";
import {
  discardCanonicalDraft,
  getCanonicalBriefVersionDetail,
  getCanonicalBriefVersions,
  hideCanonicalBriefFromHistory,
  saveLearningOutcomes,
} from "../src/modules/canonicalBrief/canonicalBrief.draft";
import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";
import { allocateNextCanonicalVersionNumber } from "../src/modules/canonicalBrief/canonicalBrief.lifecycle";
import { observeQueuedOnCourseLock } from "./courseLockObserver";

/**
 * UX-3C.5CD R5.FIX5.B / R5.FIX5.D REAL-POSTGRES integration tests of "Remove from history" (`historyHiddenAt`). PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or
 * modified.
 *
 * DATABASE GUARD. Opt-in only through SLIDE_PLAN_DB_TEST_URL, validated by `dedicatedPgTestSetup()` (providerSpendDbGuard): the database name must match
 * /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ and contain a disposable word; the ACTUAL connected database is re-verified with current_database() on all three clients. A rejected URL fails
 * visibly and no connection is attempted. Recommended dedicated database: provider_spend_r5_test_history (a fresh database, migrated with ALL 26 migrations, then `npx prisma generate`).
 *
 * DEDICATED DATABASE (R5.FIX5.F, D2). This suite requires its OWN fresh disposable database (name /^provider_spend_r\d+_test_history(_[a-z0-9]+)*$/, e.g. provider_spend_r5_test_history) that no
 * other suite ever uses, and `beforeAll` verifies that it holds no user other than this suite's `r5fix5b-%` users. It is NEVER dropped automatically.
 *
 * RETENTION POLICY (D2). `ProviderExecutionAttempt` is append-only by design (trigger `ProviderExecutionAttempt_no_delete`, and its FKs to job / workspace / user are Restrict). Fixtures that create
 * attempts are therefore COMMITTED AND RETAINED on purpose: their ids are registered in `retained` (never deleted, logged at the end). Every other fixture is removed by exact id, children first;
 * an unexpected cleanup failure is collected and THROWN (not swallowed). The append-only protection is never disabled.
 *
 * FIXTURES. Every suite-created user / workspace / course is registered in `scope` the moment it is created and removed in afterAll (children first; every delete is scoped to this
 * suite's own course ids). Nothing else is touched. Concurrency uses REAL contention (the Course row lock decides the order); where a lock order matters a holder session takes the REAL
 * Course lock helper first and the test observes the queued backend through pg_blocking_pids. Assertions are on persisted rows, never on timing.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5CD R5.FIX5.D", setup);

const LOCK_OBSERVATION_TIMEOUT_MS = INTAKE_TRANSACTION_OPTIONS.timeout - 2_000;
const liveGates: Gate[] = [];
class Gate {
  readonly promise: Promise<void>;
  open!: () => void;
  constructor() {
    this.promise = new Promise<void>((resolve) => {
      this.open = resolve;
    });
    liveGates.push(this);
  }
}
const sleepPoll = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!(await cond())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleepPoll(20);
  }
}
type Failure = { status?: number; errorCode?: string; message?: string };
const settle = <T>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (reason: unknown) => ({ ok: false as const, reason: reason as Failure }));

describe.skipIf(!setup.enabled)("UX-3C.5CD R5.FIX5.D remove canonical Brief versions from history (real Postgres, prepared; not run by the implementer)", () => {
  let admin: PrismaClient;
  let probe: PrismaClient;
  let service: PrismaClient;
  const testClients: PrismaClient[] = [];
  const pending: Promise<unknown>[] = [];
  const scope = { users: [] as string[], workspaces: [] as string[], courses: [] as string[] };
  /** Fixtures that own append-only provider attempts: intentionally never deleted (see the retention policy above). */
  const retained = { users: [] as string[], workspaces: [] as string[], courses: [] as string[] };
  const retainFixture = (fx: { userId: string; wsId: string; courseId: string }) => {
    for (const [from, to, id] of [[scope.users, retained.users, fx.userId], [scope.workspaces, retained.workspaces, fx.wsId], [scope.courses, retained.courses, fx.courseId]] as const) {
      const i = from.indexOf(id);
      if (i >= 0) from.splice(i, 1);
      if (!to.includes(id)) to.push(id);
    }
  };
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    testClients.push(c);
    return c;
  };
  const start = <T>(p: Promise<T>): Promise<T> => {
    pending.push(p.catch(() => undefined));
    return p;
  };
  const waitForBlockedOn = (holderPid: number, what: string) =>
    waitUntil(
      async () => (await probe.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))`)[0]!.n > 0n,
      `a session blocked behind holder ${holderPid} (${what})`,
      LOCK_OBSERVATION_TIMEOUT_MS,
    );

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    const u = new URL(setup.url);
    u.searchParams.set("connection_limit", "8");
    u.searchParams.set("pool_timeout", "30");
    service = new PrismaClient({ datasources: { db: { url: u.toString() } } });
    holder.client = service;
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
    await assertConnectedToExpectedDb(service, setup.dbName);
    // D2: this suite owns its database. Refuse to run in one that holds anybody else's data.
    expect(setup.dbName, "the historyVisibility suite needs its OWN dedicated database").toMatch(/^provider_spend_r\d+_test_history(_[a-z0-9]+)*$/);
    const [{ n }] = await admin.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM "User" WHERE email NOT LIKE 'r5fix5b-%'`;
    expect(Number(n), "the dedicated historyVisibility database contains users that do not belong to this suite").toBe(0);
  });

  afterEach(async () => {
    for (const g of liveGates.splice(0)) g.open();
    await Promise.all(pending.splice(0));
    await Promise.allSettled(testClients.splice(0).map((c) => c.$disconnect()));
  }, 60_000);

  afterAll(async () => {
    const failures: string[] = [];
    const run = async (what: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        failures.push(`${what}: ${(e as Error).message.split("\n")[0]}`);
      }
    };
    const courseIn = { courseId: { in: scope.courses } };
    // Exact-id cleanup of the fixtures that created NO append-only rows. Retained fixtures are never in `scope`.
    await run("creditLedgerEntry", () => admin.creditLedgerEntry.deleteMany({ where: { workspaceId: { in: scope.workspaces } } }));
    await run("briefAnalysisResultCheckpoint", () => admin.briefAnalysisResultCheckpoint.deleteMany({ where: { job: courseIn } }));
    await run("generationJob", () => admin.generationJob.deleteMany({ where: courseIn }));
    await run("generationQuote", () => admin.generationQuote.deleteMany({ where: courseIn }));
    await run("workspaceCreditBalance", () => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: { in: scope.workspaces } } }));
    await run("recommendationDecision", () => admin.recommendationDecision.deleteMany({ where: { canonicalBriefVersion: courseIn } }));
    await run("clarificationQuestion", () => admin.clarificationQuestion.deleteMany({ where: { canonicalBriefVersion: courseIn } }));
    await run("outlineVersion", () => admin.outlineVersion.deleteMany({ where: courseIn }));
    await run("strategyVersion", () => admin.strategyVersion.deleteMany({ where: courseIn }));
    await run("researchRun", () => admin.researchRun.deleteMany({ where: courseIn }));
    await run("canonicalBriefVersion", () => admin.canonicalBriefVersion.deleteMany({ where: courseIn }));
    await run("courseBriefVersion", () => admin.courseBriefVersion.deleteMany({ where: courseIn }));
    await run("course", () => admin.course.deleteMany({ where: { id: { in: scope.courses } } }));
    await run("workspace", () => admin.workspace.deleteMany({ where: { id: { in: scope.workspaces } } }));
    await run("user", () => admin.user.deleteMany({ where: { id: { in: scope.users } } }));
    console.info(`r5fix5 historyVisibility: ${retained.courses.length} fixture course(s) intentionally RETAINED (append-only provider attempts); database ${setup.dbName} is kept for inspection and is never dropped. Retained course ids: ${retained.courses.join(",")}`);
    await Promise.allSettled([...testClients.splice(0), admin, probe, service].map((c) => c.$disconnect()));
    if (failures.length > 0) throw new Error(`r5fix5 cleanup failed unexpectedly: ${failures.join(" | ")}`);
  }, 60_000);

  const CONTENT = (outcomes: string[]) => ({ basics: { title: "T" }, audienceAndGoals: { learningOutcomes: outcomes }, styleAndConstraints: {}, researchAndSources: {} });
  type Spec = { status: "STALE" | "APPROVED" | "WAIVED" | "IN_REVIEW"; discarded?: boolean };
  interface Fx { userId: string; wsId: string; courseId: string; snapId: string; ids: string[] }

  /**
   * A COMPLETED course. `specs[i]` becomes persisted version i + 1. Default = the approved example: v1 superseded, v2 discarded, v3 superseded, v4 confirmed.
   */
  async function createFixture(specs: Spec[] = [{ status: "STALE" }, { status: "STALE", discarded: true }, { status: "STALE" }, { status: "APPROVED" }]): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `r5fix5b-${n}@example.test` } });
    scope.users.push(user.id);
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `r5fix5b-${n}` } });
    scope.workspaces.push(ws.id);
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: "R5FIX5B", language: "en", estimatedLengthHours: 10, destinationPlatform: "udemy", status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    scope.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 25 } });
    const live = projectLiveIntake(course);
    if (!live.ok) throw new Error("fixture: live intake unreadable");
    const snap = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: live.value as unknown as Prisma.InputJsonValue } });
    const ids: string[] = [];
    for (const [i, spec] of specs.entries()) {
      const row = await admin.canonicalBriefVersion.create({
        data: {
          courseId: course.id,
          version: i + 1,
          basisBriefVersionId: snap.id,
          contentJson: CONTENT([`O${i + 1}`]),
          aiAnalysisJson: [],
          status: spec.status,
          confirmedAt: spec.status === "APPROVED" || spec.status === "WAIVED" ? new Date() : null,
          discardedAt: spec.discarded ? new Date() : null,
        },
      });
      ids.push(row.id);
    }
    return { userId: user.id, wsId: ws.id, courseId: course.id, snapId: snap.id, ids };
  }
  const rows = (fx: Fx) => admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } });
  const hide = (fx: Fx, versionId: string) => hideCanonicalBriefFromHistory(fx.wsId, fx.courseId, versionId);
  const visible = async (fx: Fx) => (await getCanonicalBriefVersions(fx.wsId, fx.courseId)).versions.map((v) => ({ v: v.version, n: v.displayNumber, role: v.role }));

  /**
   * NON-EMPTY downstream and financial fixtures that reference `refId` (a canonical version): a quote, a finished job, a RESERVE ledger entry, a PENDING_PUBLICATION brief-analysis
   * checkpoint, a provider execution attempt, and research / strategy / outline rows. An empty table before and after proves nothing, so every "untouched" claim runs against these.
   * (There is no separate StageProgress table: stage progress is the `status` / `approvalStatus` of these rows, which are snapshotted as whole rows.)
   */
  async function seedDownstream(fx: Fx, refId: string, attemptAt: Date | string = new Date()) {
    const quote = await admin.generationQuote.create({ data: { courseId: fx.courseId, workspaceId: fx.wsId, stage: "brief_analysis", estimatedCredits: 10, expiresAt: new Date(Date.now() + 600_000), costDriversJson: { canonicalBriefVersionId: refId } } });
    const job = await admin.generationJob.create({ data: { courseId: fx.courseId, userId: fx.userId, stage: "brief_analysis", status: "FAILED", quoteId: quote.id, idempotencyKey: randomUUID(), inputSnapshot: { canonicalBriefVersionId: refId } } });
    await admin.creditLedgerEntry.create({ data: { workspaceId: fx.wsId, type: "RESERVE", amount: 10, jobId: job.id, quoteId: quote.id } });
    await admin.briefAnalysisResultCheckpoint.create({ data: { jobId: job.id, schemaVersion: 1, state: "PENDING_PUBLICATION", resultJson: {}, actualCreditsUsed: 0, inputSnapshotSha256: "a".repeat(64), resultSha256: "b".repeat(64) } });
    // D1: every period key is derived from the SAME UTC instant as sendAuthorizedAt (the DB constraint requires it); inFlightUntil is derived from it too.
    const authorizedAt = new Date(attemptAt);
    const dayKey = authorizedAt.toISOString().slice(0, 10);
    const monthKey = authorizedAt.toISOString().slice(0, 7);
    retainFixture(fx);
    await admin.providerExecutionAttempt.create({
      data: {
        jobId: job.id, workspaceId: fx.wsId, userId: fx.userId, stage: "brief_analysis", provider: "mock", model: "mock-1", executionMode: "mock",
        sendAuthorizedAt: authorizedAt, inFlightUntil: new Date(authorizedAt.getTime() + 600_000), authorizationFingerprint: "c".repeat(64), pricingSnapshotJson: {},
        estimatedCeilingMicroUsd: 1000n, limitConfigFingerprint: "d".repeat(64), limitConfigJson: {}, globalDayKey: dayKey, userDayKey: dayKey, userMonthKey: monthKey,
      },
    });
    const run = await admin.researchRun.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: refId, version: 1, status: "IN_REVIEW" } });
    const strategy = await admin.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: refId, researchRunId: run.id, version: 1, strategyJson: {}, approvalStatus: "IN_REVIEW" } });
    await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: refId, researchRunId: run.id, strategyVersionId: strategy.id, version: 1, title: "O", status: "IN_REVIEW" } });
    return { quoteId: quote.id, jobId: job.id, researchRunId: run.id };
  }

  /** Exact before/after snapshot of everything the operation must NOT touch (whole rows, not counts). */
  async function untouched(fx: Fx) {
    const canonical = (await rows(fx)).map(({ historyHiddenAt: _omit, ...rest }) => rest);
    const byCourse = { where: { courseId: fx.courseId }, orderBy: { id: "asc" as const } };
    const byJob = { where: { job: { courseId: fx.courseId } }, orderBy: { id: "asc" as const } };
    return {
      canonical,
      decisions: await admin.recommendationDecision.findMany({ where: { canonicalBriefVersion: { courseId: fx.courseId } }, orderBy: { id: "asc" } }),
      questions: await admin.clarificationQuestion.findMany({ where: { canonicalBriefVersion: { courseId: fx.courseId } }, orderBy: { id: "asc" } }),
      jobs: await admin.generationJob.findMany(byCourse),
      quotes: await admin.generationQuote.findMany(byCourse),
      ledger: await admin.creditLedgerEntry.findMany({ where: { workspaceId: fx.wsId }, orderBy: { id: "asc" } }),
      checkpoints: await admin.briefAnalysisResultCheckpoint.findMany(byJob),
      attempts: await admin.providerExecutionAttempt.findMany(byJob),
      balance: await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }),
      research: await admin.researchRun.findMany(byCourse),
      strategy: await admin.strategyVersion.findMany(byCourse),
      outline: await admin.outlineVersion.findMany(byCourse),
      course: await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } }),
    };
  }
  function holdLock(c: PrismaClient, fx: Fx, then?: (tx: Prisma.TransactionClient) => Promise<void>) {
    const locked = new Gate();
    const release = new Gate();
    let resolvePid!: (n: number) => void;
    const pid = new Promise<number>((r) => (resolvePid = r));
    const done = start(
      c.$transaction(
        async (tx) => {
          await lockCourseForWrite(tx, fx.courseId, fx.wsId);
          resolvePid((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
          locked.open();
          await release.promise;
          await then?.(tx);
        },
        { timeout: 60_000, maxWait: 10_000 },
      ),
    );
    return { locked: locked.promise, pid, release: () => release.open(), done };
  }
  const T = 45_000;

  // NOTE: this proves the column shape and the default visibility of rows created AFTER migration 26. It is NOT migration compatibility evidence; that is the separate 25-to-26 procedure.
  it("fresh-database column shape: new rows are VISIBLE (historyHiddenAt NULL) and numbered 1..n by their persisted version", { timeout: T }, async () => {
    const fx = await createFixture();
    expect((await rows(fx)).map((r) => r.historyHiddenAt)).toEqual([null, null, null, null]);
    expect(await visible(fx)).toEqual([
      { v: 4, n: 4, role: "current_confirmed" },
      { v: 3, n: 3, role: "superseded" },
      { v: 2, n: 2, role: "discarded_draft" },
      { v: 1, n: 1, role: "superseded" },
    ]);
    const col = await probe.$queryRaw<{ is_nullable: string; column_default: string | null; data_type: string }[]>`SELECT is_nullable, column_default, data_type FROM information_schema.columns WHERE table_name = 'CanonicalBriefVersion' AND column_name = 'historyHiddenAt'`;
    expect(col).toEqual([{ is_nullable: "YES", column_default: null, data_type: "timestamp without time zone" }]);
  });

  it("removes a discarded version: the row is RETAINED, the visible list renumbers, and nothing else changes (exact before/after snapshot)", { timeout: T }, async () => {
    const fx = await createFixture();
    await seedDownstream(fx, fx.ids[1]!);
    const before = await untouched(fx);
    const r = await hide(fx, fx.ids[1]!);
    expect(r).toMatchObject({ outcome: "hidden", versionId: fx.ids[1] });
    expect(await untouched(fx)).toEqual(before);
    const all = await rows(fx);
    expect(all).toHaveLength(4);
    expect(all.find((x) => x.id === fx.ids[1])!.historyHiddenAt).toBeInstanceOf(Date);
    expect(await visible(fx)).toEqual([
      { v: 4, n: 3, role: "current_confirmed" },
      { v: 3, n: 2, role: "superseded" },
      { v: 1, n: 1, role: "superseded" },
    ]);
    const list = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(list.nextDraftDisplayNumber).toBe(4);
    expect(list.currentConfirmedId).toBe(fx.ids[3]);
  });

  it("removes a superseded version; the confirmed version and its persisted number are unchanged", { timeout: T }, async () => {
    const fx = await createFixture();
    expect((await hide(fx, fx.ids[0]!)).outcome).toBe("hidden");
    expect(await visible(fx)).toEqual([
      { v: 4, n: 3, role: "current_confirmed" },
      { v: 3, n: 2, role: "superseded" },
      { v: 2, n: 1, role: "discarded_draft" },
    ]);
  });

  it("protects the CURRENT CONFIRMED version and the ACTIVE DRAFT (409, nothing written)", { timeout: T }, async () => {
    const fx = await createFixture([{ status: "STALE" }, { status: "APPROVED" }, { status: "IN_REVIEW" }]);
    const before = await rows(fx);
    const confirmed = await settle(hide(fx, fx.ids[1]!));
    const draft = await settle(hide(fx, fx.ids[2]!));
    expect(!confirmed.ok && confirmed.reason).toMatchObject({ status: 409, errorCode: "CANONICAL_HIDE_CURRENT_CONFIRMED" });
    expect(!draft.ok && draft.reason).toMatchObject({ status: 409, errorCode: "CANONICAL_HIDE_ACTIVE_DRAFT" });
    expect(await rows(fx)).toEqual(before);
  });

  it("refuses the undefined 'other' states (older APPROVED / WAIVED, a non-active IN_REVIEW) and a STALE newest version awaiting a re-run (fail closed)", { timeout: T }, async () => {
    const fxA = await createFixture([{ status: "APPROVED" }, { status: "APPROVED" }]); // v1 APPROVED but not the highest: role "other"
    expect(await settle(hide(fxA, fxA.ids[0]!))).toMatchObject({ ok: false, reason: { status: 409, errorCode: "CANONICAL_HIDE_NOT_HISTORICAL" } });
    const fxB = await createFixture([{ status: "STALE" }]); // the only (newest) version is stale: not history
    expect(await settle(hide(fxB, fxB.ids[0]!))).toMatchObject({ ok: false, reason: { status: 409, errorCode: "CANONICAL_HIDE_NOT_HISTORICAL" } });
    expect((await rows(fxA)).concat(await rows(fxB)).every((r) => r.historyHiddenAt === null)).toBe(true);
  });

  it("ownership: another workspace and another course's version id are indistinguishable from a missing id (404); archived courses are refused (409) and stay readable", { timeout: T }, async () => {
    const fx = await createFixture();
    const other = await createFixture();
    expect(await settle(hideCanonicalBriefFromHistory(other.wsId, fx.courseId, fx.ids[0]!))).toMatchObject({ ok: false, reason: { status: 404 } });
    expect(await settle(hideCanonicalBriefFromHistory(fx.wsId, fx.courseId, other.ids[0]!))).toMatchObject({ ok: false, reason: { status: 404 } });
    expect(await settle(hide(fx, "does-not-exist"))).toMatchObject({ ok: false, reason: { status: 404 } });
    await admin.course.update({ where: { id: fx.courseId }, data: { archivedAt: new Date(), status: "ARCHIVED" } });
    expect(await settle(hide(fx, fx.ids[0]!))).toMatchObject({ ok: false, reason: { status: 409, errorCode: "COURSE_ARCHIVED" } });
    expect((await rows(fx)).every((r) => r.historyHiddenAt === null)).toBe(true);
    expect((await getCanonicalBriefVersions(fx.wsId, fx.courseId)).versions).toHaveLength(4);
  });

  it("is IDEMPOTENT: a replay returns already_hidden with the ORIGINAL timestamp and changes nothing", { timeout: T }, async () => {
    const fx = await createFixture();
    const first = await hide(fx, fx.ids[1]!);
    const afterFirst = await rows(fx);
    await sleepPoll(25);
    const second = await hide(fx, fx.ids[1]!);
    expect(second).toEqual({ outcome: "already_hidden", versionId: fx.ids[1], historyHiddenAt: first.historyHiddenAt });
    expect(await rows(fx)).toEqual(afterFirst);
  });

  it("two simultaneous removals of the SAME version: both succeed, exactly one writes, the timestamp is identical", { timeout: T }, async () => {
    const fx = await createFixture();
    const results = await Promise.all([hide(fx, fx.ids[1]!), hide(fx, fx.ids[1]!)].map(settle));
    expect(results.every((r) => r.ok)).toBe(true);
    const outcomes = results.map((r) => (r.ok ? r.value.outcome : "")).sort();
    expect(outcomes).toEqual(["already_hidden", "hidden"]);
    const stamps = new Set(results.map((r) => (r.ok ? r.value.historyHiddenAt : "")));
    expect(stamps.size).toBe(1);
  });

  it("simultaneous removals of DIFFERENT versions: both apply and the numbering is gapless", { timeout: T }, async () => {
    const fx = await createFixture();
    const results = await Promise.all([hide(fx, fx.ids[0]!), hide(fx, fx.ids[2]!)].map(settle));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await visible(fx)).toEqual([
      { v: 4, n: 2, role: "current_confirmed" },
      { v: 2, n: 1, role: "discarded_draft" },
    ]);
  });

  it("a removal queued behind the Course lock holder runs AFTER it (Course-first lock order) and re-reads state: an archive committed by the holder refuses it", { timeout: T }, async () => {
    const fx = await createFixture();
    const h = holdLock(session(), fx, async (tx) => {
      await tx.course.update({ where: { id: fx.courseId }, data: { archivedAt: new Date(), status: "ARCHIVED" } });
    });
    await h.locked;
    const queued = start(settle(hide(fx, fx.ids[1]!)));
    await waitForBlockedOn(await h.pid, "removal behind the Course lock");
    expect((await rows(fx)).every((r) => r.historyHiddenAt === null)).toBe(true); // nothing happened before the lock was granted
    h.release();
    await h.done;
    expect(await queued).toMatchObject({ ok: false, reason: { errorCode: "COURSE_ARCHIVED" } });
  });

  /**
   * Two REAL operations queued behind a held Course lock. R5.FIX5.Q: "queued" is observed as the TRANSITIVE blocking closure rooted at the holder (the second row-lock waiter queues on the
   * FIRST waiter's tuple lock, so pg_blocking_pids(second) = [first], not [holder]; see courseLockObserver.ts), restricted to backends running the Course-lock statement. Both operations are
   * started BEFORE the holder is released; an operation that settles before the observation completes fails it at once (lock_timeout is 3 s, so it was rejected or never queued).
   * On ANY failure the holder is released and both operations are settled before the error (with bounded diagnostics, no credentials, no bind values) is rethrown.
   * `finish()` releases the lock and settles both.
   */
  async function contend(fx: Fx, a: () => Promise<unknown>, b: () => Promise<unknown>) {
    const h = holdLock(session(), fx);
    await h.locked;
    const settledEarly: string[] = [];
    const run = (label: string, op: () => Promise<unknown>) =>
      start(
        settle(op()).then((r) => {
          settledEarly.push(`${label} settled ${r.ok ? "successfully" : `with status=${r.reason.status ?? "-"} errorCode=${r.reason.errorCode ?? "-"}`}`);
          return r;
        }),
      );
    const ra = run("operation A", a);
    const rb = run("operation B", b);
    const holderPid = await h.pid;
    try {
      const queued = await observeQueuedOnCourseLock({
        probe,
        holderPid,
        required: 2,
        what: "both operations queued behind the Course lock",
        timeoutMs: LOCK_OBSERVATION_TIMEOUT_MS,
        earlySettlement: () => settledEarly,
      });
      expect(new Set(queued).size).toBe(2); // two DISTINCT backends, neither of them the holder
      expect(queued).not.toContain(holderPid);
    } catch (e) {
      h.release();
      const [sa, sb] = await Promise.all([ra, rb]);
      await h.done.catch(() => undefined);
      const describeResult = (r: typeof sa) => (r.ok ? "ok" : `status=${r.reason.status ?? "-"} errorCode=${r.reason.errorCode ?? "-"}`);
      throw new Error(`${(e as Error).message}\nafter the holder was released: A=${describeResult(sa)} B=${describeResult(sb)}`);
    }
    return {
      finish: async () => {
        h.release();
        await h.done;
        return [await ra, await rb] as const;
      },
    };
  }

  describe.each(["hide_first", "save_first"] as const)("removal vs a NEW draft (%s)", (order) => {
    it("both orders succeed; the new persisted number is max + 1 over ALL rows (hidden included) and is never reused; removal never bumps a revision, draft creation bumps exactly the confirmed row once", { timeout: T }, async () => {
      const fx = await createFixture();
      const initial = await rows(fx);
      const confirmed = initial[3]!;
      expect(initial.map((r) => r.revision)).toEqual([1, 1, 1, 1]);
      // History visibility is not content: compare rows with ONLY `historyHiddenAt` excluded.
      const sans = (rs: typeof initial) => rs.map(({ historyHiddenAt: _omit, ...rest }) => rest);
      const save = () => saveLearningOutcomes(fx.wsId, fx.courseId, { baseVersionId: confirmed.id, expectedRevision: confirmed.revision, outcomes: ["N1", "N2"] });
      let saved: Awaited<ReturnType<typeof save>>;
      if (order === "hide_first") {
        expect((await hide(fx, fx.ids[1]!)).outcome).toBe("hidden");
        const afterRemoval = await rows(fx);
        expect(afterRemoval.map((r) => r.revision)).toEqual([1, 1, 1, 1]); // removal alone changed NO revision
        expect(sans(afterRemoval)).toEqual(sans(initial)); // ... and no other column of any row
        expect(afterRemoval.filter((r) => r.historyHiddenAt !== null).map((r) => r.id)).toEqual([fx.ids[1]]);
        saved = await save(); // the stale-token guard still accepts the confirmed row's unchanged revision after a removal
      } else {
        saved = await save();
        const afterSave = await rows(fx);
        expect(afterSave.map((r) => r.revision)).toEqual([1, 1, 1, 2, 1]);
        expect((await hide(fx, fx.ids[1]!)).outcome).toBe("hidden");
        const afterRemoval = await rows(fx);
        expect(afterRemoval.map((r) => r.revision)).toEqual([1, 1, 1, 2, 1]); // removal after the draft bumped nothing further
        expect(sans(afterRemoval)).toEqual(sans(afterSave));
        expect(afterRemoval.filter((r) => r.historyHiddenAt !== null).map((r) => r.id)).toEqual([fx.ids[1]]);
      }
      expect(saved.outcome).toBe("created_draft");
      const all = await rows(fx);
      expect(all.map((r) => r.version)).toEqual([1, 2, 3, 4, 5]); // MAX(version) + 1 over ALL rows, hidden included
      // The existing contract (canonicalBrief.draft.ts, "The draft slot changed"): creating a draft from the confirmed row advances ONLY that row's revision, once (1 -> 2), so a stale first-save
      // request can never create a second or resurrected draft; the new draft starts at revision 1; every other row is untouched.
      expect(all.map((r) => r.revision)).toEqual([1, 1, 1, confirmed.revision + 1, 1]);
      expect(all[4]).toMatchObject({ status: "IN_REVIEW", discardedAt: null, historyHiddenAt: null });
      expect(all[3]).toMatchObject({ id: confirmed.id, status: "APPROVED", historyHiddenAt: null });
      expect(await settle(save())).toMatchObject({ ok: false, reason: { status: 409 } }); // a repeated first save is refused (CANONICAL_DRAFT_EXISTS, 409): no second draft is ever created
      expect((await rows(fx)).map((r) => r.version)).toEqual([1, 2, 3, 4, 5]);
      expect(await visible(fx)).toEqual([
        { v: 5, n: 4, role: "active_draft" },
        { v: 4, n: 3, role: "current_confirmed" },
        { v: 3, n: 2, role: "superseded" },
        { v: 1, n: 1, role: "superseded" },
      ]);
      expect((await getCanonicalBriefVersions(fx.wsId, fx.courseId)).nextDraftDisplayNumber).toBe(5);
    });
  });

  it("removal vs a NEW draft, CONTENDED: both are observed queued on the Course lock, NOTHING is applied before release, then both succeed consistently", { timeout: T }, async () => {
    const fx = await createFixture();
    const confirmed = (await rows(fx))[3]!;
    const c = await contend(
      fx,
      () => hide(fx, fx.ids[1]!),
      () => saveLearningOutcomes(fx.wsId, fx.courseId, { baseVersionId: confirmed.id, expectedRevision: confirmed.revision, outcomes: ["N1"] }),
    );
    const mid = await rows(fx);
    expect(mid).toHaveLength(4);
    expect(mid.every((r) => r.historyHiddenAt === null)).toBe(true);
    expect(mid.map((r) => r.revision)).toEqual([1, 1, 1, 1]); // no revision moved while the holder owns the lock
    const [a, b] = await c.finish();
    expect([a.ok, b.ok]).toEqual([true, true]);
    const end = await rows(fx);
    expect(end.map((r) => r.version)).toEqual([1, 2, 3, 4, 5]);
    expect(end.map((r) => r.revision)).toEqual([1, 1, 1, 2, 1]); // whatever the order: only the confirmed row advanced, once; removal bumped nothing
    expect(end.filter((r) => r.historyHiddenAt !== null).map((r) => r.id)).toEqual([fx.ids[1]]);
    expect((await visible(fx)).map((v) => v.n)).toEqual([4, 3, 2, 1]);
  });

  it("non-reuse: hiding the HIGHEST eligible persisted version does not let the allocator hand its number out again", { timeout: T }, async () => {
    const fx = await createFixture([{ status: "APPROVED" }, { status: "STALE", discarded: true }]);
    await hide(fx, fx.ids[1]!);
    const next = await service.$transaction((tx) => allocateNextCanonicalVersionNumber(tx, fx.courseId));
    expect(next).toBe(3);
  });

  describe.each(["hide_first", "discard_first"] as const)("removal vs DISCARD of the active draft (%s)", (order) => {
    it("hiding the ACTIVE draft is refused until it is discarded; a discarded draft may then be removed", { timeout: T }, async () => {
      const fx = await createFixture([{ status: "STALE" }, { status: "APPROVED" }, { status: "IN_REVIEW" }]);
      const draft = (await rows(fx))[2]!;
      const discard = () => discardCanonicalDraft(fx.wsId, fx.courseId, draft.id, { expectedRevision: draft.revision });
      if (order === "hide_first") {
        expect(await settle(hide(fx, draft.id))).toMatchObject({ ok: false, reason: { status: 409, errorCode: "CANONICAL_HIDE_ACTIVE_DRAFT" } });
        await discard();
      } else {
        await discard();
      }
      expect((await hide(fx, draft.id)).outcome).toBe("hidden");
      expect(await visible(fx)).toEqual([
        { v: 2, n: 2, role: "current_confirmed" },
        { v: 1, n: 1, role: "superseded" },
      ]);
    });
  });

  it("removal vs DISCARD, CONTENDED: both queued on the Course lock; whichever runs first, the end state is consistent (never a hidden ACTIVE draft)", { timeout: T }, async () => {
    const fx = await createFixture([{ status: "STALE" }, { status: "APPROVED" }, { status: "IN_REVIEW" }]);
    const draft = (await rows(fx))[2]!;
    const c = await contend(
      fx,
      () => hide(fx, draft.id),
      () => discardCanonicalDraft(fx.wsId, fx.courseId, draft.id, { expectedRevision: draft.revision }),
    );
    expect((await rows(fx))[2]!.status).toBe("IN_REVIEW"); // nothing applied while the holder owns the lock
    const [h, d] = await c.finish();
    expect(d.ok).toBe(true);
    const row = (await rows(fx))[2]!;
    expect(row.discardedAt).not.toBeNull();
    if (h.ok) expect(row.historyHiddenAt).not.toBeNull(); // discard won the lock first, then the discarded draft was removed
    else {
      expect(h.reason).toMatchObject({ status: 409, errorCode: "CANONICAL_HIDE_ACTIVE_DRAFT" }); // removal won the lock first and was refused
      expect(row.historyHiddenAt).toBeNull();
    }
  });

  describe.each(["hide_first", "confirm_first"] as const)("removal vs CONFIRMATION of a newer draft (%s)", (order) => {
    it("the confirmed row is never hidden; the former confirmed row becomes removable only AFTER it is superseded", { timeout: T }, async () => {
      const fx = await createFixture([{ status: "STALE" }, { status: "APPROVED" }, { status: "IN_REVIEW" }]);
      const draft = (await rows(fx))[2]!;
      const confirm = () => confirmCanonicalBrief(fx.wsId, fx.courseId, draft.id, { expectedRevision: draft.revision });
      if (order === "hide_first") {
        expect(await settle(hide(fx, fx.ids[1]!))).toMatchObject({ ok: false, reason: { status: 409, errorCode: "CANONICAL_HIDE_CURRENT_CONFIRMED" } });
        await confirm();
      } else {
        await confirm();
      }
      expect((await hide(fx, fx.ids[1]!)).outcome).toBe("hidden");
      const all = await rows(fx);
      expect(all[2]!.status).toBe("APPROVED");
      expect(all[2]!.historyHiddenAt).toBeNull();
      expect(all[1]!.status).toBe("STALE");
      expect(await visible(fx)).toEqual([
        { v: 3, n: 2, role: "current_confirmed" },
        { v: 1, n: 1, role: "superseded" },
      ]);
    });
  });

  it("removal vs CONFIRMATION, CONTENDED: both queued on the Course lock; either order is consistent and the new confirmed version is never hidden", { timeout: T }, async () => {
    const fx = await createFixture([{ status: "STALE" }, { status: "APPROVED" }, { status: "IN_REVIEW" }]);
    const draft = (await rows(fx))[2]!;
    const c = await contend(
      fx,
      () => hide(fx, fx.ids[1]!),
      () => confirmCanonicalBrief(fx.wsId, fx.courseId, draft.id, { expectedRevision: draft.revision }),
    );
    const mid = await rows(fx);
    expect(mid.map((r) => r.status)).toEqual(["STALE", "APPROVED", "IN_REVIEW"]); // nothing applied while the holder owns the lock
    expect(mid.every((r) => r.historyHiddenAt === null)).toBe(true);
    const [h, conf] = await c.finish();
    expect(conf.ok).toBe(true);
    const all = await rows(fx);
    expect(all[2]!.status).toBe("APPROVED");
    expect(all[2]!.historyHiddenAt).toBeNull();
    if (h.ok) expect(all[1]!.historyHiddenAt).not.toBeNull();
    else {
      expect(h.reason).toMatchObject({ status: 409, errorCode: "CANONICAL_HIDE_CURRENT_CONFIRMED" });
      expect(all[1]!.historyHiddenAt).toBeNull();
    }
  });

  it("P1-2 regression (exact sequence): V2 confirmed, V3 then V4 published; hiding stale V3 is REFUSED, so discarding V4 cannot make a hidden version the served current brief", { timeout: T }, async () => {
    const fx = await createFixture([{ status: "STALE" }, { status: "APPROVED" }, { status: "STALE" }, { status: "IN_REVIEW" }]);
    expect(await settle(hide(fx, fx.ids[2]!))).toMatchObject({ ok: false, reason: { status: 409, errorCode: "CANONICAL_HIDE_NOT_HISTORICAL" } });
    const v4 = (await rows(fx))[3]!;
    await discardCanonicalDraft(fx.wsId, fx.courseId, v4.id, { expectedRevision: v4.revision });
    const current = await getCurrentCanonicalBrief(fx.wsId, fx.courseId);
    expect(current!.id).toBe(fx.ids[2]); // existing current-brief semantics unchanged: the newest non-discarded row
    expect((await rows(fx))[2]!.historyHiddenAt).toBeNull();
    const list = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(list.versions.find((v) => v.id === fx.ids[2])).toMatchObject({ displayNumber: 3, canRemoveFromHistory: false });
    // the discarded V4 and the superseded V1 (below the confirmed V2) remain removable
    expect((await hide(fx, fx.ids[3]!)).outcome).toBe("hidden");
    expect((await hide(fx, fx.ids[0]!)).outcome).toBe("hidden");
  });

  it("no confirmed version: a non-discarded stale version is refused, a discarded one is removable", { timeout: T }, async () => {
    const fx = await createFixture([{ status: "STALE" }, { status: "STALE", discarded: true }]);
    expect(await settle(hide(fx, fx.ids[0]!))).toMatchObject({ ok: false, reason: { status: 409, errorCode: "CANONICAL_HIDE_NOT_HISTORICAL" } });
    expect((await hide(fx, fx.ids[1]!)).outcome).toBe("hidden");
  });

  it("server-computed canRemoveFromHistory: true only for superseded-below-confirmed and discarded rows; false for confirmed, active draft, above-boundary and every row of an archived course", { timeout: T }, async () => {
    const fx = await createFixture([{ status: "STALE" }, { status: "STALE", discarded: true }, { status: "APPROVED" }, { status: "STALE" }, { status: "IN_REVIEW" }]);
    const flags = async () => Object.fromEntries((await getCanonicalBriefVersions(fx.wsId, fx.courseId)).versions.map((v) => [v.version, v.canRemoveFromHistory]));
    expect(await flags()).toEqual({ 1: true, 2: true, 3: false, 4: false, 5: false });
    // the flag is the SAME rule the mutation applies: every true is accepted, every false is refused
    expect(await settle(hide(fx, fx.ids[3]!))).toMatchObject({ ok: false, reason: { status: 409 } });
    await admin.course.update({ where: { id: fx.courseId }, data: { archivedAt: new Date(), status: "ARCHIVED" } });
    expect(await flags()).toEqual({ 1: false, 2: false, 3: false, 4: false, 5: false });
  });

  it("historyToken: identical on every page and on repeated reads; changes after a removal; changes when a removal and a creation leave the visible COUNT unchanged", { timeout: T }, async () => {
    const fx = await createFixture();
    const t0 = (await getCanonicalBriefVersions(fx.wsId, fx.courseId)).historyToken;
    expect((await getCanonicalBriefVersions(fx.wsId, fx.courseId)).historyToken).toBe(t0);
    expect((await getCanonicalBriefVersions(fx.wsId, fx.courseId, { before: 3 })).historyToken).toBe(t0); // independent of page boundaries
    const confirmed = (await rows(fx))[3]!;
    await hide(fx, fx.ids[1]!);
    await saveLearningOutcomes(fx.wsId, fx.courseId, { baseVersionId: confirmed.id, expectedRevision: confirmed.revision, outcomes: ["N1"] });
    const after = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(after.nextDraftDisplayNumber).toBe(5); // 4 visible rows again: one removed, one created
    expect(after.historyToken).not.toBe(t0);
  });

  it("paged history: display numbers are the same on every page and independent of the page loaded; the cursor is the IMMUTABLE persisted version; hidden rows are removed BEFORE the page limit", { timeout: 120_000 }, async () => {
    const specs: Spec[] = Array.from({ length: 119 }, () => ({ status: "STALE" as const }));
    specs.push({ status: "APPROVED" });
    const fx = await createFixture(specs); // v1..v119 superseded, v120 confirmed
    await hide(fx, fx.ids[4]!); // v5
    await hide(fx, fx.ids[9]!); // v10
    const first = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(first.truncated).toBe(true);
    expect(first.versions).toHaveLength(50);
    expect(first.versions[0]).toMatchObject({ version: 120, displayNumber: 118 });
    expect(first.nextBefore).toBe(first.versions[49]!.version);
    const second = await getCanonicalBriefVersions(fx.wsId, fx.courseId, { before: first.nextBefore! });
    const third = await getCanonicalBriefVersions(fx.wsId, fx.courseId, { before: second.nextBefore! });
    const merged = [...first.versions, ...second.versions, ...third.versions];
    expect(new Set(merged.map((v) => v.id)).size).toBe(118); // no duplicates, no hidden rows
    expect(merged.some((v) => v.version === 5 || v.version === 10)).toBe(false);
    expect(merged.map((v) => v.displayNumber)).toEqual(Array.from({ length: 118 }, (_, i) => 118 - i)); // gapless 118..1 across all pages
    expect(merged.map((v) => v.version)).toEqual([...merged.map((v) => v.version)].sort((a, b) => b - a));
    expect(third.truncated).toBe(false);
    expect(first.nextDraftDisplayNumber).toBe(119);
    expect(new Set([first.historyToken, second.historyToken, third.historyToken]).size).toBe(1); // one fingerprint for every page of one snapshot
    expect(merged.filter((v) => v.canRemoveFromHistory).map((v) => v.version)).toEqual(merged.filter((v) => v.version < 120).map((v) => v.version)); // authoritative on EVERY page
  });

  // SEQUENTIAL behaviour only: this is NOT a snapshot-isolation proof (a deterministic one would need a production test hook, which is deliberately not added).
  it("page reads taken AFTER a committed removal use the new numbering (sequential, not a snapshot proof)", { timeout: T }, async () => {
    const fx = await createFixture();
    const before = await getCanonicalBriefVersions(fx.wsId, fx.courseId, { before: 4 });
    await hide(fx, fx.ids[1]!);
    const after = await getCanonicalBriefVersions(fx.wsId, fx.courseId, { before: 4 });
    expect(before.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(after.versions.map((v) => [v.version, v.displayNumber])).toEqual([[3, 2], [1, 1]]);
  });

  // A CONCURRENCY PROBE (not a deterministic interleaving): lists are read while removals commit. Each response must be internally consistent, which only holds if all of its parts come from one snapshot.
  it("concurrent removals never produce an internally inconsistent history response (ranks, count and token from one snapshot)", { timeout: 90_000 }, async () => {
    const specs: Spec[] = Array.from({ length: 30 }, () => ({ status: "STALE" as const }));
    specs.push({ status: "APPROVED" });
    const fx = await createFixture(specs);
    const reads: Awaited<ReturnType<typeof getCanonicalBriefVersions>>[] = [];
    const hiding = (async () => {
      for (let i = 0; i < 12; i += 1) await hide(fx, fx.ids[i]!);
    })();
    const reading = (async () => {
      for (let i = 0; i < 24; i += 1) reads.push(await getCanonicalBriefVersions(fx.wsId, fx.courseId));
    })();
    await Promise.all([start(hiding), start(reading)]);
    for (const r of reads) {
      const numbers = r.versions.map((v) => v.displayNumber);
      expect(numbers).toEqual(Array.from({ length: numbers.length }, (_, i) => numbers[0]! - i)); // gapless and descending
      expect(numbers[0]).toBe(r.nextDraftDisplayNumber - 1); // the count and the ranks agree
      expect(r.versions[0]!.canRemoveFromHistory).toBe(false); // the confirmed version
    }
  });

  it("a removed version stays resolvable internally (FKs, decisions, provenance JSON untouched) but its user-facing detail is a coded 404", { timeout: T }, async () => {
    const fx = await createFixture();
    await admin.recommendationDecision.create({ data: { canonicalBriefVersionId: fx.ids[1]!, recommendationKey: "k1", action: "PENDING" } });
    await admin.canonicalBriefVersion.update({ where: { id: fx.ids[3]! }, data: { seedProvenanceJson: { source: "analysis", predecessor: { id: fx.ids[1], version: 2 } } as unknown as Prisma.InputJsonValue } });
    const provenanceBefore = (await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: fx.ids[3]! } })).seedProvenanceJson;
    await hide(fx, fx.ids[1]!);
    expect(await admin.recommendationDecision.count({ where: { canonicalBriefVersionId: fx.ids[1]! } })).toBe(1);
    expect((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: fx.ids[3]! } })).seedProvenanceJson).toEqual(provenanceBefore);
    expect(await admin.canonicalBriefVersion.findUnique({ where: { id: fx.ids[1]! } })).not.toBeNull();
    const detail = await settle(getCanonicalBriefVersionDetail(fx.wsId, fx.courseId, fx.ids[1]!));
    expect(!detail.ok && detail.reason).toMatchObject({ status: 404, errorCode: "CANONICAL_VERSION_REMOVED_FROM_HISTORY" });
    expect((await getCanonicalBriefVersionDetail(fx.wsId, fx.courseId, fx.ids[2]!)).version).toBe(3);
  });

  it("downstream dependency state is unchanged: research, strategy and outline rows (whole rows) that reference a removed version keep their foreign keys and statuses", { timeout: T }, async () => {
    const fx = await createFixture();
    const seeded = await seedDownstream(fx, fx.ids[2]!);
    const before = await untouched(fx);
    expect(before.research).toHaveLength(1); // non-empty on purpose
    expect(before.strategy).toHaveLength(1);
    expect(before.outline).toHaveLength(1);
    await hide(fx, fx.ids[2]!);
    expect(await untouched(fx)).toEqual(before);
    expect((await admin.researchRun.findUniqueOrThrow({ where: { id: seeded.researchRunId } })).canonicalBriefVersionId).toBe(fx.ids[2]);
  });

  it("financial and checkpoint rows are byte-identical after removal: jobs, quotes, ledger, checkpoints, provider attempts, available and reserved credits", { timeout: T }, async () => {
    const fx = await createFixture();
    await seedDownstream(fx, fx.ids[1]!);
    const before = await untouched(fx);
    expect([before.jobs.length, before.quotes.length, before.ledger.length, before.checkpoints.length, before.attempts.length]).toEqual([1, 1, 1, 1, 1]); // non-empty on purpose
    await hide(fx, fx.ids[1]!);
    const after = await untouched(fx);
    expect(after.jobs).toEqual(before.jobs);
    expect(after.quotes).toEqual(before.quotes);
    expect(after.ledger).toEqual(before.ledger);
    expect(after.checkpoints).toEqual(before.checkpoints);
    expect(after.attempts).toEqual(before.attempts);
    expect(after.balance).toEqual(before.balance);
    expect([after.balance.availableCredits, after.balance.reservedCredits]).toEqual([1000, 25]);
  });

  it("removal does not interact with an active analysis job: it neither waits for nor changes it", { timeout: T }, async () => {
    const fx = await createFixture();
    const quote = await admin.generationQuote.create({ data: { courseId: fx.courseId, workspaceId: fx.wsId, stage: "brief_analysis", estimatedCredits: 10, expiresAt: new Date(Date.now() + 600_000), costDriversJson: {} } });
    const job = await admin.generationJob.create({ data: { courseId: fx.courseId, userId: fx.userId, stage: "brief_analysis", status: "RUNNING", quoteId: quote.id, idempotencyKey: randomUUID(), inputSnapshot: {} } });
    expect((await hide(fx, fx.ids[1]!)).outcome).toBe("hidden");
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("RUNNING");
  });

  // ---- R5.FIX5.F ------------------------------------------------------------------------------------------------------------------------------------------------------------------

  it("D3: a CONFIRMED version more than 50 visible versions below the newest is pinned into the first response (supplemental) and reappears at its natural position, with no duplicate, gap or rank error", { timeout: 120_000 }, async () => {
    // v1..v59 superseded, v60 confirmed, v61..v110 newer STALE rows above the boundary (110 persisted versions; the confirmed row is 51 visible rows below the newest)
    const specs: Spec[] = [...Array.from({ length: 59 }, () => ({ status: "STALE" as const })), { status: "APPROVED" as const }, ...Array.from({ length: 50 }, () => ({ status: "STALE" as const }))];
    const fx = await createFixture(specs);
    const first = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    const confirmedId = fx.ids[59]!;
    expect(first.truncated).toBe(true);
    expect(first.versions).toHaveLength(51); // 50 natural rows + the pinned confirmed row
    expect(first.versions[50]).toMatchObject({ id: confirmedId, version: 60, role: "current_confirmed" });
    expect(first.supplementalVersionIds).toEqual([confirmedId]);
    expect(first.nextBefore).toBe(first.versions[49]!.version); // the cursor is the last NATURAL row (v61), never the pinned row
    const seen = [...first.versions];
    let cursor: number | null = first.nextBefore;
    let pages = 0;
    while (cursor !== null) {
      const page = await getCanonicalBriefVersions(fx.wsId, fx.courseId, { before: cursor });
      expect(page.historyToken).toBe(first.historyToken);
      expect(page.supplementalVersionIds).toEqual([]); // supplemental rows exist on the FIRST page only
      seen.push(...page.versions);
      cursor = page.nextBefore;
      if (++pages > 5) throw new Error("pagination did not terminate");
    }
    const byId = new Map<string, (typeof seen)[number]>();
    for (const v of seen) {
      const prior = byId.get(v.id);
      if (prior) expect(v, "a repeated row must carry identical facts").toMatchObject({ id: prior.id, version: prior.version, displayNumber: prior.displayNumber, role: prior.role, status: prior.status, canRemoveFromHistory: prior.canRemoveFromHistory });
      byId.set(v.id, v);
    }
    const merged = [...byId.values()].sort((a, b) => b.version - a.version);
    expect(merged).toHaveLength(110);
    expect(merged.map((v) => v.displayNumber)).toEqual(Array.from({ length: 110 }, (_, i) => 110 - i)); // gapless 110..1
    expect(seen.length - merged.length).toBe(1); // exactly one repeat: the pinned confirmed row
  });

  it("D3: confirmed AND active draft below the window are both supplemental; later pages repeat each at its natural position with identical metadata", { timeout: 120_000 }, async () => {
    const specs: Spec[] = [{ status: "STALE" }, { status: "APPROVED" }, { status: "IN_REVIEW" }, ...Array.from({ length: 55 }, () => ({ status: "STALE" as const }))];
    const fx = await createFixture(specs);
    const first = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(new Set(first.supplementalVersionIds)).toEqual(new Set([fx.ids[1]!, fx.ids[2]!].filter((id) => first.versions.some((v) => v.id === id) && first.versions.findIndex((v) => v.id === id) >= 50)));
    for (const id of first.supplementalVersionIds) expect(first.versions.filter((v) => v.id === id)).toHaveLength(1);
    const second = await getCanonicalBriefVersions(fx.wsId, fx.courseId, { before: first.nextBefore! });
    for (const id of first.supplementalVersionIds) {
      const pinned = first.versions.find((v) => v.id === id)!;
      const natural = second.versions.find((v) => v.id === id)!;
      expect(natural).toBeDefined();
      expect(natural).toMatchObject({ version: pinned.version, displayNumber: pinned.displayNumber, role: pinned.role, status: pinned.status, canRemoveFromHistory: pinned.canRemoveFromHistory });
    }
  });

  it("D3: a removal committed between two page reads changes the token, so the older page is detectably from another snapshot", { timeout: T }, async () => {
    const specs: Spec[] = Array.from({ length: 59 }, () => ({ status: "STALE" as const }));
    specs.push({ status: "APPROVED" });
    const fx = await createFixture(specs);
    const first = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    await hide(fx, fx.ids[0]!);
    const older = await getCanonicalBriefVersions(fx.wsId, fx.courseId, { before: 20 });
    expect(older.historyToken).not.toBe(first.historyToken);
  });

  it("D7: archiving the course changes historyToken and every canRemoveFromHistory flag (same snapshot), so an older page from before the archive is incompatible", { timeout: T }, async () => {
    const fx = await createFixture();
    const before = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(before.versions.some((v) => v.canRemoveFromHistory)).toBe(true);
    await admin.course.update({ where: { id: fx.courseId }, data: { status: "ARCHIVED", archivedAt: new Date() } });
    const after = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(after.historyToken).not.toBe(before.historyToken);
    expect(after.versions.every((v) => v.canRemoveFromHistory === false)).toBe(true);
    expect(after.versions.map((v) => v.id)).toEqual(before.versions.map((v) => v.id)); // readable, unchanged
  });

  it("D1: period keys follow the UTC instant of sendAuthorizedAt, including the 23:59:59.999Z / 00:00:00.000Z day, month and year boundaries (the DB constraint is the proof)", { timeout: T }, async () => {
    for (const at of ["2026-12-31T23:59:59.999Z", "2027-01-01T00:00:00.000Z", "2026-12-20T00:00:00.000Z"]) {
      const fx = await createFixture();
      await seedDownstream(fx, fx.ids[3]!, at);
      const [attempt] = await admin.providerExecutionAttempt.findMany({ where: { workspaceId: fx.wsId } });
      expect(attempt!.sendAuthorizedAt.toISOString()).toBe(at);
      expect(attempt!.globalDayKey).toBe(at.slice(0, 10));
      expect(attempt!.userDayKey).toBe(at.slice(0, 10));
      expect(attempt!.userMonthKey).toBe(at.slice(0, 7));
      expect(attempt!.inFlightUntil.getTime()).toBeGreaterThan(attempt!.sendAuthorizedAt.getTime());
    }
  });
});
