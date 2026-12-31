import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { GenerationJob, PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, failVisiblyIfRejected, newSessionClient, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { approveOutlineVersion } from "../src/modules/outline/outline.service";
import { ownedRunningWhere, recoverStaleRunningJobOutcome } from "../src/modules/generation/generation.worker";
import { preflightDependentBasis } from "../src/modules/generation/preflightBasis";

/**
 * UX-3C.5A.4B.5.6-Fix1 (H11 / H13 / H14, F47 / D69). REAL-POSTGRES regression for the pre-provider basis preflight against the REAL classifier, the REAL outline approval, the REAL fenced hold writer
 * and the REAL stale recovery, with a NONZERO reservation (100 credits) and exact ledger / balance / job assertions. PREPARED, OPT-IN, NOT EXECUTED by the implementer.
 *
 * No provider is invoked anywhere in this file (the preflight runs BEFORE the provider; "provider never began" is exactly the state under test). Cancellation: the public cancel API refuses a RUNNING
 * dependent-stage job (only QUEUED jobs and eligible RUNNING slide plans are cancellable), so an external transition away from RUNNING (CANCEL_REQUESTED / CANCELLED / recovery) is modelled by the
 * direct status write that every such path performs; what is under test is that the ownership read and the later fence behave correctly, never that the read itself guarantees ownership.
 * Determinism, bounded waits, gates and teardown: same technique as the F70 files (park one real transaction after an exact statement, observe the other BLOCKED in pg_stat_activity).
 */

const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.6-Fix1 F47 pre-provider preflight", setup);

const routing = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AsyncLocalStorage: ALS } = require("node:async_hooks") as typeof import("node:async_hooks");
  return new ALS<Record<string | symbol, unknown>>();
});
vi.mock("../src/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, key) => {
        const client = routing.getStore();
        if (!client) throw new Error("the default Prisma singleton must only be used inside as(client, ...)");
        const value = client[key];
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(client) : value;
      },
    },
  ),
}));

const liveGates: Gate[] = [];
class Gate {
  readonly promise: Promise<void>;
  open!: () => void;
  constructor() {
    this.promise = new Promise<void>((resolve) => (this.open = resolve));
    liveGates.push(this);
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = 2_500): Promise<void> {
  // 2.5 s: outline approval sets lock_timeout = 3 s for its whole transaction, so a parked approval must be released before that.
  const started = Date.now();
  while (!(await cond())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}
const MAX_TEMP_SESSIONS_PER_TEST = 3; // parked holder + competing session + one spare (admin and probe are suite-level)

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.6-Fix1 F47 pre-provider preflight (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = [];
  const temp: PrismaClient[] = [];
  let admin: PrismaClient;
  let probe: PrismaClient;
  const inflight: Promise<unknown>[] = [];
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.push(p.then(() => undefined, () => undefined));
    return p;
  };
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    temp.push(c);
    return c;
  };
  const as = <T>(client: PrismaClient, fn: () => Promise<T>): Promise<T> => routing.run(client as unknown as Record<string | symbol, unknown>, fn);
  /** R3-Fix1 (F86): stale recovery uses the default Prisma singleton, which the routing guard only allows inside `as(client, ...)`; recovery therefore runs on an isolated session client. */
  const recover = (client: PrismaClient, job: GenerationJob) => as(client, () => recoverStaleRunningJobOutcome(job, new Date()));
  const pidOf = async (c: PrismaClient): Promise<number> => (await c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  const isBlocked = async (pid: number) => (await probe.$queryRaw<{ t: string | null }[]>`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${pid}`)[0]?.t === "Lock";
  const waitBlocked = (pid: number, what: string) => waitUntil(() => isBlocked(pid), `session ${pid} blocked on a lock (${what})`);

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    clients.push(admin, probe);
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
    const [cap] = await admin.$queryRaw<{ free: number }[]>`
      SELECT current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
             - (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type = 'client backend') AS free`;
    if (cap!.free < MAX_TEMP_SESSIONS_PER_TEST) throw new Error(`PostgreSQL connection capacity is insufficient: free=${cap!.free}, required=${MAX_TEMP_SESSIONS_PER_TEST}. Nothing was created.`);
  });

  afterEach(async () => {
    const problems: string[] = [];
    for (const g of liveGates.splice(0)) g.open();
    const DEADLINE = Symbol("deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([Promise.allSettled(inflight.splice(0)), new Promise<symbol>((r) => (timer = setTimeout(() => r(DEADLINE), 8_000)))]);
    if (timer) clearTimeout(timer);
    if (outcome === DEADLINE) problems.push("tracked operations were still running after 8 s; this test's clients were NOT disconnected");
    else {
      const results = await Promise.allSettled(temp.splice(0).map((c) => c.$disconnect()));
      results.forEach((r, i) => r.status === "rejected" && problems.push(`temporary client #${i} did not disconnect`));
    }
    vi.restoreAllMocks();
    if (problems.length > 0) throw new Error(`afterEach cleanup problems: ${problems.join("; ")}`);
  });

  afterAll(async () => {
    const results = await Promise.allSettled([...temp.splice(0), ...clients].map((c) => c.$disconnect()));
    const bad = results.filter((r) => r.status === "rejected").length;
    if (bad > 0) throw new Error(`afterAll: ${bad} client(s) did not disconnect cleanly`);
  }, 30_000);

  const settle = async (p: Promise<unknown>): Promise<{ ok: boolean; error?: unknown }> => {
    try {
      await p;
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  };

  const bindIf = (v: unknown, t: object) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v);
  /** Parks the session's first interactive transaction (once) right AFTER a statement matched: a raw query whose text includes `rawIncludes`, or a delegate call `delegate.method`. */
  const parkAt = (real: PrismaClient, parked: Gate, go: Gate, at: { rawIncludes?: string[]; call?: [string, string] }): PrismaClient => {
    let done = false;
    const park = async () => {
      if (done) return;
      done = true;
      parked.open();
      await go.promise;
    };
    const wrapTx = (tx: object): object =>
      new Proxy(tx, {
        get: (t, k) => {
          const v = (t as Record<string | symbol, unknown>)[k];
          if (k === "$queryRaw" && at.rawIncludes) {
            return async (...args: unknown[]) => {
              const result = await (v as (...a: unknown[]) => Promise<unknown>).apply(t, args);
              const text = Array.isArray(args[0]) ? (args[0] as string[]).join("?") : "";
              if (at.rawIncludes!.every((s) => text.includes(s))) await park();
              return result;
            };
          }
          if (at.call && k === at.call[0]) {
            return new Proxy(v as object, {
              get: (dt, dk) => {
                const f = (dt as Record<string | symbol, unknown>)[dk];
                if (dk !== at.call![1]) return bindIf(f, dt);
                return async (...args: unknown[]) => {
                  const result = await (f as (...a: unknown[]) => Promise<unknown>).apply(dt, args);
                  await park();
                  return result;
                };
              },
            });
          }
          return bindIf(v, t);
        },
      });
    return new Proxy(real, {
      get: (target, key) => {
        if (key === "$transaction") return (fn: (tx: object) => Promise<unknown>, opts?: unknown) => (target.$transaction as (f: unknown, p?: unknown) => Promise<unknown>)((tx: object) => fn(wrapTx(tx)), opts);
        return bindIf((target as unknown as Record<string | symbol, unknown>)[key], target);
      },
    }) as PrismaClient;
  };

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Fixture: a RUNNING voice job with fully consistent original acceptance evidence and a NONZERO reservation
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  const RESERVED = 100;
  interface Fx { userId: string; wsId: string; courseId: string; lessonId: string; scriptId: string; outline2Id: string; jobId: string; quoteId: string }

  async function fixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `b56p-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `b56p-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `b56p-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1_000_000, reservedCredits: RESERVED } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    const outline1 = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o1", status: "APPROVED" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline1.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline1.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { lessonTitle: "l", content: "narration", sections: [], sourceReferences: [] } } });
    await admin.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, lastScriptVersionNumber: 1 } });
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline1.id } });
    // outline 2: the SAME module title, and a fork of the lesson with a CHANGED title, so approving it invalidates the script (D71 / D72).
    const outline2 = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: 3_000_000 + Math.floor(Math.random() * 1e6), title: "o2", status: "IN_REVIEW" } });
    const mod2 = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline2.id, order: 1, title: "m", forkedFromId: mod.id } });
    await admin.lesson.create({ data: { courseId: course.id, moduleId: mod2.id, order: 1, title: "l (changed)", forkedFromId: lesson.id } });
    const stageInput = { lessonId: lesson.id, scriptVersionId: script.id };
    const snapshotJson = { stageInput };
    const quote = await admin.generationQuote.create({ data: { workspaceId: ws.id, courseId: course.id, stage: "voice", estimatedCredits: RESERVED, costDriversJson: snapshotJson, expiresAt: new Date(Date.now() + 3_600_000) } });
    const job = await admin.generationJob.create({ data: { courseId: course.id, userId: user.id, stage: "voice", status: "RUNNING", inputSnapshot: snapshotJson, quoteId: quote.id, idempotencyKey: `b56p-${n}`, claimedAt: new Date(), lockedBy: "worker-b56" } });
    await admin.creditLedgerEntry.create({ data: { workspaceId: ws.id, type: "RESERVE", amount: RESERVED, jobId: job.id, quoteId: quote.id } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, lessonId: lesson.id, scriptId: script.id, outline2Id: outline2.id, jobId: job.id, quoteId: quote.id };
  }

  const jobOf = (fx: Fx): Promise<GenerationJob> => admin.generationJob.findUniqueOrThrow({ where: { id: fx.jobId } });
  const preflight = async (client: PrismaClient, fx: Fx) => {
    const job = await jobOf(fx);
    return preflightDependentBasis(client, job, fx.wsId, ownedRunningWhere(job));
  };
  const money = async (fx: Fx) => {
    const [bal, ledger, job] = await Promise.all([
      admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }),
      admin.creditLedgerEntry.findMany({ where: { jobId: fx.jobId }, orderBy: { createdAt: "asc" } }),
      jobOf(fx),
    ]);
    return { available: bal.availableCredits, reserved: bal.reservedCredits, ledger: ledger.map((e) => `${e.type}:${e.amount}`), status: job.status, errorCode: job.errorCode, heldAt: job.heldAt };
  };
  const UNTOUCHED = { available: 1_000_000, reserved: RESERVED, ledger: [`RESERVE:${RESERVED}`], status: "RUNNING", errorCode: null, heldAt: null };
  const approve2 = (c: PrismaClient, fx: Fx) => as(c, () => approveOutlineVersion(fx.wsId, fx.courseId, fx.outline2Id, fx.userId));
  const deadlocks = async () => Number((await probe.$queryRaw<{ d: bigint }[]>`SELECT deadlocks AS d FROM pg_stat_database WHERE datname = current_database()`)[0]!.d);

  it("CURRENT basis: PROCEED, and the preflight itself wrote nothing (job RUNNING, reservation and ledger exactly as accepted)", async () => {
    const fx = await fixture();
    expect((await preflight(session(), fx)).kind).toBe("PROCEED");
    expect(await money(fx)).toEqual(UNTOUCHED);
  }, 30_000);

  it("SUPERSEDED basis (another script approved): REFUSE with the fixed code; the preflight does not settle - the ordinary fenced failure path owns the single release", async () => {
    const fx = await fixture();
    const outlineVersionId = (await admin.scriptVersion.findUniqueOrThrow({ where: { id: fx.scriptId } })).outlineVersionId;
    const other = await admin.scriptVersion.create({ data: { lessonId: fx.lessonId, courseId: fx.courseId, outlineVersionId, version: 2, status: "APPROVED", approvedAt: new Date(), contentJson: {} } });
    await admin.lesson.update({ where: { id: fx.lessonId }, data: { approvedScriptVersionId: other.id } });
    const out = await preflight(session(), fx);
    expect(out.kind).toBe("REFUSE");
    expect((out as { code: string }).code).toBe("PREFLIGHT_BASIS_SUPERSEDED");
    expect(await money(fx)).toEqual(UNTOUCHED);
  }, 30_000);

  it("UNCONFIRMED evidence (reservation disagrees with the quote): fenced OPERATOR_HOLD with the reservation PRESERVED - no release, no charge", async () => {
    const fx = await fixture();
    await admin.creditLedgerEntry.updateMany({ where: { jobId: fx.jobId }, data: { amount: 7 } });
    const out = await preflight(session(), fx);
    expect(out).toEqual({ kind: "HELD", hold: "HELD" });
    const m = await money(fx);
    expect(m.status).toBe("OPERATOR_HOLD");
    expect(m.errorCode).toBe("COMPLETION_EVIDENCE_UNCONFIRMED");
    expect(m.heldAt).not.toBeNull();
    expect(m.reserved).toBe(RESERVED);
    expect(m.available).toBe(1_000_000);
    expect(m.ledger).toEqual(["RESERVE:7"]); // nothing released or charged
  }, 30_000);

  it("CORRUPT accepted snapshot: fenced OPERATOR_HOLD (COMPLETION_SNAPSHOT_INVALID), reservation preserved", async () => {
    const fx = await fixture();
    await admin.generationJob.update({ where: { id: fx.jobId }, data: { inputSnapshot: {} } });
    expect(await preflight(session(), fx)).toEqual({ kind: "HELD", hold: "HELD" });
    expect(await money(fx)).toMatchObject({ status: "OPERATOR_HOLD", errorCode: "COMPLETION_SNAPSHOT_INVALID", reserved: RESERVED, available: 1_000_000, ledger: [`RESERVE:${RESERVED}`] });
  }, 30_000);

  it("a job that is no longer RUNNING (cancelled / recovered / taken over): OWNERSHIP_LOST, nothing touched", async () => {
    const fx = await fixture();
    await admin.generationJob.update({ where: { id: fx.jobId }, data: { status: "CANCEL_REQUESTED" } });
    expect((await preflight(session(), fx)).kind).toBe("OWNERSHIP_LOST");
    expect(await money(fx)).toEqual({ ...UNTOUCHED, status: "CANCEL_REQUESTED" });
  }, 30_000);

  it("H11: PROCEED does NOT guarantee continued ownership - a transition after the preflight is caught by the later job fence (count 0), which is what protects completion", async () => {
    const fx = await fixture();
    const job = await jobOf(fx);
    expect((await preflight(session(), fx)).kind).toBe("PROCEED");
    await admin.generationJob.update({ where: { id: fx.jobId }, data: { status: "CANCEL_REQUESTED" } });
    const fenced = await admin.generationJob.updateMany({ where: ownedRunningWhere(job), data: { status: "SUCCEEDED" } });
    expect(fenced.count).toBe(0);
  }, 30_000);

  it("PREFLIGHT vs OUTLINE APPROVAL, approval first: the preflight waits for the Course lock, then sees the invalidated script and REFUSES; no deadlock; nothing settled by the preflight", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const approver = parkAt(session(), parked, go, { rawIncludes: ["FOR NO KEY UPDATE"] });
    const checker = session();
    const checkerPid = await pidOf(checker);
    const before = await deadlocks();
    const approveOp = track(settle(approve2(approver, fx)));
    await parked.promise;
    const preflightOp = track(preflight(checker, fx));
    await waitBlocked(checkerPid, "the preflight waits for the Course row lock held by the outline approval");
    go.open();
    expect((await approveOp).ok).toBe(true);
    const out = await preflightOp;
    expect(out.kind).toBe("REFUSE");
    expect((await admin.scriptVersion.findUniqueOrThrow({ where: { id: fx.scriptId } })).status).toBe("STALE");
    expect(await money(fx)).toEqual(UNTOUCHED);
    expect(await deadlocks()).toBe(before);
  }, 30_000);

  it("PREFLIGHT vs OUTLINE APPROVAL, preflight first: the preflight reads the pre-approval basis (PROCEED); the approval waits and then commits. This is the UNAVOIDABLE race - completion-time classification publishes born-STALE", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const checker = parkAt(session(), parked, go, { rawIncludes: ["FOR NO KEY UPDATE"] });
    const approver = session();
    const approverPid = await pidOf(approver);
    const before = await deadlocks();
    const preflightOp = track(preflight(checker, fx));
    await parked.promise;
    const approveOp = track(settle(approve2(approver, fx)));
    await waitBlocked(approverPid, "the outline approval waits for the Course row lock held by the preflight");
    go.open();
    expect((await preflightOp).kind).toBe("PROCEED");
    expect((await approveOp).ok).toBe(true);
    expect((await admin.scriptVersion.findUniqueOrThrow({ where: { id: fx.scriptId } })).status).toBe("STALE");
    expect(await money(fx)).toEqual(UNTOUCHED); // the preflight never settles; the job is still RUNNING and completion-time classification will handle it
    expect(await deadlocks()).toBe(before);
  }, 30_000);

  it("RECOVERY BEFORE THE PROVIDER BEGAN: a stale RUNNING job with a nonzero reservation is recovered by the EXISTING protective path - FAILED / WORKER_ABANDONED, exactly one RELEASE of the full amount, reservation back to zero; a second sweep and a later preflight change nothing", async () => {
    const fx = await fixture();
    await admin.generationJob.update({ where: { id: fx.jobId }, data: { claimedAt: new Date(Date.now() - 3_600_000) } });
    const candidate = await jobOf(fx);
    const recoverer = session();
    expect(await recover(recoverer, candidate)).toBe("RECOVERED");
    const m = await money(fx);
    expect(m).toMatchObject({ status: "FAILED", errorCode: "WORKER_ABANDONED", reserved: 0, available: 1_000_000 + RESERVED });
    expect(m.ledger).toEqual([`RESERVE:${RESERVED}`, `RELEASE:${RESERVED}`]);
    expect(await recover(recoverer, candidate)).toBe("SKIPPED"); // idempotent: no second release
    expect((await preflight(session(), fx)).kind).toBe("OWNERSHIP_LOST");
    expect((await money(fx)).ledger).toEqual([`RESERVE:${RESERVED}`, `RELEASE:${RESERVED}`]);
  }, 30_000);

  it("preflight PROCEEDED, then stale recovery took the job before any completion: the late worker's fenced write finds count 0, so no second settlement is possible", async () => {
    const fx = await fixture();
    const job = await jobOf(fx);
    expect((await preflight(session(), fx)).kind).toBe("PROCEED");
    await admin.generationJob.update({ where: { id: fx.jobId }, data: { claimedAt: new Date(Date.now() - 3_600_000) } });
    expect(await recover(session(), await jobOf(fx))).toBe("RECOVERED");
    expect((await admin.generationJob.updateMany({ where: ownedRunningWhere(job), data: { status: "SUCCEEDED" } })).count).toBe(0);
    expect((await money(fx)).ledger).toEqual([`RESERVE:${RESERVED}`, `RELEASE:${RESERVED}`]);
  }, 30_000);
});
