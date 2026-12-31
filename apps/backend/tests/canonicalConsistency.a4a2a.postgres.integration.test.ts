import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

// The services under test import the `prisma` singleton. This suite points that singleton at ONE multi-connection client created in beforeAll (several
// concurrent service calls need several PostgreSQL sessions); every other session below is a single-connection client.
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

import { approveStrategyVersion, waiveStrategyVersion } from "../src/modules/strategy/strategy.service";
import { addOutlineModule, approveOutlineVersion, restoreOutlineVersion, waiveOutlineVersion } from "../src/modules/outline/outline.service";
import { createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";

/**
 * UX-3C.5A.4A.2a REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/
 * with the full migration history applied; the actual database name is verified after connecting. Fixtures are COMMITTED and removed by exact scope in afterAll.
 *
 * SYNCHRONIZATION: deterministic only. A "holder" transaction takes the REAL Course lock helper and pauses on a gate; "the service call is blocked on that lock" is
 * OBSERVED through pg_stat_activity on an independent probe session; polling observes, it never proves ordering. The only intrinsic wait is the 3 s lock_timeout test,
 * which is the feature under test.
 *
 * What these prove against real locks (the fake DB cannot): approve/waive/fork/restore/job creation serialize behind the Course row lock; the state they act on is
 * RE-READ after the lock is granted; concurrent drafts never duplicate or collide on version numbers; mixed approve + job-creation workloads do not deadlock.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4A.2a", setup);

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
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleepPoll(20);
  }
}
async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
const settle = <T>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (reason: unknown) => ({ ok: false as const, reason: reason as { status?: number; errorCode?: string; message?: string } }));

describe.skipIf(!setup.enabled)("UX-3C.5A.4A.2a Course-first locking (real Postgres, prepared; not run by the implementer)", () => {
  let admin: PrismaClient;
  let probe: PrismaClient;
  let service: PrismaClient;
  const testClients: PrismaClient[] = [];
  const pending: Promise<unknown>[] = [];
  const scope = { users: [] as string[], workspaces: [] as string[], courses: [] as string[] };

  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    testClients.push(c);
    return c;
  };
  /** Waits until SOME backend of the service client waits on a lock held by the holder session (observed on the probe, never assumed). */
  const waitForBlockedOn = (holderPid: number, what: string) =>
    waitUntil(
      async () => (await probe.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))`)[0]!.n > 0n,
      `a session blocked behind holder ${holderPid} (${what})`,
      LOCK_OBSERVATION_TIMEOUT_MS,
    );
  const start = <T>(p: Promise<T>): Promise<T> => {
    pending.push(p.catch(() => undefined));
    return p;
  };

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
  });

  afterEach(async () => {
    for (const g of liveGates.splice(0)) g.open();
    await withTimeout(Promise.all(pending.splice(0)), 30_000, "started operations to settle");
    await Promise.allSettled(testClients.splice(0).map((c) => withTimeout(c.$disconnect(), 10_000, "client disconnect")));
  }, 60_000);

  afterAll(async () => {
    const run = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        console.error("a4a2a cleanup:", (e as Error).message.split("\n")[0]);
      }
    };
    const courseIn = { courseId: { in: scope.courses } };
    await run(() => admin.creditLedgerEntry.deleteMany({ where: { workspaceId: { in: scope.workspaces } } }));
    await run(() => admin.generationJob.deleteMany({ where: courseIn }));
    await run(() => admin.generationQuote.deleteMany({ where: courseIn }));
    await run(() => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: { in: scope.workspaces } } }));
    await run(() => admin.course.updateMany({ where: { id: { in: scope.courses } }, data: { approvedStrategyVersionId: null, approvedOutlineVersionId: null } }));
    await run(() => admin.approval.deleteMany({ where: { userId: { in: scope.users } } }));
    await run(() => admin.module.deleteMany({ where: courseIn }));
    await run(() => admin.outlineVersion.deleteMany({ where: courseIn }));
    await run(() => admin.strategyVersion.updateMany({ where: courseIn, data: { selectedOptionId: null } }));
    await run(() => admin.strategyOption.deleteMany({ where: { strategyVersion: courseIn } }));
    await run(() => admin.strategyVersion.deleteMany({ where: courseIn }));
    await run(() => admin.canonicalBriefVersion.deleteMany({ where: courseIn }));
    await run(() => admin.courseBriefVersion.deleteMany({ where: courseIn }));
    await run(() => admin.course.deleteMany({ where: { id: { in: scope.courses } } }));
    await run(() => admin.workspace.deleteMany({ where: { id: { in: scope.workspaces } } }));
    await run(() => admin.user.deleteMany({ where: { id: { in: scope.users } } }));
    await Promise.allSettled([...testClients.splice(0), admin, probe, service].map((c) => c.$disconnect()));
  }, 60_000);

  interface Fx { userId: string; wsId: string; courseId: string; snapId: string; canonicalId: string }
  async function createFixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `a4a2a-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `a4a2a-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: "A4A2a", status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    scope.users.push(user.id);
    scope.workspaces.push(ws.id);
    scope.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    const snap = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: { basics: { title: "A4A2a" } } } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: snap.id, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, snapId: snap.id, canonicalId: canonical.id };
  }
  async function addCanonical(fx: Fx, version: number, status: "APPROVED" | "STALE" = "APPROVED") {
    return admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version, basisBriefVersionId: fx.snapId, contentJson: {}, status, confirmedAt: new Date() } });
  }
  async function addStrategy(fx: Fx, o: { version?: number; status?: "IN_REVIEW" | "APPROVED" | "STALE" } = {}) {
    const v = await admin.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, version: o.version ?? 1, strategyJson: {}, approvalStatus: o.status ?? "IN_REVIEW" } });
    const opt = await admin.strategyOption.create({ data: { strategyVersionId: v.id, label: "A", generatedContentJson: {} } });
    return admin.strategyVersion.update({ where: { id: v.id }, data: { selectedOptionId: opt.id } });
  }
  async function addOutline(fx: Fx, o: { version: number; status: "IN_REVIEW" | "APPROVED" | "STALE"; canonicalId?: string }) {
    return admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: o.canonicalId ?? fx.canonicalId, version: o.version, title: "T", status: o.status } });
  }

  /** A transaction on its OWN single-connection session that takes the REAL Course lock helper and keeps it until release() (running `then` first, in the same transaction). */
  function holdLock(c: PrismaClient, fx: Fx, then?: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<void>, timeoutMs = 60_000) {
    const locked = new Gate();
    const release = new Gate();
    let resolvePid!: (n: number) => void;
    const pid = new Promise<number>((r) => (resolvePid = r));
    const done = start(
      c.$transaction(
        async (tx) => {
          await lockCourseForWrite(tx, fx.courseId, fx.wsId);
          resolvePid((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid); // captured INSIDE the transaction: the single-connection session is busy afterwards
          locked.open();
          await release.promise;
          await then?.(tx);
        },
        { timeout: timeoutMs, maxWait: 10_000 },
      ),
    );
    return { locked: locked.promise, pid, release: () => release.open(), done };
  }

  const T = 45_000;

  it("approveStrategyVersion blocks behind a Course-lock holder (observed in pg_stat_activity) and then completes", { timeout: T }, async () => {
    const fx = await createFixture();
    const s = await addStrategy(fx);
    const hc = session();
    const h = holdLock(hc, fx);
    await h.locked;
    const op = start(approveStrategyVersion(fx.wsId, fx.courseId, s.id));
    await waitForBlockedOn(await h.pid, "approve");
    expect((await admin.strategyVersion.findUniqueOrThrow({ where: { id: s.id } })).approvalStatus).toBe("IN_REVIEW");
    h.release();
    await h.done;
    await op;
    const row = await admin.strategyVersion.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.approvalStatus).toBe("APPROVED");
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).approvedStrategyVersionId).toBe(s.id);
  });

  it("approve re-reads AFTER the lock: a holder that marks the version STALE before releasing makes the waiting approve fail with 409 and no pointer write", { timeout: T }, async () => {
    const fx = await createFixture();
    const s = await addStrategy(fx);
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await tx.strategyVersion.update({ where: { id: s.id }, data: { approvalStatus: "STALE" } })));
    await h.locked;
    const op = start(settle(approveStrategyVersion(fx.wsId, fx.courseId, s.id)));
    await waitForBlockedOn(await h.pid, "approve after stale");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.status).toBe(409);
    expect((await admin.strategyVersion.findUniqueOrThrow({ where: { id: s.id } })).approvalStatus).toBe("STALE");
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).approvedStrategyVersionId).toBeNull();
  });

  it("approve re-reads the CANONICAL basis after the lock: a holder that confirms a newer canonical brief makes the waiting approve fail with STRATEGY_BASIS_SUPERSEDED", { timeout: T }, async () => {
    const fx = await createFixture();
    const s = await addStrategy(fx);
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await tx.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 2, basisBriefVersionId: fx.snapId, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } })));
    await h.locked;
    const op = start(settle(approveStrategyVersion(fx.wsId, fx.courseId, s.id)));
    await waitForBlockedOn(await h.pid, "approve vs supersession");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("STRATEGY_BASIS_SUPERSEDED");
    expect((await admin.strategyVersion.findUniqueOrThrow({ where: { id: s.id } })).approvalStatus).toBe("IN_REVIEW");
  });

  it("a Course lock held longer than the 3 s lock_timeout makes approve fail with 503 INTAKE_BUSY and change nothing", { timeout: T }, async () => {
    const fx = await createFixture();
    const o = await addOutline(fx, { version: 1, status: "IN_REVIEW" });
    const h = holdLock(session(), fx);
    await h.locked;
    const r = await settle(approveOutlineVersion(fx.wsId, fx.courseId, o.id, fx.userId));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason.status).toBe(503);
      expect(r.reason.errorCode).toBe("INTAKE_BUSY");
    }
    h.release();
    await h.done;
    expect((await admin.outlineVersion.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("IN_REVIEW");
    expect(await admin.approval.count({ where: { entityId: o.id } })).toBe(0);
  });

  it("two concurrent edits of an APPROVED outline create exactly ONE new draft (the second sees the first under the lock)", { timeout: T }, async () => {
    const fx = await createFixture();
    await addOutline(fx, { version: 1, status: "APPROVED" });
    const results = await Promise.all([addOutlineModule(fx.wsId, fx.courseId, { title: "A" }), addOutlineModule(fx.wsId, fx.courseId, { title: "B" })].map((p) => start(settle(p))));
    expect(results.every((r) => r.ok)).toBe(true);
    const versions = await admin.outlineVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } });
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    expect(versions[1]!.status).toBe("IN_REVIEW");
    expect(await admin.module.count({ where: { outlineVersionId: versions[1]!.id } })).toBe(2);
  });

  it("concurrent restores allocate DISTINCT version numbers from the maximum across all statuses, with no unique violation and no lost history", { timeout: T }, async () => {
    const fx = await createFixture();
    const base = await addOutline(fx, { version: 1, status: "APPROVED" });
    await addOutline(fx, { version: 4, status: "STALE" });
    const results = await Promise.all([1, 2, 3].map(() => start(settle(restoreOutlineVersion(fx.wsId, fx.courseId, base.id)))));
    expect(results.every((r) => r.ok)).toBe(true);
    const nums = (await admin.outlineVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } })).map((v) => v.version);
    expect(nums).toEqual([1, 4, 5, 6, 7]);
  });

  it("an edit that waits behind a holder which supersedes the canonical brief is refused (OUTLINE_BASIS_SUPERSEDED) and creates no version", { timeout: T }, async () => {
    const fx = await createFixture();
    await addOutline(fx, { version: 1, status: "APPROVED" });
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await tx.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 2, basisBriefVersionId: fx.snapId, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } })));
    await h.locked;
    const op = start(settle(addOutlineModule(fx.wsId, fx.courseId, { title: "x" })));
    await waitForBlockedOn(await h.pid, "edit vs supersession");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("OUTLINE_BASIS_SUPERSEDED");
    expect(await admin.outlineVersion.count({ where: { courseId: fx.courseId } })).toBe(1);
  });

  it("F27: an IN-PLACE edit of an existing IN_REVIEW draft waits behind a Course-lock holder that makes a newer canonical brief current, re-reads after the lock and is refused (OUTLINE_BASIS_SUPERSEDED); the draft is unchanged", { timeout: T }, async () => {
    const fx = await createFixture();
    const draft = await addOutline(fx, { version: 1, status: "IN_REVIEW" });
    const h = holdLock(session(), fx, async (tx) => void (await tx.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 2, basisBriefVersionId: fx.snapId, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } })));
    await h.locked;
    const op = start(settle(addOutlineModule(fx.wsId, fx.courseId, { title: "late edit" })));
    await waitForBlockedOn(await h.pid, "in-place edit vs supersession");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("OUTLINE_BASIS_SUPERSEDED");
    expect(await admin.module.count({ where: { outlineVersionId: draft.id } })).toBe(0);
    expect(await admin.outlineVersion.count({ where: { courseId: fx.courseId } })).toBe(1);
  });

  it("F27: an in-place edit waiting behind a holder that ARCHIVES the course is refused (COURSE_ARCHIVED) after the lock and changes nothing", { timeout: T }, async () => {
    const fx = await createFixture();
    const draft = await addOutline(fx, { version: 1, status: "IN_REVIEW" });
    const h = holdLock(session(), fx, async (tx) => void (await tx.course.update({ where: { id: fx.courseId }, data: { status: "ARCHIVED", archivedAt: new Date() } })));
    await h.locked;
    const op = start(settle(addOutlineModule(fx.wsId, fx.courseId, { title: "late edit" })));
    await waitForBlockedOn(await h.pid, "in-place edit vs archive");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("COURSE_ARCHIVED");
    expect(await admin.module.count({ where: { outlineVersionId: draft.id } })).toBe(0);
  });

  it("F27: a valid current IN_REVIEW draft is edited in place after waiting for the lock (one version, one new module)", { timeout: T }, async () => {
    const fx = await createFixture();
    const draft = await addOutline(fx, { version: 1, status: "IN_REVIEW" });
    const h = holdLock(session(), fx);
    await h.locked;
    const op = start(addOutlineModule(fx.wsId, fx.courseId, { title: "ok" }));
    await waitForBlockedOn(await h.pid, "in-place edit");
    h.release();
    await h.done;
    await op;
    expect(await admin.module.count({ where: { outlineVersionId: draft.id } })).toBe(1);
    expect(await admin.outlineVersion.count({ where: { courseId: fx.courseId } })).toBe(1);
  });

  it("F26: waiving a STALE strategy / outline whose canonical basis is superseded is refused (409 *_BASIS_SUPERSEDED): rows stay STALE and no approved pointer is written", { timeout: T }, async () => {
    const fx = await createFixture();
    const s = await addStrategy(fx, { status: "STALE" });
    const o = await addOutline(fx, { version: 1, status: "STALE" });
    await addCanonical(fx, 2);
    const rs = await settle(waiveStrategyVersion(fx.wsId, fx.courseId, s.id));
    const ro = await settle(waiveOutlineVersion(fx.wsId, fx.courseId, o.id, fx.userId));
    expect(rs.ok).toBe(false);
    expect(ro.ok).toBe(false);
    if (!rs.ok) expect(rs.reason.errorCode).toBe("STRATEGY_BASIS_SUPERSEDED");
    if (!ro.ok) expect(ro.reason.errorCode).toBe("OUTLINE_BASIS_SUPERSEDED");
    const course = await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } });
    expect(course.approvedStrategyVersionId).toBeNull();
    expect(course.approvedOutlineVersionId).toBeNull();
    expect((await admin.strategyVersion.findUniqueOrThrow({ where: { id: s.id } })).approvalStatus).toBe("STALE");
    expect((await admin.outlineVersion.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("STALE");
  });

  it("job creation waits behind a Course-lock holder that supersedes the canonical brief: 409 QUOTE_BASIS_SUPERSEDED, no job, no reservation, no ledger row", { timeout: T }, async () => {
    const fx = await createFixture();
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "strategy");
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await tx.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 2, basisBriefVersionId: fx.snapId, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } })));
    await h.locked;
    const op = start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` })));
    await waitForBlockedOn(await h.pid, "job creation");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    expect(await admin.generationJob.count({ where: { courseId: fx.courseId } })).toBe(0);
    expect(await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId } })).toBe(0);
    const bal = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } });
    expect(bal.reservedCredits).toBe(0);
    expect(bal.availableCredits).toBe(1000);
  });

  it("job creation on a still-current basis succeeds after the holder releases (reservation, job and ledger row exist)", { timeout: T }, async () => {
    const fx = await createFixture();
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "strategy");
    const hc = session();
    const h = holdLock(hc, fx);
    await h.locked;
    const op = start(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` }));
    await waitForBlockedOn(await h.pid, "job creation (current basis)");
    h.release();
    await h.done;
    const job = await op;
    expect(job.status).toBe("queued");
    expect(await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId } })).toBe(1);
    expect((await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } })).reservedCredits).toBe(quote.estimatedCredits);
  });

  it("concurrent approve (strategy and outline) and job creation on one course settle without deadlock", { timeout: T }, async () => {
    const fx = await createFixture();
    const s = await addStrategy(fx);
    const o = await addOutline(fx, { version: 1, status: "IN_REVIEW" });
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "strategy");
    const results = await withTimeout(
      Promise.all([
        start(settle(approveStrategyVersion(fx.wsId, fx.courseId, s.id))),
        start(settle(approveOutlineVersion(fx.wsId, fx.courseId, o.id, fx.userId))),
        start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` }))),
        start(settle(addOutlineModule(fx.wsId, fx.courseId, { title: "x" }))),
      ]),
      30_000,
      "mixed workload (a hang here means a lock-order cycle)",
    );
    for (const r of results) if (!r.ok) expect(String(r.reason.message ?? "")).not.toMatch(/deadlock detected|could not serialize/i);
    const row = await admin.strategyVersion.findUniqueOrThrow({ where: { id: s.id } });
    const course = await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } });
    expect(row.approvalStatus === "APPROVED").toBe(course.approvedStrategyVersionId === s.id); // status and pointer never diverge
  });
});
