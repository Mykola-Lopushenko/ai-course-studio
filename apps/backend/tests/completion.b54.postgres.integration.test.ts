import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dbError, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

/** Application services read the default Prisma singleton; it is routed PER ASYNC CALL CHAIN to an explicit single-connection session client (same technique as A.4B.2 / A.4B.3 / B5.3). */
const routing = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AsyncLocalStorage: ALS } = require("node:async_hooks") as typeof import("node:async_hooks");
  return new ALS<Record<string | symbol, unknown>>();
});
/** Provider / render call counters: the proof that completion (and its retries) never repeats a provider call. */
const calls = vi.hoisted(() => ({ provider: 0, voice: 0, video: 0 }));
/** D75 (B5.6-Fix2): the production preflight now refuses a superseded basis BEFORE any external call, so a "dependency changed, the paid result is born STALE" scenario must change the dependency DURING the external
 *  (provider / renderer) call. `hooks.during` runs exactly once inside the first external call, i.e. after the preflight succeeded and before completion starts. The preflight is never bypassed. */
const hooks = vi.hoisted(() => ({ during: null as null | (() => Promise<void>) }));
const runDuring = async () => {
  const d = hooks.during;
  hooks.during = null;
  if (d) await d();
};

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
// Script generation gets a fixed valid result; every other generic stage keeps the REAL deterministic mock provider (slides builds from the frozen scriptSections).
vi.mock("../src/providers/ai/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/providers/ai/registry")>();
  return {
    ...original,
    getAiProvider: (name: string) => {
      const real = original.getAiProvider(name);
      return {
        ...real,
        generate: async (input: { stage: string; payload: Record<string, unknown> }) => {
          calls.provider += 1;
          await runDuring();
          if (input.stage === "script") {
            return { output: { lessonTitle: "Generated", objectives: ["o"], sections: [{ heading: "H", content: "Generated narration." }] }, actualCreditsUsed: 10 };
          }
          return real.generate(input as never);
        },
      };
    },
  };
});
// Voice / video: no real TTS, FFmpeg or storage. The fixed result is exactly what the real runners return (storage metadata + the staged key); the handler persists the Artifact row.
vi.mock("../src/modules/voice/voice.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/modules/voice/voice.service")>();
  return {
    ...original,
    runVoiceGeneration: async () => {
      calls.voice += 1;
      await runDuring();
      const storageKey = `b54-voice-${Math.random().toString(36).slice(2)}.mp3`;
      return { result: { output: { storageKey, mimeType: "audio/mpeg", size: 10, checksum: "b54", durationSeconds: 1 }, actualCreditsUsed: 10 }, storageKey };
    },
  };
});
vi.mock("../src/modules/video/video.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/modules/video/video.service")>();
  return {
    ...original,
    runVideoGeneration: async () => {
      calls.video += 1;
      await runDuring();
      const storageKey = `b54-video-${Math.random().toString(36).slice(2)}.mp4`;
      return { result: { output: { storageKey, mimeType: "video/mp4", size: 10, checksum: "b54", durationSeconds: 1 }, actualCreditsUsed: 10 }, storageKey };
    },
  };
});

import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";
import { claimNextJob, recoverStaleRunningJobOutcome, runClaimedJob } from "../src/modules/generation/generation.worker";
import { cancelGenerationJob, createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { archiveCourse } from "../src/modules/courses/courses.service";
import { ResolutionUnauthorizedError, issueHostAuthority, resolveHeldJob } from "../src/modules/generation/operatorHoldResolution";
import { approveOutlineVersion } from "../src/modules/outline/outline.service";
import { approveScriptVersion } from "../src/modules/scripts/scripts.service";
import { approveStrategyVersion } from "../src/modules/strategy/strategy.service";
import { approveSlideDeckVersion } from "../src/modules/slides/slides.service";

/**
 * UX-3C.5A.4B.5.4 REAL-POSTGRES tests of dependent-stage completion (script, slides, voice, video). PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ with the full migration history applied.
 *
 * WHAT IS FULL WORKER INTEGRATION: every test drives the REAL `runClaimedJob` (ownership fence, Course-first completion, validation, handler, settlement) against real tables, with the REAL
 * approval services as the competing writers. WHAT IS SIMULATED: the provider (a fixed script result; the real deterministic mock for slides), voice / video rendering and storage (fixed result,
 * no file), and, for the script stage, outline replacement (a direct `Course.approvedOutlineVersionId` update standing in for the Course-locked outline writer).
 *
 * DETERMINISM. Jobs are inserted directly as RUNNING with a RESERVE already booked (what createGenerationJob leaves). "Blocked" is OBSERVED on an independent probe session (pg_stat_activity).
 * ORDER A (dependency change commits first) is sequential and exact. ORDER B (publication commits first) parks the completion MID-BODY - after the Course lock, job fence and validation - by an
 * uncommitted conflicting unique key (lessonId, version) held by another session; the real approval is then observed queued behind the Course lock, and the holder rolls back. The ONE intrinsic
 * wait is the retry-exhaustion test (real backoff sleeps + the 3 s lock timeouts).
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.4", setup);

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
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = INTAKE_TRANSACTION_OPTIONS.timeout - 2_000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}
const isDeadlock = (e: unknown) => {
  const { code, text } = dbError(e);
  return code === "40P01" || /deadlock detected/i.test(text);
};

type Stage = "script" | "slides" | "voice" | "video";
const STAGES: Stage[] = ["script", "slides", "voice", "video"];
const RESERVED = 100;

/**
 * D54. The MOST temporary single-connection sessions any ONE test holds at the same time (they are released after each test): "[slides/voice/video] queued together behind the Course lock" runs
 * three stage iterations in one test, each holding three sessions (lock holder, worker, writer) = 9. Every other test holds at most 6 (the held-job lifecycle test). The suite-level admin and probe
 * clients are already connected (and counted as in use) when the capacity is checked. If this test structure changes, update this number with it.
 */
const MAX_TEMP_SESSIONS_PER_TEST = 9;

/**
 * D53. A readable, secret-free description of a failure: the error class, the Prisma / PostgreSQL code when there is one, and the first meaningful non-empty line of the message (Prisma messages begin with a
 * blank line, an "Invalid `prisma.x.y()` invocation" header, a file:line:col location and a numbered code excerpt, all skipped). Connection URLs and password-like fragments are redacted; no environment value is ever included.
 */
function describeError(e: unknown): string {
  const err = e as { name?: unknown; code?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
  const cls = typeof err === "object" && err !== null && err.constructor && typeof err.constructor.name === "string" ? err.constructor.name : typeof e;
  const code = typeof err?.code === "string" ? err.code : typeof err?.meta?.code === "string" ? err.meta.code : "";
  const raw = typeof err?.message === "string" ? err.message : String(e ?? "");
  const line =
    raw
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !/^invalid `.*invocation/i.test(l) && !/^(?:[a-z]:\\|\/).*:\d+:\d+$/i.test(l) && !/^(?:→\s*)?\d+\s/.test(l) && !/^[→│]/.test(l)) ?? raw.trim().split("\n")[0] ?? "";
  const safe = line
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]+/gi, "[redacted-url]")
    .replace(/(password|passwd|pwd|secret|token)\s*[=:]\s*\S+/gi, "$1=[redacted]")
    .slice(0, 240);
  return `${cls}${code ? ` [${code}]` : ""}: ${safe || "(no message)"}`;
}

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.4 dependent-stage completion (real Postgres + real worker path, prepared; not run by the implementer)", () => {
  /** Suite-level clients (admin, probe): live until the final cleanup. */
  const clients: PrismaClient[] = [];
  /** Per-test temporary clients (D52): disconnected and dropped in afterEach; anything left over is disconnected defensively in afterAll. */
  const temp: PrismaClient[] = [];
  let admin: PrismaClient;
  let probe: PrismaClient;
  const created = { users: [] as string[], workspaces: [] as string[], courses: [] as string[] };
  const inflight: Promise<unknown>[] = [];
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.push(p.then(() => undefined, () => undefined));
    return p;
  };
  const start = <T>(fn: () => Promise<T>): Promise<T> => track(new Promise<T>((resolve, reject) => void fn().then(resolve, reject)));
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    temp.push(c);
    return c;
  };
  const as = <T>(client: PrismaClient, fn: () => Promise<T>): Promise<T> => routing.run(client as unknown as Record<string | symbol, unknown>, fn);
  /** MUST be awaited BEFORE the operation that will occupy this single-connection session starts. */
  const pidOf = async (c: PrismaClient): Promise<number> => (await c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  const isBlocked = async (pid: number) => (await probe.$queryRaw<{ t: string | null }[]>`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${pid}`)[0]?.t === "Lock";
  const waitBlocked = (pid: number, what: string) => waitUntil(() => isBlocked(pid), `session ${pid} blocked on a lock (${what})`);

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    clients.push(admin, probe);
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
    // D54 capacity preflight, on the existing isolated-database client. max_connections and the reserved slots are SERVER-wide, and so is the usage (all databases, client backends only; admin and probe
    // are already counted). Fails clearly BEFORE any fixture exists. It changes no configuration, pool limit or timeout.
    const [cap] = await admin.$queryRaw<{ max: number; reserved: number; used: number }[]>`
      SELECT current_setting('max_connections')::int AS max,
             current_setting('superuser_reserved_connections')::int AS reserved,
             (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type = 'client backend') AS used`;
    const free = cap!.max - cap!.reserved - cap!.used;
    if (free < MAX_TEMP_SESSIONS_PER_TEST) {
      throw new Error(
        `PostgreSQL connection capacity is insufficient for this suite: max_connections=${cap!.max}, superuser_reserved_connections=${cap!.reserved}, in use=${cap!.used}, free=${free}, ` +
          `required by the most demanding single test=${MAX_TEMP_SESSIONS_PER_TEST}. Close other database sessions (or run when the server is idle) and retry; nothing was created.`,
      );
    }
  });
  afterEach(async () => {
    // D52. Order: release every gate, await every tracked operation (bounded), disconnect the temporary clients of THIS test, restore mocks. Runs after passing and failing tests alike; each step is
    // isolated so one failure never skips the others, and every failure is reported (thrown at the end), never swallowed.
    const problems: string[] = [];
    let settled = true;
    try {
      for (const g of liveGates.splice(0)) g.open();
      const pending = Promise.allSettled(inflight.splice(0));
      const DEADLINE = Symbol("deadline");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([pending, new Promise<symbol>((r) => (timer = setTimeout(() => r(DEADLINE), 8_000)))]);
      if (timer) clearTimeout(timer);
      if (outcome === DEADLINE) {
        settled = false;
        problems.push("tracked operations were still running after 8 s; this test's clients were NOT disconnected (they are kept for the final cleanup)");
      }
    } catch (e) {
      settled = false;
      problems.push(`awaiting tracked operations failed: ${describeError(e)}`);
    }
    try {
      if (settled) {
        const batch = temp.splice(0); // dropped from the tracking collection whether or not the disconnect succeeds (a failure is reported below)
        const results = await Promise.allSettled(batch.map((c) => c.$disconnect()));
        results.forEach((r, i) => {
          if (r.status === "rejected") problems.push(`temporary client #${i} did not disconnect: ${describeError(r.reason)}`);
        });
      }
    } catch (e) {
      problems.push(`disconnecting temporary clients failed: ${describeError(e)}`);
    } finally {
      try {
        vi.restoreAllMocks();
      } catch (e) {
        problems.push(`restoring mocks failed: ${describeError(e)}`);
      }
      calls.provider = calls.voice = calls.video = 0;
      hooks.during = null;
    }
    if (problems.length > 0) throw new Error(`afterEach cleanup problems: ${problems.join("; ")}`);
  });
  afterAll(async () => {
    const problems: string[] = [];
    const run = async (label: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        problems.push(`${label}: ${describeError(e)}`);
      }
    };
    const ids = { in: created.courses };
    await run("pointers", () =>
      admin.lesson.updateMany({
        where: { courseId: ids },
        data: { approvedScriptVersionId: null, currentScriptVersionId: null, approvedSlideDeckVersionId: null, approvedAudioVersionId: null, approvedVideoVersionId: null },
      }),
    );
    await run("course pointers", () => admin.course.updateMany({ where: { id: ids }, data: { approvedOutlineVersionId: null, approvedStrategyVersionId: null } }));
    await run("approvals", () => admin.approval.deleteMany({ where: { userId: { in: created.users } } }));
    await run("ledger", () => admin.creditLedgerEntry.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("videos", () => admin.videoVersion.deleteMany({ where: { courseId: ids } }));
    await run("audio", () => admin.audioVersion.deleteMany({ where: { courseId: ids } }));
    await run("decks", () => admin.slideDeckVersion.deleteMany({ where: { courseId: ids } }));
    await run("scripts", () => admin.scriptVersion.deleteMany({ where: { courseId: ids } }));
    await run("jobs", () => admin.generationJob.deleteMany({ where: { courseId: ids } }));
    await run("quotes", () => admin.generationQuote.deleteMany({ where: { courseId: ids } }));
    await run("artifacts", () => admin.artifact.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("balances", () => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("lessons", () => admin.lesson.deleteMany({ where: { courseId: ids } }));
    await run("modules", () => admin.module.deleteMany({ where: { courseId: ids } }));
    await run("outlines", () => admin.outlineVersion.deleteMany({ where: { courseId: ids } }));
    await run("strategy selections", () => admin.strategyVersion.updateMany({ where: { courseId: ids }, data: { selectedOptionId: null } }));
    await run("strategy options", () => admin.strategyOption.deleteMany({ where: { strategyVersion: { courseId: ids } } }));
    await run("strategies", () => admin.strategyVersion.deleteMany({ where: { courseId: ids } }));
    await run("canonicals", () => admin.canonicalBriefVersion.deleteMany({ where: { courseId: ids } }));
    await run("snapshots", () => admin.courseBriefVersion.deleteMany({ where: { courseId: ids } }));
    await run("courses", () => admin.course.deleteMany({ where: { id: ids } }));
    await run("workspaces", () => admin.workspace.deleteMany({ where: { id: { in: created.workspaces } } }));
    await run("users", () => admin.user.deleteMany({ where: { id: { in: created.users } } }));
    // Final defensive cleanup: any temporary client still tracked (a test whose own cleanup could not run) plus the suite-level admin and probe, each disconnected independently.
    const everything = [...temp.splice(0).map((c) => ({ label: "temporary client", c })), ...clients.map((c, i) => ({ label: i === 0 ? "admin client" : i === 1 ? "probe client" : `client #${i}`, c }))];
    const results = await Promise.allSettled(everything.map((x) => x.c.$disconnect()));
    results.forEach((r, i) => r.status === "rejected" && problems.push(`${everything[i]!.label} did not disconnect cleanly: ${describeError(r.reason)}`));
    if (problems.length > 0) throw new Error(`afterAll cleanup problems: ${problems.join("; ")}`);
  }, 60_000);

  interface Fx { userId: string; wsId: string; courseId: string }
  interface Chain { strategyA: string | null; strategyB: string | null; lessonId: string; moduleId: string; outlineId: string; canonicalId: string; scriptId: string; script2Id: string; deckId: string; deck2Id: string; audioId: string; videoId: string }

  /** Approved chain (script 1 -> deck 1 + audio 1 -> video 1), a second IN_REVIEW script and deck, and a funded workspace (1000 credits). */
  /** strategies: NONE (no strategy rows, outline records null); OUTLINE_A (strategy A approved, the outline recorded A, B ready to replace it); NULL_OUTLINE (strategies exist, the outline recorded NO strategy: explicit null). */
  async function fixture(strategies: "NONE" | "OUTLINE_A" | "NULL_OUTLINE" = "NONE"): Promise<{ fx: Fx; c: Chain }> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `b54-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `b54-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `b54-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    let strategyA: string | null = null;
    let strategyB: string | null = null;
    if (strategies !== "NONE") {
      const a = await admin.strategyVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: 1, strategyJson: {}, approvalStatus: "APPROVED", approvedAt: new Date() } });
      const b = await admin.strategyVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: 2, strategyJson: {}, approvalStatus: "IN_REVIEW" } });
      const opt = await admin.strategyOption.create({ data: { strategyVersionId: b.id, label: "b", generatedContentJson: {} } });
      await admin.strategyVersion.update({ where: { id: b.id }, data: { selectedOptionId: opt.id } });
      await admin.course.update({ where: { id: course.id }, data: { approvedStrategyVersionId: a.id } });
      strategyA = a.id;
      strategyB = b.id;
    }
    const outline = await admin.outlineVersion.create({
      data: { courseId: course.id, canonicalBriefVersionId: canonical.id, strategyVersionId: strategies === "OUTLINE_A" ? strategyA : null, version: Math.floor(Math.random() * 1e6), title: "o", status: "APPROVED" },
    });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const content = { lessonTitle: "l", content: "Narration text for the completion tests.", sections: [], sourceReferences: [] };
    const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", contentJson: content } });
    const script2 = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 2, status: "IN_REVIEW", contentJson: content } });
    const deck = await admin.slideDeckVersion.create({ data: { lessonId: lesson.id, courseId: course.id, scriptVersionId: script.id, version: 1, status: "APPROVED", slideJson: { slides: [] } } });
    const deck2 = await admin.slideDeckVersion.create({ data: { lessonId: lesson.id, courseId: course.id, scriptVersionId: script.id, version: 2, status: "IN_REVIEW", slideJson: { slides: [] } } });
    const audio = await admin.audioVersion.create({ data: { lessonId: lesson.id, courseId: course.id, scriptVersionId: script.id, version: 1, status: "APPROVED" } });
    const video = await admin.videoVersion.create({ data: { lessonId: lesson.id, courseId: course.id, deckVersionId: deck.id, audioVersionId: audio.id, version: 1, status: "IN_REVIEW" } });
    await admin.lesson.update({
      where: { id: lesson.id },
      data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, approvedSlideDeckVersionId: deck.id, approvedAudioVersionId: audio.id, lastScriptVersionNumber: 2 },
    });
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline.id } });
    return {
      fx: { userId: user.id, wsId: ws.id, courseId: course.id },
      c: { strategyA, strategyB, lessonId: lesson.id, moduleId: mod.id, outlineId: outline.id, canonicalId: canonical.id, scriptId: script.id, script2Id: script2.id, deckId: deck.id, deck2Id: deck2.id, audioId: audio.id, videoId: video.id },
    };
  }

  const stageInputFor = (stage: Stage, c: Chain): Record<string, unknown> => {
    switch (stage) {
      case "script":
        return { lessonId: c.lessonId, moduleId: c.moduleId, outlineVersionId: c.outlineId, canonicalBriefVersionId: c.canonicalId, strategyVersionId: null, lessonTitle: "l" };
      case "slides":
        return { lessonId: c.lessonId, scriptVersionId: c.scriptId, strategyVersionId: null, lessonTitle: "l", scriptSections: [{ id: "section-1", heading: "H", content: "Body." }] };
      case "voice":
        return { lessonId: c.lessonId, scriptVersionId: c.scriptId, voiceId: "mock-voice-alex" };
      case "video":
        return { lessonId: c.lessonId, deckVersionId: c.deckId, audioVersionId: c.audioId };
    }
  };

  /** What createGenerationJob leaves behind for an accepted job: quote, RUNNING job with an immutable snapshot, 100 credits reserved, one RESERVE ledger entry. */
  async function acceptedJob(fx: Fx, c: Chain, stage: Stage, mutateSnapshot?: (s: Record<string, unknown>) => Record<string, unknown>) {
    const stageInput = mutateSnapshot ? mutateSnapshot(stageInputFor(stage, c)) : stageInputFor(stage, c);
    const snapshot = { stageInput } as unknown as Prisma.InputJsonObject; // JSON-typed evidence (typing only)
    const quote = await admin.generationQuote.create({
      data: { workspaceId: fx.wsId, courseId: fx.courseId, stage, estimatedCredits: RESERVED, costDriversJson: snapshot, expiresAt: new Date(Date.now() + 3_600_000) },
    });
    const job = await admin.generationJob.create({
      data: { courseId: fx.courseId, userId: fx.userId, stage, quoteId: quote.id, idempotencyKey: `b54-${randomUUID().slice(0, 8)}`, status: "RUNNING", claimedAt: new Date(), provider: "mock", inputSnapshot: snapshot },
    });
    await admin.workspaceCreditBalance.update({ where: { workspaceId: fx.wsId }, data: { availableCredits: 1000 - RESERVED, reservedCredits: RESERVED } });
    await admin.creditLedgerEntry.create({ data: { workspaceId: fx.wsId, type: "RESERVE", amount: RESERVED, jobId: job.id, quoteId: quote.id } });
    return job;
  }
  const runJob = (s: PrismaClient, jobId: string) => as(s, async () => runClaimedJob(await admin.generationJob.findUniqueOrThrow({ where: { id: jobId } })));

  const financial = async (fx: Fx) => {
    const entries = await admin.creditLedgerEntry.findMany({ where: { workspaceId: fx.wsId }, orderBy: { createdAt: "asc" } });
    const sum = (t: string) => entries.filter((e) => e.type === t).reduce((a, e) => a + e.amount, 0);
    const bal = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } });
    return { reserve: sum("RESERVE"), charge: sum("CHARGE"), release: sum("RELEASE"), n: entries.length, available: bal.availableCredits, reserved: bal.reservedCredits };
  };
  /** Exact settlement of one accepted job: reserve = charge + release, nothing still reserved, available = 1000 - charge. */
  const expectSettled = async (fx: Fx, jobId: string, expectCharge: "SOME" | "ZERO") => {
    const f = await financial(fx);
    expect(f.reserve).toBe(RESERVED);
    expect(f.charge + f.release).toBe(RESERVED);
    expect(f.reserved).toBe(0);
    expect(f.available).toBe(1000 - f.charge);
    if (expectCharge === "ZERO") expect(f.charge).toBe(0);
    else expect(f.charge).toBeGreaterThan(0);
    const job = await admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
    if (job.status === "SUCCEEDED") expect(job.actualCreditsUsed).toBe(f.charge);
    return f;
  };
  const jobOf = (id: string) => admin.generationJob.findUniqueOrThrow({ where: { id } });

  const versionRow = async (stage: Stage, id: string) => {
    switch (stage) {
      case "script": return admin.scriptVersion.findUniqueOrThrow({ where: { id } });
      case "slides": return admin.slideDeckVersion.findUniqueOrThrow({ where: { id } });
      case "voice": return admin.audioVersion.findUniqueOrThrow({ where: { id } });
      case "video": return admin.videoVersion.findUniqueOrThrow({ where: { id } });
    }
  };
  const versionCount = async (stage: Stage, c: Chain) => {
    switch (stage) {
      case "script": return admin.scriptVersion.count({ where: { lessonId: c.lessonId } });
      case "slides": return admin.slideDeckVersion.count({ where: { lessonId: c.lessonId } });
      case "voice": return admin.audioVersion.count({ where: { lessonId: c.lessonId } });
      case "video": return admin.videoVersion.count({ where: { lessonId: c.lessonId } });
    }
  };
  const pointers = async (c: Chain) => {
    const l = await admin.lesson.findUniqueOrThrow({ where: { id: c.lessonId } });
    return { approvedScript: l.approvedScriptVersionId, currentScript: l.currentScriptVersionId, deck: l.approvedSlideDeckVersionId, audio: l.approvedAudioVersionId, video: l.approvedVideoVersionId, last: l.lastScriptVersionNumber };
  };
  /** The REAL writer that supersedes the stage's dependency basis (script: a direct stand-in for the Course-locked outline writer). */
  const supersede = async (stage: Stage, s: PrismaClient, fx: Fx, c: Chain): Promise<void> => {
    if (stage === "script") {
      await admin.course.update({ where: { id: fx.courseId }, data: { approvedOutlineVersionId: null } });
    } else if (stage === "video") {
      await as(s, () => approveSlideDeckVersion(fx.wsId, fx.courseId, c.lessonId, c.deck2Id));
    } else {
      await as(s, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id));
    }
  };
  const artifactCount = (fx: Fx) => admin.artifact.count({ where: { workspaceId: fx.wsId } });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  for (const stage of STAGES) {
    it(`[${stage}] CURRENT basis: published IN_REVIEW, job SUCCEEDED, exact ordinary settlement, approved pointers untouched`, async () => {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      const before = await pointers(c);
      await runJob(session(), job.id);
      const done = await jobOf(job.id);
      expect(done.status).toBe("SUCCEEDED");
      expect((await versionRow(stage, done.targetId!)).status).toBe("IN_REVIEW");
      await expectSettled(fx, job.id, "SOME");
      const after = await pointers(c);
      const norm = (p: typeof after) => (stage === "script" ? { ...p, currentScript: null, last: null } : p); // a current script legitimately moves the current pointer and the counter
      expect(norm(after)).toEqual(norm(before));
      if (stage === "script") expect(after.currentScript).toBe(done.targetId); // a current script becomes the current pointer (unchanged behavior)
      expect(calls.provider + calls.voice + calls.video).toBe(1);
    }, 60_000);

    it(`[${stage}] ORDER A (dependency change commits DURING the external call, after the preflight): the later publication is BORN STALE, kept and paid; no pointer moved by the publication; Artifact retained; no refund`, async () => {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      const s = session();
      let pointersBefore!: Awaited<ReturnType<typeof pointers>>;
      let countBefore = 0;
      hooks.during = async () => {
        await supersede(stage, s, fx, c); // the REAL writer commits while the provider / renderer is running
        pointersBefore = await pointers(c);
        countBefore = await versionCount(stage, c);
      };
      await runJob(s, job.id);
      expect(hooks.during).toBeNull(); // the external call really ran (the preflight passed)
      const done = await jobOf(job.id);
      expect(done.status).toBe("SUCCEEDED");
      const row = await versionRow(stage, done.targetId!);
      expect(row.status).toBe("STALE");
      expect(await versionCount(stage, c)).toBe(countBefore + 1);
      const f = await expectSettled(fx, job.id, "SOME");
      expect(f.release).toBe(RESERVED - f.charge); // ordinary reconciliation, NOT a full release
      expect(f.charge).toBeGreaterThan(0);
      const pointersAfter = await pointers(c);
      if (stage === "script") {
        expect(pointersAfter.currentScript).toBe(pointersBefore.currentScript); // born-STALE script never replaces the current pointer
        expect(pointersAfter.last).toBe(pointersBefore.last + 1); // ...but consumes exactly one version number
        expect((row as { version: number }).version).toBe(pointersBefore.last + 1);
      } else {
        expect(pointersAfter).toEqual(pointersBefore); // the publication moved nothing
      }
      if (stage === "voice" || stage === "video") expect(await artifactCount(fx)).toBe(1);
      expect(calls.provider + calls.voice + calls.video).toBe(1); // no provider repeat
    }, 60_000);
  }

  it("[script] a born-STALE script preserves a NEWER current script pointer and the version numbering stays gap-free", async () => {
    const { fx, c } = await fixture();
    await admin.lesson.update({ where: { id: c.lessonId }, data: { currentScriptVersionId: c.script2Id } });
    const job = await acceptedJob(fx, c, "script");
    hooks.during = async () => {
      await admin.course.update({ where: { id: fx.courseId }, data: { approvedOutlineVersionId: null } });
    };
    await runJob(session(), job.id);
    const p = await pointers(c);
    expect(p.currentScript).toBe(c.script2Id);
    const versions = (await admin.scriptVersion.findMany({ where: { lessonId: c.lessonId }, orderBy: { version: "asc" } })).map((v) => v.version);
    expect(versions).toEqual([1, 2, 3]);
  }, 60_000);

  it("[all] CANONICAL supersession: a script accepted on a superseded canonical is published born-STALE", async () => {
    const b = await fixture();
    const scriptJob = await acceptedJob(b.fx, b.c, "script");
    hooks.during = async () => {
      const snapshot = await admin.courseBriefVersion.create({ data: { courseId: b.fx.courseId, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
      await admin.canonicalBriefVersion.create({ data: { courseId: b.fx.courseId, version: 2_000_000 + Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    };
    await runJob(session(), scriptJob.id);
    expect((await versionRow("script", (await jobOf(scriptJob.id)).targetId!)).status).toBe("STALE");
  }, 90_000);

  it("[all] an accepted job completes after the course was ARCHIVED: published normally, ordinary settlement", async () => {
    for (const stage of STAGES) {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      await admin.course.update({ where: { id: fx.courseId }, data: { status: "ARCHIVED", archivedAt: new Date() } });
      await runJob(session(), job.id);
      const done = await jobOf(job.id);
      expect([stage, done.status]).toEqual([stage, "SUCCEEDED"]);
      expect((await versionRow(stage, done.targetId!)).status).toBe("IN_REVIEW");
      await expectSettled(fx, job.id, "SOME");
    }
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // ORDER B: publication commits FIRST (completion parked mid-body), the real dependency change queues behind the Course lock and then applies its normal staleness
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  for (const stage of ["slides", "voice", "video"] as const) {
    it(`[${stage}] ORDER B (publication first): completion parked MID-BODY by an uncommitted unique key; the real writer is observed queued behind the Course lock; the publication commits and the writer's cascade then stales it`, async () => {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      const nextVersion = (await versionCount(stage, c)) + 1;
      const release = new Gate();
      const parked = new Gate();
      const holderSession = session();
      const holder = track(holderSession.$transaction(async (tx) => {
        // The conflicting (lessonId, version) row the completion's insert needs: held UNCOMMITTED, then rolled back.
        if (stage === "slides") await tx.slideDeckVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, scriptVersionId: c.scriptId, version: nextVersion, status: "IN_REVIEW", slideJson: { slides: [] } } });
        else if (stage === "voice") await tx.audioVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, scriptVersionId: c.scriptId, version: nextVersion, status: "IN_REVIEW" } });
        else await tx.videoVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, deckVersionId: c.deckId, audioVersionId: c.audioId, version: nextVersion, status: "IN_REVIEW" } });
        parked.open();
        await release.promise;
        throw new Error("rollback holder");
      }, { timeout: 60_000, maxWait: 10_000 }).catch(() => undefined));
      await parked.promise;

      const sWorker = session();
      const sWriter = session();
      const pWorker = await pidOf(sWorker);
      const pWriter = await pidOf(sWriter);
      const completing = start(() => runJob(sWorker, job.id));
      await waitBlocked(pWorker, "completion parked on the uncommitted unique key (holding the Course lock)");
      const writing = start(() => supersede(stage, sWriter, fx, c));
      await waitBlocked(pWriter, "dependency writer queued behind the completion's Course lock");
      release.open();
      await holder;
      const [rc, rw] = await Promise.allSettled([completing, writing]);
      expect(rc.status).toBe("fulfilled");
      expect(rw.status).toBe("fulfilled");
      for (const r of [rc, rw]) if (r.status === "rejected") expect(isDeadlock(r.reason)).toBe(false);
      const done = await jobOf(job.id);
      expect(done.status).toBe("SUCCEEDED");
      expect((await versionRow(stage, done.targetId!)).status).toBe("STALE"); // never left live on a superseded basis
      await expectSettled(fx, job.id, "SOME");
    }, 120_000);
  }

  it("[slides/voice/video] queued together behind the Course lock: either order ends with the publication STALE, one settled job, no deadlock", async () => {
    for (const stage of ["slides", "voice", "video"] as const) {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      const hold = new Gate();
      const locked = new Gate();
      const holderSession = session();
      const holder = track(holderSession.$transaction(async (tx) => {
        await lockCourseForWrite(tx, fx.courseId, fx.wsId);
        locked.open();
        await hold.promise;
      }, { timeout: 60_000, maxWait: 10_000 }));
      await locked.promise;
      const sWorker = session();
      const sWriter = session();
      const pWorker = await pidOf(sWorker);
      const pWriter = await pidOf(sWriter);
      const completing = start(() => runJob(sWorker, job.id));
      await waitBlocked(pWorker, "completion behind the Course lock");
      const writing = start(() => supersede(stage, sWriter, fx, c));
      await waitBlocked(pWriter, "writer behind the Course lock");
      hold.open();
      await holder;
      const settled = await Promise.allSettled([completing, writing]);
      for (const r of settled) if (r.status === "rejected") expect(isDeadlock(r.reason)).toBe(false);
      expect(settled[0]!.status).toBe("fulfilled");
      const done = await jobOf(job.id);
      expect([stage, done.status]).toEqual([stage, "SUCCEEDED"]);
      expect([stage, (await versionRow(stage, done.targetId!)).status]).toEqual([stage, "STALE"]);
      await expectSettled(fx, job.id, "SOME");
    }
  }, 180_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // Ownership loss, corrupt evidence, retry exhaustion
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  it("[all] OWNERSHIP LOSS (job no longer RUNNING): nothing is published and no financial row is written by the late worker", async () => {
    for (const stage of STAGES) {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      await admin.generationJob.update({ where: { id: job.id }, data: { status: "FAILED", errorCode: "WORKER_ABANDONED" } });
      const countBefore = await versionCount(stage, c);
      const ledgerBefore = await financial(fx);
      await runJob(session(), job.id);
      expect([stage, await versionCount(stage, c)]).toEqual([stage, countBefore]);
      expect(await financial(fx)).toEqual(ledgerBefore);
      expect((await jobOf(job.id)).status).toBe("FAILED");
    }
  }, 120_000);

  it("RETRY EXHAUSTION AT THE PREFLIGHT (D75 adaptation of Fix2C / F57): a Course-lock holder outlasting the bounded completion retries is an OPERATIONAL failure: the job stays RUNNING with its reservation intact (NOT failed, NOT released); protective recovery then settles it from fresh evidence; the provider ran exactly once", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    const hold = new Gate();
    const locked = new Gate();
    const holder = track(session().$transaction(async (tx) => {
      await lockCourseForWrite(tx, fx.courseId, fx.wsId);
      locked.open();
      await hold.promise;
    }, { timeout: 110_000, maxWait: 10_000 }));
    await locked.promise;
    const countBefore = await versionCount("script", c);
    await runJob(session(), job.id); // intrinsic wait: 5 backoff sleeps (500 ms .. 8 s, +/-20 %) and 6 x 3 s lock timeouts
    hold.open();
    await holder;
    const done = await jobOf(job.id);
    expect(done.status).toBe("RUNNING"); // no ordinary failure settlement on an operational failure
    expect(await versionCount("script", c)).toBe(countBefore);
    expect(await financial(fx)).toEqual(MONEY_HELD);
    expect(calls.provider).toBe(0); // the exhausted PREFLIGHT stops before any external call
    // the evidence is valid: the existing recovery contract releases exactly once
    expect(await as(session(), async () => recoverStaleRunningJobOutcome(await jobOf(job.id), new Date(Date.now() + 60_000)))).toBe("RECOVERED");
    const f = await financial(fx);
    expect([f.charge, f.release, f.reserved, f.available]).toEqual([0, RESERVED, 0, 1000]);
    expect(calls.provider).toBe(0); // recovery never calls the provider
  }, 150_000);

  it("RETRY EXHAUSTION AT COMPLETION (Fix2C / F57, lock taken after the preflight): a Course-lock holder outlasting the bounded completion retries is an OPERATIONAL failure: the job stays RUNNING with its reservation intact (NOT failed, NOT released); protective recovery then settles it from fresh evidence; the provider ran exactly once", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    const hold = new Gate();
    const locked = new Gate();
    let holder!: Promise<unknown>;
    hooks.during = async () => {
      // the Course lock is taken DURING the provider call (after the preflight succeeded), so it is COMPLETION that exhausts its bounded retries
      holder = track(session().$transaction(async (tx) => {
        await lockCourseForWrite(tx, fx.courseId, fx.wsId);
        locked.open();
        await hold.promise;
      }, { timeout: 110_000, maxWait: 10_000 }));
      await locked.promise;
    };
    const countBefore = await versionCount("script", c);
    await runJob(session(), job.id); // intrinsic wait: 5 backoff sleeps (500 ms .. 8 s, +/-20 %) and 6 x 3 s lock timeouts
    hold.open();
    await holder;
    const done = await jobOf(job.id);
    expect(done.status).toBe("RUNNING"); // no ordinary failure settlement on an operational failure
    expect(await versionCount("script", c)).toBe(countBefore);
    expect(await financial(fx)).toEqual(MONEY_HELD);
    expect(calls.provider).toBe(1);
    // the evidence is valid: the existing recovery contract releases exactly once
    expect(await as(session(), async () => recoverStaleRunningJobOutcome(await jobOf(job.id), new Date(Date.now() + 60_000)))).toBe("RECOVERED");
    const f = await financial(fx);
    expect([f.charge, f.release, f.reserved, f.available]).toEqual([0, RESERVED, 0, 1000]);
    expect(calls.provider).toBe(1); // the generated result was held in memory; the provider was NOT called again
  }, 150_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // B5.4-Fix1 (D32 / F56). REAL writers: approveOutlineVersion, approveStrategyVersion. Direct SQL only for fixtures, synchronization and the explicit simulations named below.
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  async function secondOutline(fx: Fx, c: Chain) {
    const canonical = await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: c.canonicalId } });
    const o = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: canonical.id, version: 3_000_000 + Math.floor(Math.random() * 1e6), title: "o2", status: "IN_REVIEW" } });
    await admin.module.create({ data: { courseId: fx.courseId, outlineVersionId: o.id, order: 1, title: "m2" } });
    return o.id;
  }

  it("[script] #1 PUBLICATION FIRST then the REAL outline approval: the published script is staled by the outline cascade", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    const s = session();
    await runJob(s, job.id);
    const done = await jobOf(job.id);
    expect((await versionRow("script", done.targetId!)).status).toBe("IN_REVIEW");
    const o2 = await secondOutline(fx, c);
    await as(s, () => approveOutlineVersion(fx.wsId, fx.courseId, o2, fx.userId));
    expect((await versionRow("script", done.targetId!)).status).toBe("STALE");
    await expectSettled(fx, job.id, "SOME");
  }, 90_000);

  it("[script] #2 the REAL outline approval DURING the provider call, then publication: born-STALE, current pointer preserved, version number consumed", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    const s = session();
    const o2 = await secondOutline(fx, c);
    let before!: Awaited<ReturnType<typeof pointers>>;
    hooks.during = async () => {
      await as(s, () => approveOutlineVersion(fx.wsId, fx.courseId, o2, fx.userId)); // during the provider call, after the preflight
      before = await pointers(c);
    };
    await runJob(s, job.id);
    const done = await jobOf(job.id);
    expect((await versionRow("script", done.targetId!)).status).toBe("STALE");
    const after = await pointers(c);
    expect(after.currentScript).toBe(before.currentScript);
    expect(after.last).toBe(before.last + 1);
    await expectSettled(fx, job.id, "SOME");
  }, 90_000);

  for (const stage of STAGES) {
    it(`[${stage}] #3 the REAL strategy replacement DURING the external call, then publication: born-STALE with ordinary settlement`, async () => {
      const { fx, c } = await fixture("OUTLINE_A");
      const job = await acceptedJob(fx, c, stage, (snap) => (stage === "slides" || stage === "script" ? { ...snap, strategyVersionId: c.strategyA } : snap));
      const s = session();
      hooks.during = async () => {
        await as(s, () => approveStrategyVersion(fx.wsId, fx.courseId, c.strategyB!)); // during the external call, after the preflight
      };
      await runJob(s, job.id);
      const done = await jobOf(job.id);
      expect([stage, done.status]).toEqual([stage, "SUCCEEDED"]);
      expect([stage, (await versionRow(stage, done.targetId!)).status]).toEqual([stage, "STALE"]);
      await expectSettled(fx, job.id, "SOME");
      if (stage === "voice" || stage === "video") expect(await artifactCount(fx)).toBe(1);
    }, 90_000);

    it(`[${stage}] #4 publication FIRST then the REAL strategy replacement: the genuinely dependent published result is staled; the job and its settlement are untouched`, async () => {
      const { fx, c } = await fixture("OUTLINE_A");
      const job = await acceptedJob(fx, c, stage, (snap) => (stage === "slides" || stage === "script" ? { ...snap, strategyVersionId: c.strategyA } : snap));
      const s = session();
      await runJob(s, job.id);
      const done = await jobOf(job.id);
      expect([stage, (await versionRow(stage, done.targetId!)).status]).toEqual([stage, "IN_REVIEW"]);
      const settled = await expectSettled(fx, job.id, "SOME");
      const pointersBefore = await pointers(c);
      await as(s, () => approveStrategyVersion(fx.wsId, fx.courseId, c.strategyB!));
      expect([stage, (await versionRow(stage, done.targetId!)).status]).toEqual([stage, "STALE"]);
      expect(await financial(fx)).toEqual(settled); // no job, balance, reservation or ledger change
      expect((await jobOf(job.id)).status).toBe("SUCCEEDED");
      expect(await pointers(c)).toEqual(pointersBefore); // approved / current pointers are not moved by the cascade
      if (stage === "voice" || stage === "video") expect(await artifactCount(fx)).toBe(1); // Artifacts preserved
    }, 90_000);

    it(`[${stage}] #5 strategy replacement and completion queued behind the Course lock: serialized, no deadlock, the publication ends STALE either way`, async () => {
      const { fx, c } = await fixture("OUTLINE_A");
      const job = await acceptedJob(fx, c, stage, (snap) => (stage === "slides" || stage === "script" ? { ...snap, strategyVersionId: c.strategyA } : snap));
      const hold = new Gate();
      const locked = new Gate();
      const holder = track(session().$transaction(async (tx) => {
        await lockCourseForWrite(tx, fx.courseId, fx.wsId);
        locked.open();
        await hold.promise;
      }, { timeout: 60_000, maxWait: 10_000 }));
      await locked.promise;
      const sWorker = session();
      const sWriter = session();
      const pWorker = await pidOf(sWorker);
      const pWriter = await pidOf(sWriter);
      const completing = start(() => runJob(sWorker, job.id));
      await waitBlocked(pWorker, "completion behind the Course lock");
      const replacing = start(() => as(sWriter, () => approveStrategyVersion(fx.wsId, fx.courseId, c.strategyB!)));
      await waitBlocked(pWriter, "strategy replacement behind the Course lock");
      hold.open();
      await holder;
      const settled = await Promise.allSettled([completing, replacing]);
      for (const r of settled) if (r.status === "rejected") expect(isDeadlock(r.reason)).toBe(false);
      expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      const done = await jobOf(job.id);
      expect([stage, done.status]).toEqual([stage, "SUCCEEDED"]);
      expect([stage, (await versionRow(stage, done.targetId!)).status]).toEqual([stage, "STALE"]);
      await expectSettled(fx, job.id, "SOME");
    }, 120_000);

    it(`[${stage}] #6 EXPLICIT NULL strategy stays exempt: replacing the strategy neither stales a published result nor makes a later publication born-STALE`, async () => {
      const { fx, c } = await fixture("NULL_OUTLINE");
      const first = await acceptedJob(fx, c, stage);
      const s = session();
      await runJob(s, first.id);
      const firstDone = await jobOf(first.id);
      await as(s, () => approveStrategyVersion(fx.wsId, fx.courseId, c.strategyB!));
      expect([stage, (await versionRow(stage, firstDone.targetId!)).status]).toEqual([stage, "IN_REVIEW"]);
      // a second accepted job (quoted under the NEW pointer, outline still null) also publishes normally
      const second = await acceptedJob(fx, c, stage, (snap) => (stage === "slides" || stage === "script" ? { ...snap, strategyVersionId: c.strategyB } : snap));
      await runJob(s, second.id);
      expect([stage, (await versionRow(stage, (await jobOf(second.id)).targetId!)).status]).toEqual([stage, "IN_REVIEW"]);
    }, 120_000);
  }

  it("#8 UNVERIFIABLE basis (no readable current canonical): the result is published as a safe historical STALE row, paid in the ordinary way", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    hooks.during = async () => {
      await admin.canonicalBriefVersion.update({ where: { id: c.canonicalId }, data: { status: "STALE" } }); // explicit simulation DURING the provider call: live evidence cannot be established
    };
    const before = await pointers(c);
    await runJob(session(), job.id);
    const done = await jobOf(job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect((await versionRow("script", done.targetId!)).status).toBe("STALE");
    expect((await pointers(c)).currentScript).toBe(before.currentScript);
    await expectSettled(fx, job.id, "SOME");
  }, 90_000);

  it("#9 a TRANSIENT database error during completion validation is NOT classified as SUPERSEDED or UNVERIFIABLE: no version of any status is published and the ordinary failure path releases the reservation once", async () => {
    for (const stage of STAGES) {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      const real = session();
      let armed = false; // the failure is armed DURING the external call, i.e. at COMPLETION validation (a failure at the preflight is the DEFERRED contract, covered by #9b)
      const flaky = new Proxy(real, {
        get: (target, key) => {
          if (key === "$transaction") {
            return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
              (target.$transaction as (f: unknown, o?: unknown) => Promise<unknown>)(
                (tx: unknown) =>
                  fn(
                    new Proxy(tx as object, {
                      get: (t, k) => (k === "lesson" && armed ? { ...(t as Record<string, object>).lesson, findUnique: async () => { throw new Error("57P01 terminating connection due to administrator command"); } } : (t as Record<string | symbol, unknown>)[k]),
                    }),
                  ),
                opts,
              );
          }
          const v = (target as unknown as Record<string | symbol, unknown>)[key];
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }) as unknown as PrismaClient;
      const countBefore = await versionCount(stage, c);
      hooks.during = async () => {
        armed = true;
      };
      await runJob(flaky, job.id);
      const done = await jobOf(job.id);
      expect([stage, done.status]).toEqual([stage, "FAILED"]);
      expect(await versionCount(stage, c)).toBe(countBefore); // no STALE (born-stale) row was published either
      const f = await financial(fx);
      expect([f.charge, f.release, f.reserved, f.available]).toEqual([0, RESERVED, 0, 1000]);
    }
  }, 180_000);

  it("#9b D75: a TRANSIENT database error at the PREFLIGHT makes no external call: the job stays RUNNING with its reservation intact (nothing failed, released or published)", async () => {
    for (const stage of STAGES) {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      const real = session();
      const flaky = new Proxy(real, {
        get: (target, key) => {
          if (key === "$transaction") {
            return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
              (target.$transaction as (f: unknown, o?: unknown) => Promise<unknown>)(
                (tx: unknown) => fn(new Proxy(tx as object, { get: (t, k) => (k === "lesson" ? { ...(t as Record<string, object>).lesson, findUnique: async () => { throw new Error("57P01 terminating connection due to administrator command"); } } : (t as Record<string | symbol, unknown>)[k]) })),
                opts,
              );
          }
          const v = (target as unknown as Record<string | symbol, unknown>)[key];
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }) as unknown as PrismaClient;
      const countBefore = await versionCount(stage, c);
      await runJob(flaky, job.id);
      expect([stage, (await jobOf(job.id)).status]).toEqual([stage, "RUNNING"]);
      expect(await versionCount(stage, c)).toBe(countBefore);
      expect(await financial(fx)).toEqual(MONEY_HELD);
      expect([stage, calls.provider + calls.voice + calls.video]).toEqual([stage, 0]);
    }
  }, 180_000);

  for (const stage of STAGES) {
    it(`[${stage}] D75 complement: a dependency change that commits BEFORE the preflight is refused with ZERO external calls, one exact full release, no charge, no version`, async () => {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      const s = session();
      await supersede(stage, s, fx, c);
      const countBefore = await versionCount(stage, c);
      await runJob(s, job.id);
      const done = await jobOf(job.id);
      expect([stage, done.status, done.errorCode]).toEqual([stage, "FAILED_VALIDATION", "PREFLIGHT_BASIS_SUPERSEDED"]);
      expect(await versionCount(stage, c)).toBe(countBefore);
      const f = await financial(fx);
      expect([f.charge, f.release, f.reserved, f.available, f.reserve]).toEqual([0, RESERVED, 0, 1000, RESERVED]);
      expect(calls.provider + calls.voice + calls.video).toBe(0);
      if (stage === "voice" || stage === "video") expect(await artifactCount(fx)).toBe(0);
    }, 90_000);
  }

  // D30 / F53 (corrupt accepted snapshot PROTECTIVE HOLD) is BLOCKED: the existing job state machine has no durable hold state that recovery cannot defeat (see the Fix1 report).
  // Deliberately NOT simulated here: the interim FAILED_VALIDATION behaviour must not be pinned by a test as if it were the approved contract.

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // Fix2B helpers. REAL paths: runClaimedJob (worker), recoverStaleRunningJobOutcome (protective recovery), cancelGenerationJob, createGenerationQuote / createGenerationJob,
  // archiveCourse, resolveHeldJob. Direct SQL only for fixtures, evidence corruption, clock back-dating and synchronization.
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  const MONEY_HELD = { reserve: RESERVED, charge: 0, release: 0, n: 1, available: 1000 - RESERVED, reserved: RESERVED };

  interface Flaky { holdWriteThrows?: boolean; loseAckOnHeld?: boolean; outageAfterFirstTx?: boolean; lessonReadThrows?: boolean }
  /** A session whose transactions misbehave in exactly the named way (the real database does everything else). */
  const flaky = (real: PrismaClient, o: Flaky): PrismaClient => {
    let n = 0;
    let holdWritesFailed = 0; // H18 (D75): the injected fault hits the FIRST hold write (the hold decided inside the Course-locked transaction: `update` in completion / recovery, `updateMany` in the preflight); the fenced fallback writer is a LATER write and works
    const bindFn = (v: unknown, t: object) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v);
    const get = (t: object, k: string | symbol) => (t as Record<string | symbol, unknown>)[k];
    const wrapTx = (tx: object): object =>
      new Proxy(tx, {
        get: (t, k) => {
          const v = get(t, k);
          if (k === "generationJob" && o.holdWriteThrows) {
            return new Proxy(v as object, {
              get: (d, m) =>
                m === "update" || m === "updateMany"
                  ? async (a: { data?: { status?: string } }) => {
                      if (a.data?.status === "OPERATOR_HOLD" && holdWritesFailed === 0) {
                        holdWritesFailed += 1;
                        throw new Error("injected hold write failure");
                      }
                      return (get(d, m as string) as (x: unknown) => Promise<unknown>).call(d, a);
                    }
                  : bindFn(get(d, m), d),
            });
          }
          if (k === "lesson" && o.lessonReadThrows) {
            return new Proxy(v as object, { get: (d, m) => (m === "findUnique" ? async () => { throw new Error("57P01 terminating connection"); } : bindFn(get(d, m), d)) });
          }
          return bindFn(v, t);
        },
      });
    return new Proxy(real, {
      get: (target, key) => {
        if (key === "$transaction") {
          return async (fn: (tx: object) => Promise<unknown>, opts?: unknown) => {
            n += 1;
            if (o.outageAfterFirstTx && n > 1) throw new Error("57P01 outage");
            const r = await (target.$transaction as (f: unknown, p?: unknown) => Promise<unknown>)((tx: object) => fn(wrapTx(tx)), opts);
            if (o.loseAckOnHeld && ((r as { held?: boolean } | null)?.held || r === "HELD_IN_TRANSACTION")) throw new Error("lost commit acknowledgement");
            return r;
          };
        }
        return bindFn(get(target, key), target);
      },
    }) as PrismaClient;
  };

  async function holdCourseLock(fx: Fx) {
    const hold = new Gate();
    const locked = new Gate();
    const holder = track(session().$transaction(async (tx) => { await lockCourseForWrite(tx, fx.courseId, fx.wsId); locked.open(); await hold.promise; }, { timeout: 60_000, maxWait: 10_000 }));
    await locked.promise;
    return { release: async () => { hold.open(); await holder; } };
  }

  /** An accepted job whose ORIGINAL evidence is corrupt (empty snapshot, quote copy identical), driven through the real worker into OPERATOR_HOLD. */
  async function heldJob(stage: Stage) {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, stage, () => ({}));
    const countBefore = await versionCount(stage, c);
    const pointersBefore = await pointers(c);
    await runJob(session(), job.id);
    return { fx, c, job, countBefore, pointersBefore };
  }
  async function expectHeld(h: Awaited<ReturnType<typeof heldJob>>, stage: Stage, code = "COMPLETION_SNAPSHOT_INVALID") {
    const j = await jobOf(h.job.id);
    expect([stage, j.status]).toEqual([stage, "OPERATOR_HOLD"]);
    expect(j.heldAt).not.toBeNull();
    expect(j.completedAt).toBeNull(); // a held job never looks completed
    expect(j.errorCode).toBe(code);
    expect(j.actualCreditsUsed).toBeNull();
    expect(j.targetId).toBeNull();
    expect(j.quoteId).toBe(h.job.quoteId);
    expect(j.idempotencyKey).toBe(h.job.idempotencyKey);
    expect(j.claimedAt?.getTime()).toBe(h.job.claimedAt?.getTime()); // original claim identity retained
    expect(await versionCount(stage, h.c)).toBe(h.countBefore); // no result version
    expect(await pointers(h.c)).toEqual(h.pointersBefore); // no pointer moved
    expect(await artifactCount(h.fx)).toBe(0); // no Artifact
    expect(await financial(h.fx)).toEqual(MONEY_HELD); // reservation intact; no CHARGE, no RELEASE
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // Hold lifecycle
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  for (const stage of STAGES) {
    it(`[${stage}] CORRUPT original evidence enters OPERATOR_HOLD: no result, no pointer move, no charge, no release, claim identity and reservation retained`, async () => {
      const h = await heldJob(stage);
      await expectHeld(h, stage);
    }, 90_000);

    it(`[${stage}] UNCONFIRMED original evidence (reservation amount disagrees with the quote) enters OPERATOR_HOLD with its own reason`, async () => {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      await admin.creditLedgerEntry.updateMany({ where: { jobId: job.id }, data: { amount: 7 } }); // explicit corruption of the acceptance evidence
      const countBefore = await versionCount(stage, c);
      await runJob(session(), job.id);
      const j = await jobOf(job.id);
      expect([stage, j.status, j.errorCode]).toEqual([stage, "OPERATOR_HOLD", "COMPLETION_EVIDENCE_UNCONFIRMED"]);
      expect(await versionCount(stage, c)).toBe(countBefore);
      const entries = await admin.creditLedgerEntry.findMany({ where: { jobId: job.id } });
      expect(entries.map((e) => e.type)).toEqual(["RESERVE"]);
    }, 90_000);
  }

  it("[video] PREFLIGHT phase: a CONFIRMED-valid job whose required dependency is already gone is refused BEFORE the renderer (FAILED_VALIDATION / PREFLIGHT_BASIS_UNVERIFIABLE), ordinary settlement with one full release - it is not held", async () => {
    const { fx, c } = await fixture();
    const extraDeck = await admin.slideDeckVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, scriptVersionId: c.scriptId, version: 9, status: "IN_REVIEW", slideJson: { slides: [] } } });
    const job = await acceptedJob(fx, c, "video", (s) => ({ ...s, deckVersionId: extraDeck.id }));
    await admin.slideDeckVersion.delete({ where: { id: extraDeck.id } }); // the frozen deck is gone BEFORE the worker starts; every acceptance record is intact (evidence CONFIRMED)
    const videosBefore = await versionCount("video", c);
    await runJob(session(), job.id);
    const j = await jobOf(job.id);
    // D69/F47: the preflight (before any external call) classifies the missing required row as UNVERIFIABLE and refuses it; the code is the PREFLIGHT one, the settlement is the ordinary failure path.
    expect([j.status, j.errorCode]).toEqual(["FAILED_VALIDATION", "PREFLIGHT_BASIS_UNVERIFIABLE"]);
    expect(j.heldAt).toBeNull(); // never held
    expect(calls.provider + calls.voice + calls.video).toBe(0); // zero external (provider / render) execution
    expect(await versionCount("video", c)).toBe(videosBefore); // no result version
    expect(await artifactCount(fx)).toBe(0); // no Artifact
    const f = await financial(fx);
    expect([f.charge, f.release, f.reserved, f.available]).toEqual([0, RESERVED, 0, 1000]);
    expect(f.n).toBe(2); // RESERVE + exactly one RELEASE: no duplicate settlement
  }, 90_000);

  it("[video] COMPLETION phase: the required dependency becomes unverifiable DURING the render (after a successful preflight) -> FAILED_VALIDATION / COMPLETION_BASIS_UNVERIFIABLE, ordinary settlement, never held", async () => {
    const { fx, c } = await fixture();
    // R3-Fix5 (F91): the frozen deck must be ELIGIBLE and the lesson's APPROVED deck pointer when the preflight runs (findVideoDependencyViolation: DECK_NOT_APPROVED_POINTER otherwise), or the preflight
    // refuses with PREFLIGHT_BASIS_SUPERSEDED before the renderer and the during-render hook can never run. Lesson.approvedSlideDeckVersionId is ON DELETE SET NULL, so this deck can be removed mid-render.
    const liveDeck = await admin.slideDeckVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, scriptVersionId: c.scriptId, version: 9, status: "APPROVED", slideJson: { slides: [] } } });
    await admin.lesson.update({ where: { id: c.lessonId }, data: { approvedSlideDeckVersionId: liveDeck.id } });
    const job = await acceptedJob(fx, c, "video", (s) => ({ ...s, deckVersionId: liveDeck.id }));
    const videosBefore = await versionCount("video", c);
    hooks.during = async () => {
      await admin.slideDeckVersion.delete({ where: { id: liveDeck.id } }); // the frozen deck disappears while the renderer is running
    };
    await runJob(session(), job.id);
    const j = await jobOf(job.id);
    const phase = `job=${j.status}/${j.errorCode} calls(provider=${calls.provider},voice=${calls.voice},video=${calls.video}) hookConsumed=${hooks.during === null}`;
    expect(calls.video, `the renderer must run exactly once after a successful preflight; ${phase}`).toBe(1);
    expect(hooks.during === null, `the during-render mutation must have executed; ${phase}`).toBe(true);
    expect(calls.provider + calls.voice + calls.video, phase).toBe(1);
    expect([j.status, j.errorCode], phase).toEqual(["FAILED_VALIDATION", "COMPLETION_BASIS_UNVERIFIABLE"]);
    expect(j.heldAt).toBeNull();
    expect(await versionCount("video", c)).toBe(videosBefore); // no result version
    expect(await artifactCount(fx)).toBe(0);
    const f = await financial(fx);
    expect([f.charge, f.release, f.reserved, f.available]).toEqual([0, RESERVED, 0, 1000]);
    expect(f.n).toBe(2); // RESERVE + exactly one RELEASE
  }, 90_000);

  it("[script] a CONFIRMED-valid job whose canonical became unreadable stays born-STALE with ordinary settlement (never held)", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    hooks.during = async () => {
      await admin.canonicalBriefVersion.update({ where: { id: c.canonicalId }, data: { status: "STALE" } });
    };
    await runJob(session(), job.id);
    const done = await jobOf(job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect((await versionRow("script", done.targetId!)).status).toBe("STALE");
    await expectSettled(fx, job.id, "SOME");
  }, 90_000);

  it("a held job: user cancellation is rejected with a DISTINCT code, claim ignores it, stale recovery ignores it, archive preserves it, same-key replay returns it - all with money untouched", async () => {
    const h = await heldJob("script");
    // cancellation
    const cancelErr = await as(session(), () => cancelGenerationJob(h.fx.wsId, h.job.id)).then(() => null, (e: { errorCode?: string }) => e);
    expect(cancelErr?.errorCode).toBe("JOB_HELD_FOR_REVIEW");
    // claim
    const claimed = await as(session(), () => claimNextJob("worker-fix2b"));
    expect(claimed?.id).not.toBe(h.job.id);
    // stale recovery: back-date the claim far beyond the timeout
    await admin.generationJob.update({ where: { id: h.job.id }, data: { claimedAt: new Date(Date.now() - 3_600_000) } });
    h.job.claimedAt = (await jobOf(h.job.id)).claimedAt;
    const recovered = await as(session(), async () => recoverStaleRunningJobOutcome(await jobOf(h.job.id), new Date(Date.now() - 600_000)));
    expect(recovered).toBe("SKIPPED");
    // archive
    await as(session(), () => archiveCourse(h.fx.wsId, h.fx.courseId));
    // replay
    const replay = await as(session(), () => createGenerationJob(h.fx.wsId, h.fx.userId, h.fx.courseId, { quoteId: h.job.quoteId, idempotencyKey: h.job.idempotencyKey }));
    expect([replay.id, replay.status]).toEqual([h.job.id, "operator_hold"]);
    await expectHeld(h, "script");
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // Ambiguous hold persistence (real worker, injected transaction failures)
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  it("HOLD TRANSACTION ROLLBACK: the hold write fails inside the completion transaction; the fenced confirmation makes it durable and the ordinary failure path (release) NEVER runs", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script", () => ({}));
    await runJob(flaky(session(), { holdWriteThrows: true }), job.id);
    const j = await jobOf(job.id);
    expect(j.status).toBe("OPERATOR_HOLD");
    expect(await financial(fx)).toEqual(MONEY_HELD);
    expect(await versionCount("script", c)).toBe(2);
  }, 90_000);

  it("LOST COMMIT ACKNOWLEDGEMENT: the hold committed but the worker saw an error; the fenced re-read finds OPERATOR_HOLD and nothing is released or re-written", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script", () => ({}));
    await runJob(flaky(session(), { loseAckOnHeld: true }), job.id);
    const j = await jobOf(job.id);
    expect(j.status).toBe("OPERATOR_HOLD");
    expect(j.errorCode).toBe("COMPLETION_SNAPSHOT_INVALID");
    expect(await financial(fx)).toEqual(MONEY_HELD);
  }, 90_000);

  it("RETRY EXHAUSTION / OUTAGE: the hold cannot be persisted; the job stays RUNNING with its reservation (NOT failed, NOT released), then PROTECTIVE RECOVERY holds it instead of releasing", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "voice", () => ({}));
    await runJob(flaky(session(), { holdWriteThrows: true, outageAfterFirstTx: true }), job.id); // intrinsic wait: the bounded hold retries (~4 s)
    const stuck = await jobOf(job.id);
    expect(stuck.status).toBe("RUNNING"); // not FAILED, not SUCCEEDED
    expect(await financial(fx)).toEqual(MONEY_HELD);
    expect(await artifactCount(fx)).toBe(0);
    await admin.generationJob.update({ where: { id: job.id }, data: { claimedAt: new Date(Date.now() - 3_600_000) } });
    const outcome = await as(session(), async () => recoverStaleRunningJobOutcome(await jobOf(job.id), new Date(Date.now() - 600_000)));
    expect(outcome).toBe("HELD");
    const held = await jobOf(job.id);
    expect([held.status, held.errorCode, held.completedAt]).toEqual(["OPERATOR_HOLD", "COMPLETION_SNAPSHOT_INVALID", null]);
    expect(held.heldAt).not.toBeNull();
    expect(await financial(fx)).toEqual(MONEY_HELD);
  }, 120_000);

  it("OWNERSHIP LOSS before the hold: a job that recovery already failed is not held, nothing is written by the late worker", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "slides", () => ({}));
    await admin.generationJob.update({ where: { id: job.id }, data: { status: "FAILED", errorCode: "WORKER_ABANDONED" } });
    const before = await financial(fx);
    await runJob(session(), job.id);
    expect((await jobOf(job.id)).status).toBe("FAILED");
    expect(await financial(fx)).toEqual(before);
  }, 90_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // D40 protective stale recovery
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  const recoverNow = (s: PrismaClient, jobId: string) => as(s, async () => recoverStaleRunningJobOutcome(await jobOf(jobId), new Date(Date.now() + 60_000)));

  for (const stage of STAGES) {
    it(`[${stage}] recovery with VALID original evidence keeps the existing contract: FAILED WORKER_ABANDONED, one full release, no hold`, async () => {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage);
      expect(await recoverNow(session(), job.id)).toBe("RECOVERED");
      const j = await jobOf(job.id);
      expect([j.status, j.errorCode]).toEqual(["FAILED", "WORKER_ABANDONED"]);
      const f = await financial(fx);
      expect([f.charge, f.release, f.reserved, f.available]).toEqual([0, RESERVED, 0, 1000]);
    }, 90_000);

    it(`[${stage}] recovery with CORRUPT original evidence holds the job and releases NOTHING`, async () => {
      const { fx, c } = await fixture();
      const job = await acceptedJob(fx, c, stage, () => ({}));
      expect(await recoverNow(session(), job.id)).toBe("HELD");
      const j = await jobOf(job.id);
      expect([j.status, j.errorCode, j.completedAt]).toEqual(["OPERATOR_HOLD", "COMPLETION_SNAPSHOT_INVALID", null]);
      expect(await financial(fx)).toEqual(MONEY_HELD);
      expect(await recoverNow(session(), job.id)).toBe("SKIPPED"); // an already held job is ignored
    }, 90_000);
  }

  it("recovery with a TRANSIENT database failure changes nothing: the job stays RUNNING, no release (no blind release)", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "voice");
    await expect(recoverNow(flaky(session(), { lessonReadThrows: true }), job.id)).rejects.toThrow();
    expect((await jobOf(job.id)).status).toBe("RUNNING");
    expect(await financial(fx)).toEqual(MONEY_HELD);
  }, 90_000);

  it("RECOVERY vs COMPLETION, completion first: the published job is not touched by a later recovery attempt (SKIPPED, no release)", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    await runJob(session(), job.id);
    const settled = await financial(fx);
    expect(await recoverNow(session(), job.id)).toBe("SKIPPED");
    expect((await jobOf(job.id)).status).toBe("SUCCEEDED");
    expect(await financial(fx)).toEqual(settled);
  }, 90_000);

  it("RECOVERY vs COMPLETION, recovery first: the late worker loses ownership and publishes / charges nothing; exactly one release", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    expect(await recoverNow(session(), job.id)).toBe("RECOVERED");
    const countBefore = await versionCount("script", c);
    await runJob(session(), job.id);
    expect((await jobOf(job.id)).status).toBe("FAILED");
    expect(await versionCount("script", c)).toBe(countBefore);
    const f = await financial(fx);
    expect([f.charge, f.release, f.reserved, f.available]).toEqual([0, RESERVED, 0, 1000]);
  }, 90_000);

  it("RECOVERY vs COMPLETION queued together behind the Course lock: no deadlock; exactly ONE settlement outcome (published and charged, or recovered and released)", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    const lock = await holdCourseLock(fx);
    const sA = session();
    const sB = session();
    const pA = await pidOf(sA);
    const pB = await pidOf(sB);
    const completing = start(() => runJob(sA, job.id));
    await waitBlocked(pA, "completion behind the Course lock");
    const recovering = start(() => recoverNow(sB, job.id));
    await waitBlocked(pB, "recovery behind the Course lock");
    await lock.release();
    const settled = await Promise.allSettled([completing, recovering]);
    for (const r of settled) if (r.status === "rejected") expect(isDeadlock(r.reason)).toBe(false);
    const j = await jobOf(job.id);
    const f = await financial(fx);
    expect(f.reserved).toBe(0);
    if (j.status === "SUCCEEDED") expect(f.charge).toBeGreaterThan(0);
    else expect([j.status, f.charge, f.release]).toEqual(["FAILED", 0, RESERVED]);
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // D43 conflicting paid jobs
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  it("D43: a held script job blocks a new script QUOTE and ACCEPTANCE for the SAME lesson; an unrelated lesson and an independent stage are allowed; the refusal touches no money", async () => {
    // F64 fixture: the held job must carry TRUSTWORTHY lesson identity (an intact snapshot whose lesson row exists in the course), otherwise D49 correctly applies the conservative course-wide block and the
    // "unrelated lesson is allowed" case cannot hold. The hold is therefore caused by UNCONFIRMED original evidence (the RESERVE entry's quote link is removed; amounts are untouched), not by an emptied snapshot.
    // The corrupt-snapshot (unresolvable identity) case is covered by the concurrency test below and by the heldJobGuard unit tests.
    const { fx, c } = await fixture();
    const accepted0 = await acceptedJob(fx, c, "script");
    await admin.creditLedgerEntry.updateMany({ where: { jobId: accepted0.id }, data: { quoteId: null } });
    const countBefore0 = await versionCount("script", c);
    const pointersBefore0 = await pointers(c);
    await runJob(session(), accepted0.id);
    const h = { fx, c, job: accepted0, countBefore: countBefore0, pointersBefore: pointersBefore0 };
    expect((await jobOf(h.job.id)).status).toBe("OPERATOR_HOLD");
    expect((await jobOf(h.job.id)).errorCode).toBe("COMPLETION_EVIDENCE_UNCONFIRMED");
    expect(await financial(h.fx)).toEqual(MONEY_HELD);
    const s = session();
    const lesson2 = await admin.lesson.create({ data: { courseId: h.fx.courseId, moduleId: h.c.moduleId, order: 2, title: "l2" } });
    const quotesBefore = await admin.generationQuote.count({ where: { courseId: h.fx.courseId } });
    const refused = await as(s, () => createGenerationQuote(h.fx.wsId, h.fx.courseId, "script", { lessonId: h.c.lessonId })).then(() => null, (e: { errorCode?: string }) => e);
    expect(refused?.errorCode).toBe("GENERATION_HELD_FOR_REVIEW");
    expect(await admin.generationQuote.count({ where: { courseId: h.fx.courseId } })).toBe(quotesBefore); // no quote persisted
    expect(await financial(h.fx)).toEqual(MONEY_HELD); // nothing reserved
    const other = await as(s, () => createGenerationQuote(h.fx.wsId, h.fx.courseId, "script", { lessonId: lesson2.id }));
    expect(other.stage).toBe("script"); // unrelated lesson allowed
    const slides = await as(s, () => createGenerationQuote(h.fx.wsId, h.fx.courseId, "slides", { lessonId: h.c.lessonId }));
    expect(slides.stage).toBe("slides"); // independent stage allowed
    // acceptance: a quote created BEFORE the hold existed is refused when it is accepted after it
    const stale = await admin.generationQuote.create({
      data: { workspaceId: h.fx.wsId, courseId: h.fx.courseId, stage: "script", estimatedCredits: RESERVED, costDriversJson: { stageInput: { ...stageInputFor("script", h.c), sourceMaterialKeys: [] } }, expiresAt: new Date(Date.now() + 3_600_000) },
    });
    const jobsBefore = await admin.generationJob.count({ where: { courseId: h.fx.courseId } });
    const accepted = await as(s, () => createGenerationJob(h.fx.wsId, h.fx.userId, h.fx.courseId, { quoteId: stale.id, idempotencyKey: `d43-${randomUUID().slice(0, 8)}` })).then(() => null, (e: { errorCode?: string }) => e);
    expect(accepted?.errorCode).toBe("GENERATION_HELD_FOR_REVIEW");
    expect(await admin.generationJob.count({ where: { courseId: h.fx.courseId } })).toBe(jobsBefore); // no job
    expect(await financial(h.fx)).toEqual(MONEY_HELD); // no reservation, quote not consumed
  }, 150_000);

  it("D43 CONCURRENCY: hold transition and job acceptance queued behind the Course lock are serialized (hold first): acceptance is refused, no deadlock, no reservation", async () => {
    const { fx, c } = await fixture();
    const corrupt = await acceptedJob(fx, c, "script", () => ({}));
    const quote = await admin.generationQuote.create({
      data: { workspaceId: fx.wsId, courseId: fx.courseId, stage: "script", estimatedCredits: RESERVED, costDriversJson: { stageInput: { ...stageInputFor("script", c), sourceMaterialKeys: [] } }, expiresAt: new Date(Date.now() + 3_600_000) },
    });
    const lock = await holdCourseLock(fx);
    const sW = session();
    const sA = session();
    const pW = await pidOf(sW);
    const pA = await pidOf(sA);
    const holding = start(() => runJob(sW, corrupt.id));
    await waitBlocked(pW, "hold transition behind the Course lock");
    const accepting = start(() => as(sA, () => createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `d43c-${randomUUID().slice(0, 8)}` })));
    await waitBlocked(pA, "acceptance behind the Course lock");
    await lock.release();
    const settled = await Promise.allSettled([holding, accepting]);
    for (const r of settled) if (r.status === "rejected" && !(r.reason as { errorCode?: string }).errorCode) expect(isDeadlock(r.reason)).toBe(false);
    expect(settled[0]!.status).toBe("fulfilled");
    expect(settled[1]!.status).toBe("rejected");
    expect(((settled[1] as PromiseRejectedResult).reason as { errorCode?: string }).errorCode).toBe("GENERATION_HELD_FOR_REVIEW");
    expect((await jobOf(corrupt.id)).status).toBe("OPERATOR_HOLD");
    expect(await financial(fx)).toEqual(MONEY_HELD);
  }, 150_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // Operator resolution (real transactions)
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  const operator = () => issueHostAuthority({ operatorRef: "ops.test", hostUser: "tester", hostName: "ci" });
  const REASON = "Evidence verified by an operator; releasing the reservation.";
  const releases = (jobId: string) => admin.creditLedgerEntry.findMany({ where: { jobId, type: "RELEASE" } });

  it("RESOLUTION: one validated full release, no charge, correct balance, FAILED_VALIDATION with completedAt, heldAt and hold reason retained, audit metadata on the RELEASE", async () => {
    const h = await heldJob("script");
    const dry = await resolveHeldJob(admin, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: true });
    expect(dry).toEqual({ kind: "DRY_RUN_OK", jobId: h.job.id, releasableAmount: RESERVED });
    await expectHeld(h, "script"); // the dry run changed nothing
    const r = await resolveHeldJob(admin, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: false });
    expect(r).toEqual({ kind: "RESOLVED", jobId: h.job.id, releasedAmount: RESERVED });
    const j = await jobOf(h.job.id);
    expect(j.status).toBe("FAILED_VALIDATION");
    expect(j.completedAt).not.toBeNull();
    expect(j.heldAt?.getTime()).toBe((await jobOf(h.job.id)).heldAt?.getTime());
    expect(j.errorCode).toBe("COMPLETION_SNAPSHOT_INVALID");
    const f = await financial(h.fx);
    expect([f.reserve, f.charge, f.release, f.reserved, f.available]).toEqual([RESERVED, 0, RESERVED, 0, 1000]);
    const [rel] = await releases(h.job.id);
    expect(rel!.metadataJson).toMatchObject({ kind: "OPERATOR_HOLD_RESOLUTION", outcome: "FULL_RELEASE_NO_CHARGE", operator: "ops.test", reason: REASON, holdReason: "COMPLETION_SNAPSHOT_INVALID" });
  }, 90_000);

  it("RESOLUTION refuses inconsistent evidence (missing / foreign / prior-settled ledger, unheld reservation) and the hold is PRESERVED with every money row untouched", async () => {
    const h = await heldJob("slides");
    await admin.creditLedgerEntry.create({ data: { workspaceId: h.fx.wsId, type: "CHARGE", amount: 5, jobId: h.job.id, quoteId: h.job.quoteId } }); // a prior conflicting settlement
    const before = await financial(h.fx);
    expect(await resolveHeldJob(admin, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: false })).toEqual({ kind: "REFUSED", jobId: h.job.id, reason: "LEDGER_NOT_EXACT" });
    expect((await jobOf(h.job.id)).status).toBe("OPERATOR_HOLD");
    expect(await financial(h.fx)).toEqual(before);
    await admin.creditLedgerEntry.deleteMany({ where: { jobId: h.job.id, type: "CHARGE" } });
    await admin.workspaceCreditBalance.update({ where: { workspaceId: h.fx.wsId }, data: { reservedCredits: 10, availableCredits: 990 } }); // the balance does not hold the reservation
    expect(await resolveHeldJob(admin, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: false })).toEqual({ kind: "REFUSED", jobId: h.job.id, reason: "BALANCE_INCONSISTENT" });
    expect((await jobOf(h.job.id)).status).toBe("OPERATOR_HOLD");
    expect(await releases(h.job.id)).toHaveLength(0);
  }, 90_000);

  it("RESOLUTION unauthorized execution is refused before any read or write", async () => {
    const h = await heldJob("voice");
    await expect(resolveHeldJob(admin, { jobId: h.job.id, reason: REASON, authority: { operatorRef: "ops.test", hostUser: "x", hostName: "y", boundary: "HOST_CLI" } as never, dryRun: false })).rejects.toBeInstanceOf(ResolutionUnauthorizedError);
    await expectHeld(h, "voice");
  }, 90_000);

  it("RESOLUTION repeated and CONCURRENT: exactly one RELEASE ever; no deadlock", async () => {
    const h = await heldJob("script");
    const a = newSessionClient(setup.url);
    const b = newSessionClient(setup.url);
    temp.push(a, b);
    const settled = await Promise.allSettled([
      resolveHeldJob(a, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: false }),
      resolveHeldJob(b, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: false }),
    ]);
    for (const r of settled) if (r.status === "rejected") expect(isDeadlock(r.reason)).toBe(false);
    const kinds = settled.map((r) => (r.status === "fulfilled" ? r.value.kind : "ERROR")).sort();
    expect(kinds).toEqual(["NOT_HELD", "RESOLVED"]);
    expect(await resolveHeldJob(admin, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: false })).toMatchObject({ kind: "NOT_HELD", status: "FAILED_VALIDATION", alreadyResolvedByOperator: true });
    expect(await releases(h.job.id)).toHaveLength(1);
    const f = await financial(h.fx);
    expect([f.release, f.reserved, f.available]).toEqual([RESERVED, 0, 1000]);
  }, 120_000);

  it("RESOLUTION AMBIGUOUS COMMIT: the commit succeeds but the caller sees an error; re-running finds the resolution (alreadyResolvedByOperator) and releases nothing again", async () => {
    const h = await heldJob("video");
    const losing = new Proxy(admin, {
      get: (t, k) =>
        k === "$transaction"
          ? async (fn: unknown, o?: unknown) => {
              await (t.$transaction as (f: unknown, p?: unknown) => Promise<unknown>)(fn, o);
              throw new Error("lost commit acknowledgement");
            }
          : typeof (t as unknown as Record<string | symbol, unknown>)[k] === "function"
            ? ((t as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[k] as (...a: unknown[]) => unknown).bind(t)
            : (t as unknown as Record<string | symbol, unknown>)[k],
    }) as PrismaClient;
    await expect(resolveHeldJob(losing, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: false })).rejects.toThrow("lost commit acknowledgement");
    expect(await resolveHeldJob(admin, { jobId: h.job.id, reason: REASON, authority: operator(), dryRun: false })).toMatchObject({ kind: "NOT_HELD", alreadyResolvedByOperator: true });
    expect(await releases(h.job.id)).toHaveLength(1);
  }, 90_000);


  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // Fix2C / F56. DETERMINISTIC script-publication concurrency against the REAL outline approval. Both transaction orders are forced by PARKING one real transaction directly AFTER it has
  // acquired the Course lock (a gate inside the session's transaction wrapper, released explicitly) and OBSERVING the other transaction waiting on that lock through pg_stat_activity.
  // No sleeps decide an order, no pointer is updated by hand, the real worker and the real approveOutlineVersion run unmodified. Direct SQL is used only for fixtures and observation.
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  /** A session whose interactive transactions stop (once) right after the Course row lock statement returned, until `go` opens. Everything else passes through to the real database. */
  /** `skipLocks`: how many Course-lock statements to let pass first. The REAL worker takes the Course lock twice (preflight, then completion); the publication boundary is the SECOND one. */
  const parkAfterCourseLock = (real: PrismaClient, parked: Gate, go: Gate, skipLocks = 0): PrismaClient => {
    let done = false;
    let seen = 0;
    const bindIf = (v: unknown, t: object) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v);
    const wrapTx = (tx: object): object =>
      new Proxy(tx, {
        get: (t, k) => {
          const v = (t as Record<string | symbol, unknown>)[k];
          if (k !== "$queryRaw") return bindIf(v, t);
          return async (...args: unknown[]) => {
            const result = await (v as (...a: unknown[]) => Promise<unknown>).apply(t, args);
            const text = Array.isArray(args[0]) ? (args[0] as string[]).join("?") : "";
            if (!done && text.includes("FOR NO KEY UPDATE") && seen++ >= skipLocks) {
              done = true;
              parked.open(); // the Course lock is HELD by this transaction from here on
              await go.promise;
            }
            return result;
          };
        },
      });
    return new Proxy(real, {
      get: (target, key) => {
        if (key === "$transaction") {
          return (fn: (tx: object) => Promise<unknown>, opts?: unknown) => (target.$transaction as (f: unknown, p?: unknown) => Promise<unknown>)((tx: object) => fn(wrapTx(tx)), opts);
        }
        return bindIf((target as unknown as Record<string | symbol, unknown>)[key], target);
      },
    }) as PrismaClient;
  };
  const noDeadlock = (settled: PromiseSettledResult<unknown>[]) => {
    for (const r of settled) {
      if (r.status === "rejected") expect(isDeadlock(r.reason), "PostgreSQL 40P01 is a test failure").toBe(false);
      expect(r.status).toBe("fulfilled");
    }
  };

  it("[script] F56 ORDER A: the REAL outline approval holds the Course lock FIRST; the REAL worker completion waits on it, then publishes born-STALE; the current script pointer is preserved", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    const o2 = await secondOutline(fx, c);
    const parked = new Gate();
    const go = new Gate();
    const approver = parkAfterCourseLock(session(), parked, go);
    const worker = session();
    const workerPid = await pidOf(worker);
    const before = await pointers(c);
    let approving!: Promise<unknown>;
    // D75: the approval takes (and parks on) the Course lock DURING the provider call, after the preflight succeeded; the worker's COMPLETION then waits on it
    hooks.during = async () => {
      approving = start(() => as(approver, () => approveOutlineVersion(fx.wsId, fx.courseId, o2, fx.userId)));
      await parked.promise; // the approval transaction owns the Course lock and is parked
    };
    const completing = start(() => runJob(worker, job.id));
    await parked.promise;
    await waitBlocked(workerPid, "script completion waits on the Course lock held by the parked outline approval");
    expect((await jobOf(job.id)).status).toBe("RUNNING"); // nothing was published or settled while the approval held the lock
    expect(await versionCount("script", c)).toBe(2);
    go.open();
    const settled = await Promise.allSettled([approving, completing]);
    noDeadlock(settled);
    const done = await jobOf(job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect((await versionRow("script", done.targetId!)).status).toBe("STALE"); // born-STALE: the approval's cascade ran before this publication
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).approvedOutlineVersionId).toBe(o2);
    const after = await pointers(c);
    expect(after.currentScript).toBe(before.currentScript); // a stale result never takes over the current pointer
    expect(after.approvedScript).toBe(before.approvedScript);
    expect(after.last).toBe(before.last + 1); // the version number was consumed exactly once
    expect(await versionCount("script", c)).toBe(3);
    await expectSettled(fx, job.id, "SOME"); // exactly one settlement: CHARGE + RELEASE = the reservation, nothing reserved
    expect((await admin.creditLedgerEntry.findMany({ where: { jobId: job.id, type: { in: ["CHARGE", "RELEASE"] } } })).length).toBeGreaterThanOrEqual(1);
    expect(calls.provider).toBe(1); // the Course-lock wait never repeated the provider call
  }, 90_000);

  it("[script] F56 ORDER B: the REAL worker publication holds the Course lock FIRST (parked after publishing intent); the REAL outline approval waits on it, then the published script is staled", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    const o2 = await secondOutline(fx, c);
    const parked = new Gate();
    const go = new Gate();
    const publisher = parkAfterCourseLock(session(), parked, go, 1); // skip the preflight's Course lock: park the COMPLETION (publication) transaction
    const approver = session();
    const approverPid = await pidOf(approver);
    const before = await pointers(c);
    const completing = start(() => runJob(publisher, job.id));
    await parked.promise; // the completion transaction owns the Course lock and is parked
    const approving = start(() => as(approver, () => approveOutlineVersion(fx.wsId, fx.courseId, o2, fx.userId)));
    await waitBlocked(approverPid, "outline approval waits on the Course lock held by the parked script publication");
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).approvedOutlineVersionId).toBe(c.outlineId); // the approval has not applied
    go.open();
    const settled = await Promise.allSettled([completing, approving]);
    noDeadlock(settled);
    const done = await jobOf(job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).approvedOutlineVersionId).toBe(o2);
    expect((await versionRow("script", done.targetId!)).status).toBe("STALE"); // published first (current basis), then staled by the real approval's cascade
    const after = await pointers(c);
    expect(after.last).toBe(before.last + 1);
    expect(await versionCount("script", c)).toBe(3);
    await expectSettled(fx, job.id, "SOME"); // the approval did not touch the job, the reservation or the ledger
    expect((await admin.creditLedgerEntry.findMany({ where: { jobId: job.id, type: "CHARGE" } })).length).toBe(1);
    expect(calls.provider).toBe(1);
  }, 90_000);


  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // Fix2C (fixtures). The generic stale-recovery unit tests that used `script` as an arbitrary non-slide-plan stage were re-seeded with `research` (script now takes the protective path).
  // These real-database tests keep the equivalent SCRIPT coverage of the historical contracts: atomic single release, idempotent repeat, and the "no RESERVE entry" case.
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  it("[script] a REPEATED recovery of an already recovered job performs nothing: exactly one RELEASE, balance unchanged", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    expect(await recoverNow(session(), job.id)).toBe("RECOVERED");
    const after = await financial(fx);
    expect(await recoverNow(session(), job.id)).toBe("SKIPPED");
    expect(await financial(fx)).toEqual(after);
    expect((await admin.creditLedgerEntry.findMany({ where: { jobId: job.id, type: "RELEASE" } })).length).toBe(1);
    expect([after.charge, after.release, after.reserved, after.available]).toEqual([0, RESERVED, 0, 1000]);
  }, 90_000);

  it("[script] a job with NO RESERVE entry is no longer silently failed by recovery (the historical non-validating path): it is HELD, nothing is released or written to the ledger", async () => {
    const { fx, c } = await fixture();
    const job = await acceptedJob(fx, c, "script");
    await admin.creditLedgerEntry.deleteMany({ where: { jobId: job.id } });
    const ledgerBefore = await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId } });
    expect(await recoverNow(session(), job.id)).toBe("HELD");
    const j = await jobOf(job.id);
    expect([j.status, j.errorCode, j.completedAt]).toEqual(["OPERATOR_HOLD", "COMPLETION_EVIDENCE_UNCONFIRMED", null]);
    expect(await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId } })).toBe(ledgerBefore);
  }, 90_000);

});
