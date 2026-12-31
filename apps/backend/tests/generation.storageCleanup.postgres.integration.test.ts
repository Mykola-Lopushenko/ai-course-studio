import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { access, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";
import { LocalFilesystemStorageAdapter } from "../src/lib/storage/LocalFilesystemStorageAdapter";
import { cleanUpOrphanedStageFile, decideOrphanCleanup, type BodyResult, type FailureFence, type PublicationPhase } from "../src/modules/generation/storageCleanup";

/**
 * UX-3C.5A.4B.5.2 (F45) REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/.
 *
 * WHAT THIS FILE PROVES (the transaction semantics the cleanup decision depends on; the full worker flow is covered by the fake-backed generation.worker.storageCleanup.test.ts):
 *   (a) READ COMMITTED: once a "success" transaction has COMMITTED, the ownership-fenced failure update matches 0 rows, so a CLAIMED failure fence proves the success did not commit.
 *   (b) while a success transaction is still OPEN the fenced failure update BLOCKS on the job row lock (observed through pg_stat_activity, no sleeps) and then matches 0 rows after the commit.
 *   (c) the real verification read against the real Artifact table: a committed reference preserves the file, a ROLLED-BACK insert does not.
 *
 * LOST ACKNOWLEDGEMENT: simulated deterministically by letting the REAL transaction commit and THEN throwing in the caller. This is a SIMULATION of a lost acknowledgement, NOT a real
 * network disconnection (no connection is killed); a real disconnect test needs a proxy or pg_terminate_backend and is listed as a remaining risk.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.2", setup);

class Gate {
  readonly promise: Promise<void>;
  open!: () => void;
  constructor() {
    this.promise = new Promise<void>((resolve) => (this.open = resolve));
    liveGates.push(this);
  }
}
const liveGates: Gate[] = [];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.2 F45 storage cleanup transaction semantics (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = [];
  let admin: PrismaClient;
  let probe: PrismaClient;
  const created = { users: [] as string[], workspaces: [] as string[], courses: [] as string[], artifacts: [] as string[] };
  const inflight: Promise<unknown>[] = [];
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.push(p.then(() => undefined, () => undefined));
    return p;
  };
  const storageDir = mkdtempSync(path.join(os.tmpdir(), "f45-pg-storage-"));
  const storage = new LocalFilesystemStorageAdapter(storageDir);
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    clients.push(c);
    return c;
  };
  /** MUST be awaited BEFORE the operation that will occupy this single-connection session starts. */
  const pidOf = async (c: PrismaClient): Promise<number> => (await c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  const isBlocked = async (pid: number) => (await probe.$queryRaw<{ t: string | null }[]>`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${pid}`)[0]?.t === "Lock";
  const exists = (key: string) => access(path.join(storageDir, key)).then(() => true, () => false);

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    clients.push(admin, probe);
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const g of liveGates.splice(0)) g.open();
    await Promise.allSettled(inflight.splice(0));
  });
  afterAll(async () => {
    const problems: string[] = [];
    const run = async (label: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        problems.push(`${label}: ${(e as Error).message.split("\n")[0]}`);
      }
    };
    const ids = { in: created.courses };
    await run("artifacts", () => admin.artifact.deleteMany({ where: { id: { in: created.artifacts } } }));
    await run("jobs", () => admin.generationJob.deleteMany({ where: { courseId: ids } }));
    await run("quotes", () => admin.generationQuote.deleteMany({ where: { courseId: ids } }));
    await run("courses", () => admin.course.deleteMany({ where: { id: ids } }));
    await run("workspaces", () => admin.workspace.deleteMany({ where: { id: { in: created.workspaces } } }));
    await run("users", () => admin.user.deleteMany({ where: { id: { in: created.users } } }));
    await run("storage dir", () => rm(storageDir, { recursive: true, force: true }));
    const results = await Promise.allSettled(clients.map((c) => c.$disconnect()));
    results.forEach((r, i) => r.status === "rejected" && problems.push(`client #${i} did not disconnect cleanly`));
    if (problems.length > 0) throw new Error(`afterAll cleanup problems: ${problems.join("; ")}`);
  }, 60_000);

  async function fixture() {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `f45-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `f45-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `f45-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    const quote = await admin.generationQuote.create({
      data: { workspaceId: ws.id, courseId: course.id, stage: "voice", estimatedCredits: 100, costDriversJson: { model: "flat-rate-v0", baseCredits: 100 }, expiresAt: new Date(Date.now() + 3_600_000) },
    });
    const job = await admin.generationJob.create({
      data: { courseId: course.id, userId: user.id, stage: "voice", quoteId: quote.id, idempotencyKey: `f45-${n}`, status: "RUNNING" },
    });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    return { wsId: ws.id, jobId: job.id };
  }
  const jobStatus = async (jobId: string) => (await admin.generationJob.findUniqueOrThrow({ where: { id: jobId } })).status;

  /** The worker's own two fenced statements, reduced to their essence (the first write of each transaction). */
  const publish = (c: PrismaClient, jobId: string) => c.generationJob.updateMany({ where: { id: jobId, status: "RUNNING" }, data: { status: "SUCCEEDED" } });
  const failFence = (c: PrismaClient, jobId: string) => c.generationJob.updateMany({ where: { id: jobId, status: "RUNNING" }, data: { status: "FAILED" } });

  async function stage(): Promise<string> {
    return storage.put(Buffer.from("f45-staged-file"), "narration.mp3");
  }
  const quiet = () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  };
  const clean = (key: string, phase: PublicationPhase, bodyResult: BodyResult, fence: FailureFence) =>
    cleanUpOrphanedStageFile({ db: admin, storage }, { context: "voice_audio", storageKey: key }, decideOrphanCleanup({ phase, bodyResult, fence }));

  it("(a)+(c) simulated LOST ACKNOWLEDGEMENT: the real publication commits, the caller sees an error, the fence matches 0 rows, and the file + Artifact survive", async () => {
    quiet();
    const fx = await fixture();
    const key = await stage();
    const sim = session();
    let phase: PublicationPhase = "NOT_ENTERED";
    let bodyResult: BodyResult = "NONE";
    // The REAL transaction commits (Artifact + job SUCCEEDED); the error is thrown AFTER the commit, by the caller - a simulation, not a disconnect.
    await expect(
      (async () => {
        await sim.$transaction(async (tx) => {
          phase = "IN_BODY";
          const claim = await publish(tx as unknown as PrismaClient, fx.jobId);
          const art = await tx.artifact.create({ data: { workspaceId: fx.wsId, type: "audio", storageKey: key, size: 1, mimeType: "audio/mpeg", checksum: "x" } });
          created.artifacts.push(art.id);
          bodyResult = claim.count === 0 ? "NO_WRITES_OWNERSHIP_LOST" : "WROTE";
          phase = "BODY_COMPLETED";
        });
        throw new Error("simulated: acknowledgement of COMMIT lost");
      })(),
    ).rejects.toThrow(/acknowledgement of COMMIT lost/);

    const fence = (await failFence(admin, fx.jobId)).count === 0 ? "OWNERSHIP_LOST" : "CLAIMED";
    expect(fence).toBe("OWNERSHIP_LOST");
    expect(await clean(key, phase, bodyResult, fence)).toBe("PRESERVED");
    expect(await exists(key)).toBe(true);
    expect(await jobStatus(fx.jobId)).toBe("SUCCEEDED");
    expect(await admin.artifact.count({ where: { storageKey: key } })).toBe(1);
  });

  it("(c) a REAL rollback (the body throws after inserting the Artifact) leaves no reference: the fence claims the job and the verified file is deleted", async () => {
    quiet();
    const fx = await fixture();
    const key = await stage();
    const sim = session();
    let phase: PublicationPhase = "NOT_ENTERED";
    await expect(
      sim.$transaction(async (tx) => {
        phase = "IN_BODY";
        await publish(tx as unknown as PrismaClient, fx.jobId);
        await tx.artifact.create({ data: { workspaceId: fx.wsId, type: "audio", storageKey: key, size: 1, mimeType: "audio/mpeg", checksum: "x" } });
        phase = "BODY_THREW";
        throw new Error("body failed after its writes");
      }),
    ).rejects.toThrow(/body failed after its writes/);

    expect(await admin.artifact.count({ where: { storageKey: key } })).toBe(0);
    const fence: FailureFence = (await failFence(admin, fx.jobId)).count === 0 ? "OWNERSHIP_LOST" : "CLAIMED";
    expect(fence).toBe("CLAIMED");
    await clean(key, phase, "NONE", fence);
    expect(await exists(key)).toBe(false);
    expect(await jobStatus(fx.jobId)).toBe("FAILED");
  });

  it("(b) while a success transaction is OPEN the fenced failure update BLOCKS (observed), then matches 0 rows after the commit; the file is preserved", async () => {
    quiet();
    const fx = await fixture();
    const key = await stage();
    const successSession = session();
    const failureSession = session();
    const successPid = await pidOf(successSession);
    const failurePid = await pidOf(failureSession);
    expect(successPid).not.toBe(failurePid);

    const openGate = new Gate();
    const wroteGate = new Gate();
    const success = track(
      successSession.$transaction(async (tx) => {
        await publish(tx as unknown as PrismaClient, fx.jobId);
        const art = await tx.artifact.create({ data: { workspaceId: fx.wsId, type: "audio", storageKey: key, size: 1, mimeType: "audio/mpeg", checksum: "x" } });
        created.artifacts.push(art.id);
        wroteGate.open();
        await openGate.promise;
      }),
    );
    await wroteGate.promise;
    const failure = track(failFence(failureSession, fx.jobId));
    await waitUntil(() => isBlocked(failurePid), "the failure fence blocked on the job row lock held by the open success transaction");
    openGate.open();
    await success;
    expect((await failure).count).toBe(0);
    // Fence lost + completed body => preserved (the publication DID commit).
    await clean(key, "BODY_COMPLETED", "WROTE", "OWNERSHIP_LOST");
    expect(await exists(key)).toBe(true);
    expect(await jobStatus(fx.jobId)).toBe("SUCCEEDED");
    expect(await admin.artifact.count({ where: { storageKey: key } })).toBe(1);
  });

  it("(c) a committed Artifact reference prevents deletion even when the decision says VERIFY_THEN_DELETE (shared / reused key)", async () => {
    quiet();
    const fx = await fixture();
    const key = await stage();
    const art = await admin.artifact.create({ data: { workspaceId: fx.wsId, type: "other", storageKey: key, size: 1, mimeType: "audio/mpeg", checksum: "x" } });
    created.artifacts.push(art.id);
    await clean(key, "BODY_THREW", "NONE", "CLAIMED");
    expect(await exists(key)).toBe(true);
    expect(await admin.artifact.count({ where: { storageKey: key } })).toBe(1);
  });

  it("a verification-read failure against the real client preserves the file", async () => {
    quiet();
    const key = await stage();
    const failingDb = { artifact: { findFirst: async () => { throw new Error("verification read unavailable"); } } } as unknown as PrismaClient;
    await cleanUpOrphanedStageFile({ db: failingDb, storage }, { context: "voice_audio", storageKey: key }, decideOrphanCleanup({ phase: "BODY_THREW", bodyResult: "NONE", fence: "CLAIMED" }));
    expect(await exists(key)).toBe(true);
  });
});
