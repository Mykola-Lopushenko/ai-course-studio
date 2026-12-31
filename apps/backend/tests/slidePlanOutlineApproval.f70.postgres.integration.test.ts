import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dbError, failVisiblyIfRejected, newSessionClient, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";
import { fingerprintScript, validateAssembledPlan } from "../src/lib/slides/slidePlanFacade";
import { approveOutlineVersion } from "../src/modules/outline/outline.service";
import { persistSlidePlanStageResult } from "../src/modules/lessonPlans/slidePlans.stageResult.service";
import { buildApprovedScriptInput } from "../src/modules/lessonPlans/slidePlans.write.service";
import { DiagnosticLog, classifyError, recordingClient } from "./helpers/pgErrorDiagnostics";

/**
 * UX-3C.5A.4B.5.5-Fix1 (F70). REAL-POSTGRES regression for the outline approval / Slide Plan publication lock interaction, using the REAL services
 * (approveOutlineVersion and persistSlidePlanStageResult, the persistence step of the worker's publication). PREPARED, OPT-IN, NOT EXECUTED by the implementer.
 *
 * WHAT IS UNDER TEST. Outline approval takes Course FOR NO KEY UPDATE, then updates Course.approvedOutlineVersionId (a UNIQUE column: PostgreSQL then takes FOR UPDATE on the
 * Course row), then stales downstream ScriptVersion rows. Publication takes the job row, ScriptVersion FOR SHARE, Lesson FOR UPDATE and then inserts a SlidePlanVersion whose
 * foreign keys take FOR KEY SHARE on the Course row (which conflicts with FOR UPDATE only). This file observes the REAL lock modes and runs BOTH orders deterministically.
 *
 * EVIDENCE HISTORY (pre-fix, confirmed on slideplan_r3_c5_test BEFORE Fix3). LOCK MODE 1 and 2 passed. ORDER 1 (publication first): one detected deadlock, publication succeeded, approval was the
 * victim. ORDER 2 (approval first): publication failed with NO deadlock visible, because the publication service translates every non-typed error (including SQLSTATE 40P01) into
 * PERSISTENCE_FAILED. The ORDER 2 cause was a HYPOTHESIS at that time (deadlock victim hidden by error translation: the earlier waiter's deadlock_timeout fires first). These tests
 * keep the lock-mode probes and the two orders, now against the CORRECTED architecture (D57: Course FOR KEY SHARE first in publication; the standalone service acquires it itself).
 *
 * POST-FIX EXPECTATIONS (approved contracts, not forced outcomes). No deadlock in either order, proven two independent ways: the classified ORIGINAL errors (D61, captured at the
 * transaction-client boundary before translation) contain no 40P01, AND pg_stat_database.deadlocks did not move. ORDER 1: publication commits, then approval commits. ORDER 2: approval
 * commits first; publication then follows the EXISTING dependency contract (D60): refused with SNAPSHOT_CHANGED when the approved script was staled (changed dependency), published
 * when the dependency is unchanged and eligible (an outline fork with an identical lesson keeps the script APPROVED). Nothing is forced either way.
 *
 * OPT-IN and DEDICATED: SLIDE_PLAN_DB_TEST_URL must name slideplan_r<N>_c<M>_test[_suffix] on a loopback host with every migration applied, or the suite fails visibly before any
 * connection. SlidePlanVersion is append-only: this suite leaves its uniquely named rows behind (f70-<8hex>) in the throwaway database and never deletes them.
 *
 * DETERMINISM. One real transaction is PARKED at an exact statement (a gate inside the session's transaction wrapper, released explicitly); the other session is then started and
 * OBSERVED waiting on a lock through pg_stat_activity (wait_event_type = 'Lock'). No sleep decides an order. Direct SQL only for fixtures, observation and assertions.
 */
const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.5-Fix1 (F70)", setup);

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
const isNowaitConflict = (e: unknown) => {
  const { code, text } = dbError(e);
  return code === "55P03" || /could not obtain lock/i.test(text);
};
const MAX_TEMP_SESSIONS_PER_TEST = 3; // parked holder + competing session + one spare (admin and probe are suite-level)

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.5-Fix1 F70 outline approval vs Slide Plan publication (real Postgres, prepared; not run by the implementer)", () => {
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

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Fixture
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  interface Fx { userId: string; wsId: string; courseId: string; lessonId: string; scriptId: string; outline1Id: string; outline2Id: string; jobId: string }

  /** Funded workspace, course with APPROVED outline 1, a lesson with an APPROVED script under it, a RUNNING slide_plan job bound to that lesson, and an IN_REVIEW outline 2 ready for real approval. */
  async function fixture(o: { lineage?: boolean } = {}): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `f70-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `f70-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `f70-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1_000_000, reservedCredits: 0 } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    const outline1 = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o1", status: "APPROVED" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline1.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline1.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: mockApprovedScript().sections } } });
    await admin.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, lastScriptVersionNumber: 1 } });
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline1.id } });
    const outline2 = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: 3_000_000 + Math.floor(Math.random() * 1e6), title: "o2", status: "IN_REVIEW" } });
    const mod2 = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline2.id, order: 1, title: "m" } });
    // B5.6-Fix1 fixture correction: outline 2's module carries the SAME title as outline 1's (D72: the resolved module title is a generation input), so `lineage` is a genuinely UNCHANGED dependency.
    // lineage = an UNCHANGED eligible dependency: outline 2 carries a fork of the lesson with an identical signature (title / objective / duration / topics), so the lesson-level diff
    // (staleDownstreamForSupersededOutline) finds nothing changed and the approved script stays APPROVED. Without it, outline 2 has no lineage and the coarse cascade stales the script.
    if (o.lineage) await admin.lesson.create({ data: { courseId: course.id, moduleId: mod2.id, order: 1, title: "l", forkedFromId: lesson.id } });
    const quote = await admin.generationQuote.create({ data: { workspaceId: ws.id, courseId: course.id, stage: "slide_plan", estimatedCredits: 1, costDriversJson: {}, expiresAt: new Date(Date.now() + 3_600_000) } });
    const job = await admin.generationJob.create({ data: { courseId: course.id, userId: user.id, stage: "slide_plan", status: "RUNNING", inputSnapshot: { lessonId: lesson.id }, quoteId: quote.id, idempotencyKey: `f70-${n}` } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, lessonId: lesson.id, scriptId: script.id, outline1Id: outline1.id, outline2Id: outline2.id, jobId: job.id };
  }

  const MOCK_SCRIPT_ID = mockApprovedScript().scriptVersionId;
  const bind = (slides: unknown, id: string): unknown => JSON.parse(JSON.stringify(slides).split(MOCK_SCRIPT_ID).join(id));
  function publicationInput(fx: Fx) {
    const scriptInput = buildApprovedScriptInput(fx.scriptId, { sections: mockApprovedScript().sections });
    const fingerprint = fingerprintScript(scriptInput);
    const slides = bind(mockPlanCaseA(), fx.scriptId) as unknown[];
    const validation = validateAssembledPlan(slides, scriptInput);
    const ids = validation.reviewItems.map((i) => i.id);
    return {
      generationJobId: fx.jobId,
      lessonId: fx.lessonId,
      expectedScriptVersionId: fx.scriptId,
      expectedScriptFingerprint: fingerprint,
      stageResult: {
        kind: "success" as const,
        planStatus: "PLAN_READY" as const,
        lessonId: fx.lessonId,
        versions: { promptVersion: "f70-prompt-v1", scriptVersionId: fx.scriptId, scriptFingerprint: fingerprint },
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
  const publish = (client: PrismaClient, fx: Fx) => persistSlidePlanStageResult(client, { workspaceId: fx.wsId, courseId: fx.courseId }, publicationInput(fx));
  const approve = (client: PrismaClient, fx: Fx) => as(client, () => approveOutlineVersion(fx.wsId, fx.courseId, fx.outline2Id, fx.userId));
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

  /** Observation: can ANOTHER session take FOR KEY SHARE on the Course row right now? false means the holder has FOR UPDATE (the only mode that conflicts with KEY SHARE). */
  const keyShareAvailable = async (courseId: string): Promise<boolean> => {
    try {
      await probe.$queryRaw`SELECT "id" FROM "Course" WHERE "id" = ${courseId} FOR KEY SHARE NOWAIT`;
      return true;
    } catch (e) {
      if (isNowaitConflict(e)) return false;
      throw e;
    }
  };
  /** Observation: can ANOTHER session take FOR NO KEY UPDATE on the Course row right now? false means ANY writer lock is held. */
  const noKeyUpdateAvailable = async (courseId: string): Promise<boolean> => {
    try {
      await probe.$queryRaw`SELECT "id" FROM "Course" WHERE "id" = ${courseId} FOR NO KEY UPDATE NOWAIT`;
      return true;
    } catch (e) {
      if (isNowaitConflict(e)) return false;
      throw e;
    }
  };

  const finalState = async (fx: Fx) => {
    const [course, plans, script, job, outline2] = await Promise.all([
      admin.course.findUniqueOrThrow({ where: { id: fx.courseId } }),
      admin.slidePlanVersion.count({ where: { generationJobId: fx.jobId } }),
      admin.scriptVersion.findUniqueOrThrow({ where: { id: fx.scriptId } }),
      admin.generationJob.findUniqueOrThrow({ where: { id: fx.jobId } }),
      admin.outlineVersion.findUniqueOrThrow({ where: { id: fx.outline2Id } }),
    ]);
    return { pointer: course.approvedOutlineVersionId, plans, scriptStatus: script.status, jobStatus: job.status, outline2Status: outline2.status };
  };

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Lock-mode observations (REAL statements, REAL PostgreSQL; independent of any deadlock outcome)
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  it("LOCK MODE 1: right after its Course lock statement the outline approval holds FOR NO KEY UPDATE only (a FOR KEY SHARE probe is NOT blocked; a FOR NO KEY UPDATE probe is)", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const a = parkAt(session(), parked, go, { rawIncludes: ["FOR NO KEY UPDATE"] });
    const op = track(settle(approve(a, fx)));
    await parked.promise;
    expect(await keyShareAvailable(fx.courseId)).toBe(true);
    expect(await noKeyUpdateAvailable(fx.courseId)).toBe(false);
    go.open();
    expect((await op).ok).toBe(true);
  }, 30_000);

  it("LOCK MODE 2: after the Course.approvedOutlineVersionId pointer update the outline approval holds FOR UPDATE (a FOR KEY SHARE probe IS blocked): the unique pointer column upgrades the lock", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const a = parkAt(session(), parked, go, { call: ["course", "update"] });
    const op = track(settle(approve(a, fx)));
    await parked.promise;
    const keyShareFree = await keyShareAvailable(fx.courseId);
    go.open();
    await op;
    // CONFIRMED when false: the pointer update takes FOR UPDATE. When true, the lock is NOT upgraded and the order tests below cannot deadlock on the Course row.
    expect(keyShareFree).toBe(false);
  }, 30_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Both orders with the REAL services (post-fix contract; see the header for the confirmed PRE-fix evidence)
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  /** Independent deadlock evidence: the database-wide counter of detected deadlocks. A dedicated, otherwise idle database makes a delta attributable to the controlled session pair. */
  const deadlockCount = async (): Promise<number> => Number((await probe.$queryRaw<{ n: bigint | number }[]>`SELECT deadlocks AS "n" FROM pg_stat_database WHERE datname = current_database()`)[0]!.n);

  it("ORDER 1 (publication parked after its Lesson FOR UPDATE, then the REAL outline approval): no deadlock; the approval WAITS for the publication's Course KEY SHARE, then both complete; settlement, publication and the pointer are consistent", async () => {
    const fx = await fixture();
    const log = new DiagnosticLog();
    const before = await deadlockCount();
    const parked = new Gate();
    const go = new Gate();
    const pubSession = session();
    const appSession = session();
    const appPid = await pidOf(appSession);
    const pub = track(settle(publish(recordingClient(parkAt(pubSession, parked, go, { rawIncludes: ['"Lesson"', "FOR UPDATE"] }), log, "publication"), fx)));
    await parked.promise; // publication holds Course KEY SHARE (taken FIRST), the job row, ScriptVersion FOR SHARE and Lesson FOR UPDATE
    const app = track(settle(approve(recordingClient(appSession, log, "approval"), fx)));
    await waitBlocked(appPid, "outline approval waiting at its unique-pointer upgrade for the publication's Course KEY SHARE");
    go.open(); // publication now inserts the SlidePlanVersion and commits; nothing it still needs is held by the approval
    const [p, a] = await Promise.all([pub, app]);
    expect({ publication: p.ok, approval: a.ok, diagnostics: log.summary() }).toEqual({ publication: true, approval: true, diagnostics: "(none)" });
    expect(log.has("PG_40P01_DEADLOCK")).toBe(false);
    expect(await deadlockCount()).toBe(before);
    const s = await finalState(fx);
    expect(s.pointer).toBe(fx.outline2Id);
    expect(s.plans).toBe(1);
    expect(s.outline2Status).toBe("APPROVED");
    expect(s.scriptStatus).toBe("STALE"); // the approval's cascade ran AFTER the publication committed: the plan stays as a historical row, the script is staled
  }, 60_000);

  it("ORDER 2 (outline approval parked after its pointer update, then the REAL publication) with a CHANGED dependency: no deadlock; publication is REFUSED through the existing SNAPSHOT_CHANGED contract; nothing is published", async () => {
    const fx = await fixture();
    const log = new DiagnosticLog();
    const before = await deadlockCount();
    const parked = new Gate();
    const go = new Gate();
    const pubSession = session();
    const pubPid = await pidOf(pubSession);
    const app = track(settle(approve(recordingClient(parkAt(session(), parked, go, { call: ["course", "update"] }), log, "approval"), fx)));
    await parked.promise; // approval holds Course FOR UPDATE (LOCK MODE 2) and has not staled the scripts yet
    const pub = track(settle(publish(recordingClient(pubSession, log, "publication"), fx)));
    await waitBlocked(pubPid, "publication waiting for Course FOR KEY SHARE as its FIRST lock, holding nothing else");
    go.open(); // approval stales the script (no SHARE is held by the waiting publication), commits, and releases the Course row
    const [p, a] = await Promise.all([pub, app]);
    const label = !p.ok ? classifyError(p.error) : null;
    expect({ approval: a.ok, publicationRefusedAs: label }).toEqual({ approval: true, publicationRefusedAs: "APP_SNAPSHOT_CHANGED" });
    expect(log.has("PG_40P01_DEADLOCK")).toBe(false);
    expect(await deadlockCount()).toBe(before);
    const s = await finalState(fx);
    expect({ pointer: s.pointer, plans: s.plans, scriptStatus: s.scriptStatus }).toEqual({ pointer: fx.outline2Id, plans: 0, scriptStatus: "STALE" });
  }, 60_000);

  it("ORDER 2 with an UNCHANGED eligible dependency (outline fork with an identical lesson): no deadlock; the approval commits and the publication is NOT refused: one plan, the script stays APPROVED", async () => {
    const fx = await fixture({ lineage: true });
    const log = new DiagnosticLog();
    const before = await deadlockCount();
    const parked = new Gate();
    const go = new Gate();
    const pubSession = session();
    const pubPid = await pidOf(pubSession);
    const app = track(settle(approve(recordingClient(parkAt(session(), parked, go, { call: ["course", "update"] }), log, "approval"), fx)));
    await parked.promise;
    const pub = track(settle(publish(recordingClient(pubSession, log, "publication"), fx)));
    await waitBlocked(pubPid, "publication waiting for Course FOR KEY SHARE");
    go.open();
    const [p, a] = await Promise.all([pub, app]);
    expect({ publication: p.ok, approval: a.ok, diagnostics: log.summary() }).toEqual({ publication: true, approval: true, diagnostics: "(none)" });
    expect(await deadlockCount()).toBe(before);
    const s = await finalState(fx);
    expect({ pointer: s.pointer, plans: s.plans, scriptStatus: s.scriptStatus }).toEqual({ pointer: fx.outline2Id, plans: 1, scriptStatus: "APPROVED" });
  }, 60_000);
});
