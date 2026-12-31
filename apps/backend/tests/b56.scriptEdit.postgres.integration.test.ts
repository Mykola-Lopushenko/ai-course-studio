import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, failVisiblyIfRejected, newSessionClient, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { recoverStaleRunningJobOutcome, runClaimedJob } from "../src/modules/generation/generation.worker";
import { createGenerationQuote } from "../src/modules/generation/generation.service";
import { issueHostAuthority, resolveHeldJob } from "../src/modules/generation/operatorHoldResolution";

/**
 * UX-3C.5A.4B.5.6-Fix2 (D74). REAL-POSTGRES coverage of the script_edit financial protection through the REAL `runClaimedJob`, the REAL preflight, the REAL evidence classifier, the REAL fenced hold writer,
 * the REAL stale recovery, the REAL held-job guard under the Course lock and the REAL operator resolution service. NONZERO reservation (100). The provider is never reached by any test here (every
 * scenario is refused / held / recovered BEFORE it), so the real deterministic mock provider is left untouched. PREPARED, OPT-IN, NOT EXECUTED by the implementer.
 */

const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.6-Fix1 D74 script_edit protection", setup);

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
const MAX_TEMP_SESSIONS_PER_TEST = 3; // parked holder + competing session + one spare (admin and probe are suite-level)

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.6-Fix1 D74 script_edit protection (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = [];
  const temp: PrismaClient[] = [];
  let admin: PrismaClient;
  let probe: PrismaClient;
  const inflight: Promise<unknown>[] = [];
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    temp.push(c);
    return c;
  };
  const as = <T>(client: PrismaClient, fn: () => Promise<T>): Promise<T> => routing.run(client as unknown as Record<string | symbol, unknown>, fn);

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

  const RESERVED = 100;
  interface Fx { userId: string; wsId: string; courseId: string; lessonId: string; lesson2Id: string; baseId: string; jobId: string; quoteId: string }

  async function fixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `b56e-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `b56e-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `b56e-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1_000_000, reservedCredits: RESERVED } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o1", status: "APPROVED" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const lesson2 = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 2, title: "l2" } });
    const base = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { lessonTitle: "l", content: "narration", sections: [], sourceReferences: [] } } });
    await admin.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: base.id, currentScriptVersionId: base.id, lastScriptVersionNumber: 1 } });
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline.id } });
    const selection = { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } };
    const stageInput = { lessonId: lesson.id, baseScriptVersionId: base.id, selection, command: "make_simpler", instructions: null, selectedText: "Hello", surroundingContext: "Hello there" };
    const snapshotJson = { stageInput };
    const quote = await admin.generationQuote.create({ data: { workspaceId: ws.id, courseId: course.id, stage: "script_edit", estimatedCredits: RESERVED, costDriversJson: snapshotJson, expiresAt: new Date(Date.now() + 3_600_000) } });
    const job = await admin.generationJob.create({ data: { courseId: course.id, userId: user.id, stage: "script_edit", status: "RUNNING", inputSnapshot: snapshotJson, quoteId: quote.id, idempotencyKey: `b56e-${n}`, claimedAt: new Date(), provider: "mock" } });
    await admin.creditLedgerEntry.create({ data: { workspaceId: ws.id, type: "RESERVE", amount: RESERVED, jobId: job.id, quoteId: quote.id } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, lessonId: lesson.id, lesson2Id: lesson2.id, baseId: base.id, jobId: job.id, quoteId: quote.id };
  }

  const jobOf = (fx: Fx) => admin.generationJob.findUniqueOrThrow({ where: { id: fx.jobId } });
  const money = async (fx: Fx) => {
    const [bal, ledger] = await Promise.all([
      admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }),
      admin.creditLedgerEntry.findMany({ where: { jobId: fx.jobId }, orderBy: { createdAt: "asc" } }),
    ]);
    return { available: bal.availableCredits, reserved: bal.reservedCredits, ledger: ledger.map((e) => `${e.type}:${e.amount}`).sort() };
  };
  const HELD_MONEY = { available: 1_000_000, reserved: RESERVED, ledger: [`RESERVE:${RESERVED}`] };
  const RELEASED = { available: 1_000_000 + RESERVED, reserved: 0, ledger: [`RELEASE:${RESERVED}`, `RESERVE:${RESERVED}`].sort() };
  const run = (fx: Fx) => as(session(), async () => runClaimedJob(await jobOf(fx)));
  const recover = (fx: Fx) => as(session(), async () => recoverStaleRunningJobOutcome(await jobOf(fx), new Date(Date.now() + 60_000)));

  it("VALID-evidence SUPERSEDED base: refused BEFORE the provider, FAILED_VALIDATION / PREFLIGHT_BASIS_SUPERSEDED, exactly one full RELEASE, no CHARGE", async () => {
    const fx = await fixture();
    await admin.lesson.update({ where: { id: fx.lessonId }, data: { currentScriptVersionId: null } });
    await run(fx);
    const j = await jobOf(fx);
    expect([j.status, j.errorCode]).toEqual(["FAILED_VALIDATION", "PREFLIGHT_BASIS_SUPERSEDED"]);
    expect(await money(fx)).toEqual(RELEASED);
    await run(fx); // a repeated late pass releases nothing again
    expect(await money(fx)).toEqual(RELEASED);
  }, 90_000);

  it("CORRUPT snapshot identity: OPERATOR_HOLD / COMPLETION_SNAPSHOT_INVALID, reservation preserved, nothing released or charged", async () => {
    const fx = await fixture();
    await admin.generationJob.update({ where: { id: fx.jobId }, data: { inputSnapshot: { stageInput: { lessonId: fx.lessonId } } } });
    await run(fx);
    const j = await jobOf(fx);
    expect([j.status, j.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_SNAPSHOT_INVALID"]);
    expect(await money(fx)).toEqual(HELD_MONEY);
  }, 90_000);

  it("UNCONFIRMED evidence (reservation amount disagrees): OPERATOR_HOLD / COMPLETION_EVIDENCE_UNCONFIRMED, reservation preserved", async () => {
    const fx = await fixture();
    await admin.creditLedgerEntry.updateMany({ where: { jobId: fx.jobId }, data: { amount: 7 } });
    await run(fx);
    const j = await jobOf(fx);
    expect([j.status, j.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_EVIDENCE_UNCONFIRMED"]);
    expect((await money(fx)).reserved).toBe(RESERVED);
  }, 90_000);

  it("RECOVERY with confirmed evidence releases exactly once (repeat = no second release); with CORRUPT evidence it HOLDS and releases nothing", async () => {
    const ok = await fixture();
    expect(await recover(ok)).toBe("RECOVERED");
    expect((await jobOf(ok)).errorCode).toBe("WORKER_ABANDONED");
    expect(await money(ok)).toEqual(RELEASED);
    expect(await recover(ok)).not.toBe("RECOVERED");
    expect(await money(ok)).toEqual(RELEASED);
    const bad = await fixture();
    await admin.generationJob.update({ where: { id: bad.jobId }, data: { inputSnapshot: { stageInput: {} } } });
    expect(await recover(bad)).toBe("HELD");
    expect((await jobOf(bad)).status).toBe("OPERATOR_HOLD");
    expect(await money(bad)).toEqual(HELD_MONEY);
  }, 90_000);

  it("HELD script_edit: a same-Lesson quote is refused under the Course lock (no quote persisted, no money); an unrelated Lesson is allowed; the REAL operator resolution then allows a new operation", async () => {
    const fx = await fixture();
    await admin.creditLedgerEntry.updateMany({ where: { jobId: fx.jobId }, data: { quoteId: null } }); // UNCONFIRMED evidence; the frozen base still establishes the Lesson
    await run(fx);
    expect((await jobOf(fx)).status).toBe("OPERATOR_HOLD");
    const s = session();
    const input = (lessonId: string, baseScriptVersionId: string) => ({ lessonId, baseScriptVersionId, workingDoc: { blocks: [{ type: "paragraph", runs: [{ text: "Hello there, this is the lesson script." }] }] }, selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } }, command: "make_simpler" });
    const quotesBefore = await admin.generationQuote.count({ where: { courseId: fx.courseId } });
    const refused = await as(s, () => createGenerationQuote(fx.wsId, fx.courseId, "script_edit", input(fx.lessonId, fx.baseId))).then(() => null, (e: { errorCode?: string }) => e);
    expect(refused?.errorCode).toBe("GENERATION_HELD_FOR_REVIEW");
    expect(await admin.generationQuote.count({ where: { courseId: fx.courseId } })).toBe(quotesBefore);
    const base2 = await admin.scriptVersion.create({ data: { lessonId: fx.lesson2Id, courseId: fx.courseId, outlineVersionId: (await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).approvedOutlineVersionId!, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { lessonTitle: "l2", content: "n", sections: [], sourceReferences: [] } } });
    await admin.lesson.update({ where: { id: fx.lesson2Id }, data: { approvedScriptVersionId: base2.id, currentScriptVersionId: base2.id, lastScriptVersionNumber: 1 } });
    const other = await as(s, () => createGenerationQuote(fx.wsId, fx.courseId, "script_edit", input(fx.lesson2Id, base2.id)));
    expect(other.stage).toBe("script_edit"); // unrelated Lesson allowed
    await admin.creditLedgerEntry.updateMany({ where: { jobId: fx.jobId }, data: { quoteId: fx.quoteId } }); // the operator verified the evidence
    const r = await resolveHeldJob(admin, { jobId: fx.jobId, reason: "Evidence verified by an operator; releasing the reservation.", authority: issueHostAuthority({ operatorRef: "ops.test", hostUser: "tester", hostName: "ci" }), dryRun: false });
    expect(r.kind).toBe("RESOLVED");
    expect(await money(fx)).toEqual(RELEASED);
    const allowed = await as(s, () => createGenerationQuote(fx.wsId, fx.courseId, "script_edit", input(fx.lessonId, fx.baseId)));
    expect(allowed.stage).toBe("script_edit"); // the conflict is gone once the hold is resolved
  }, 120_000);
});
