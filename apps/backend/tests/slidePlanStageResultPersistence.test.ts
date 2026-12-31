import { beforeAll, describe, expect, it } from "vitest";
import { inspect } from "node:util";
import { Prisma } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import { runSlidePlanStage } from "../src/lib/slides/planner/slidePlanStageAdapter";
import { buildSentenceIndex, scriptFingerprint } from "../src/lib/slides/planner/sentenceIndexer";
import {
  faithfulSummaryDraft,
  validExactQuoteDraft,
} from "../src/lib/slides/experiments/mockClaudeResponses";
import { SlidePlanPersistenceError } from "../src/modules/lessonPlans/slidePlanPersistence";
import { registerPublicationCourseLockForTests } from "../src/modules/generation/slidePlanPublicationLock";
import { MAX_SLIDE_PLAN_SLIDES } from "../src/lib/slides/planner/slidePlanDraftSchema";
import { DRAFT_SCHEMA_VERSION } from "../src/lib/slides/planner/slidePlanDraftSchema";
import { buildSlidePlanPrompt } from "../src/lib/slides/planner/slidePlanPrompt";
import { AUTHORIZATION_PHRASE, createExperimentalAuthorization } from "../src/lib/slides/planner/realPlannerConfig";
import type { ApprovedScriptInput } from "../src/lib/slides/sourceSpanResolver";
import { CONFIG, FIX, authFor, context, fakeTransport, okResponse } from "./slideRealPlannerHelpers";

/**
 * A4-R3-3 unit tests against an in-memory stand-in. They prove LOGIC (checks, ordering, which writes happen, error
 * codes, replay rules). They do NOT prove row locking, unique-index behavior under real concurrency, trigger/CHECK
 * enforcement or rollback of the version counter: those are covered only by the opt-in PostgreSQL suite
 * (slidePlanStageResultPersistence.postgres.integration.test.ts), which is skipped unless SLIDE_PLAN_DB_TEST_URL is set.
 * lib/prisma builds a client at import; presetting the documented globalThis singleton keeps that import inert.
 */
(globalThis as { prisma?: unknown }).prisma = {};
const svcP = import("../src/modules/lessonPlans/slidePlans.stageResult.service");

type Row = Record<string, unknown> & { id: string };
const SV = FIX.script.scriptVersionId;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function makeData() {
  return {
    courses: [
      { id: "C1", workspaceId: "W1" },
      { id: "C2", workspaceId: "W2" },
    ] as Row[],
    lessons: [
      { id: "L1", courseId: "C1", approvedScriptVersionId: SV, lastSlidePlanVersionNumber: 0 },
      { id: "L2", courseId: "C1", approvedScriptVersionId: null, lastSlidePlanVersionNumber: 0 },
    ] as Row[],
    scripts: [
      { id: SV, lessonId: "L1", courseId: "C1", status: "APPROVED", contentJson: { sections: clone(FIX.script.sections) } },
      { id: "sv-new", lessonId: "L1", courseId: "C1", status: "APPROVED", contentJson: { sections: clone(FIX.script.sections) } },
    ] as Row[],
    jobs: [job("J1"), job("J2")] as Row[],
    plans: [] as Row[],
    created: new Set<string>(), // ids of rows created by the service itself (rolled back with its transaction)
    events: [] as string[],
    /** Whether the stand-in reports the job row as written by the current transaction (xmin = txid_current()). */
    jobOwned: true,
    /** Models an aborted PostgreSQL transaction after a failed statement: any further call is refused and counted. */
    abortedTx: false,
    callsAfterAbort: 0,
    calls: 0,
    txCount: 0,
  };
}
type Data = ReturnType<typeof makeData>;
function job(id: string, over: Record<string, unknown> = {}): Row {
  return {
    id,
    courseId: "C1",
    stage: "slide_plan",
    status: "RUNNING",
    completedAt: null,
    targetType: null,
    targetId: null,
    inputSnapshot: { lessonId: "L1" },
    ...over,
  };
}
const p2002 = () => new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" });

function fakeDb(d: Data, hooks: { beforeCreate?: () => void } = {}): PrismaClient {
  const client = {
    course: {
      findFirst: async (a: { where: { id: string; workspaceId: string } }) =>
        d.courses.find((c) => c.id === a.where.id && c.workspaceId === a.where.workspaceId) ?? null,
    },
    lesson: {
      findUnique: async (a: { where: { id: string } }) => {
        const l = d.lessons.find((x) => x.id === a.where.id);
        return l ? { ...l } : null;
      },
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        d.events.push("lesson.update");
        const l = d.lessons.find((x) => x.id === a.where.id)!;
        l.lastSlidePlanVersionNumber =
          (l.lastSlidePlanVersionNumber as number) +
          (a.data.lastSlidePlanVersionNumber as { increment: number }).increment;
        return { ...l };
      },
    },
    scriptVersion: {
      findUnique: async (a: { where: { id: string } }) => {
        const s = d.scripts.find((x) => x.id === a.where.id);
        return s ? { ...s } : null;
      },
    },
    generationJob: {
      findUnique: async (a: { where: { id: string } }) => {
        const j = d.jobs.find((x) => x.id === a.where.id);
        return j ? { ...j } : null;
      },
    },
    slidePlanVersion: {
      findUnique: async (a: { where: { generationJobId: string } }) => {
        const p = d.plans.find((x) => x.generationJobId === a.where.generationJobId);
        return p ? { ...p } : null;
      },
      create: async (a: { data: Record<string, unknown> }) => {
        hooks.beforeCreate?.();
        if (d.plans.some((p) => p.generationJobId && p.generationJobId === a.data.generationJobId)) {
          d.abortedTx = true; // PostgreSQL aborts the whole transaction after a failed statement
          throw p2002();
        }
        d.events.push("plan.create");
        const row: Row = {
          id: `plan-${d.plans.length + 1}`,
          approvedAt: null,
          isStale: false,
          staleAt: null,
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, d.plans.length)),
          updatedAt: new Date(),
          ...a.data,
        };
        d.plans.push(row);
        d.created.add(row.id);
        return { ...row };
      },
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      // F70 / D57-D59: the Course-first publication lock statements (slidePlanPublicationLock.ts). They add NO event, so every ordering assertion below about the job / script / lesson
      // locks stays exactly as it was; the Course statement is answered for the test course (ownership itself is still decided by `course.findFirst`, as before).
      if (/current_setting\('lock_timeout'\)/.test(sql)) return [{ v: "0" }];
      if (/set_config\('lock_timeout'/.test(sql)) return [];
      if (/FROM "Course"/.test(sql) && /FOR KEY SHARE/.test(sql)) return [{ id: CTX.courseId }];
      d.events.push(/GenerationJob/.test(sql) ? "lock.job" : /ScriptVersion/.test(sql) ? "lock.script" : "lock.lesson");
      return /GenerationJob/.test(sql) ? [{ owned: d.jobOwned }] : [];
    },
    // Stands in for rollback of THIS transaction's own writes only (counter and plans).
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      d.txCount += 1;
      d.abortedTx = false;
      const counters = d.lessons.map((l) => l.lastSlidePlanVersionNumber);
      const before = new Set(d.created);
      try {
        return await fn(new Proxy(client as object, {})); // F77: an independent transaction identity per transaction (see helpers/slidePlanGenerationDb.ts)
      } catch (e) {
        d.lessons.forEach((l, i) => (l.lastSlidePlanVersionNumber = counters[i]));
        // only THIS transaction's own rows roll back; another writer's committed row survives
        d.plans = d.plans.filter((p) => !d.created.has(p.id) || before.has(p.id));
        d.created = before;
        throw e;
      } finally {
        d.abortedTx = false; // rollback ends the aborted transaction
      }
    },
  };
  // Every statement counts, and any statement issued after the transaction aborted is refused like PostgreSQL's 25P02.
  const guard = (f: (...a: never[]) => unknown) =>
    async (...a: never[]) => {
      d.calls += 1;
      if (d.abortedTx) {
        d.callsAfterAbort += 1;
        throw new Error("25P02: current transaction is aborted, commands ignored until end of transaction block");
      }
      return f(...a);
    };
  const c = client as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(c)) {
    if (k === "$transaction") continue;
    if (typeof v === "function") c[k] = guard(v as never);
    else if (v && typeof v === "object")
      for (const [m, f] of Object.entries(v as Record<string, unknown>))
        (v as Record<string, unknown>)[m] = guard(f as never);
  }
  return client as unknown as PrismaClient;
}

const CTX = { workspaceId: "W1", courseId: "C1" };
const SENTINEL = "SENTINEL_RAW_PROVIDER_TEXT";

async function stageResult(draft: unknown) {
  const t = fakeTransport([okResponse(JSON.stringify(draft))]);
  const r = await runSlidePlanStage({
    lessonId: "L1",
    script: FIX.script,
    scriptSnapshot: { scriptVersionId: SV, scriptFingerprint: scriptFingerprint(FIX.script) },
    config: { ...CONFIG },
    executionMode: "offline_test",
    transport: t,
    authorization: authFor(CONFIG),
  });
  if (r.kind !== "success") throw new Error(`fixture stage run failed: ${r.kind}`);
  return r;
}
let base: Awaited<ReturnType<typeof stageResult>>;
let alt: Awaited<ReturnType<typeof stageResult>>;
beforeAll(async () => {
  const index = buildSentenceIndex(FIX.script);
  base = await stageResult(validExactQuoteDraft(index));
  alt = await stageResult(faithfulSummaryDraft(index));
});

const FP = () => scriptFingerprint(FIX.script);
const req = (over: Record<string, unknown> = {}, sr?: unknown) => ({
  generationJobId: "J1",
  lessonId: "L1",
  expectedScriptVersionId: SV,
  expectedScriptFingerprint: FP(),
  stageResult: (sr ?? { ...clone(base), rawProviderEcho: SENTINEL }) as never,
  ...over,
});
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? "OTHER";
  }
  return null;
};
const noWrites = (d: Data) => {
  expect(d.plans).toHaveLength(0);
  expect(d.events).not.toContain("plan.create");
  expect(d.events).not.toContain("lesson.update");
};

describe("A4-R3-3 persistence: success", () => {
  it("persists a job-bound, unapproved AI_GENERATED plan for the snapshot script", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const out = await persistSlidePlanStageResult(fakeDb(d), CTX, req());
    expect(out).toMatchObject({
      lessonId: "L1",
      scriptVersionId: SV,
      scriptFingerprint: FP(),
      generationJobId: "J1",
      version: 1,
      approvalStatus: "PENDING_REVIEW",
      replayed: false,
    });
    expect(d.plans[0]).toMatchObject({
      sourceType: "AI_GENERATED",
      generationJobId: "J1",
      promptVersion: base.versions.promptVersion,
      approvalStatus: "PENDING_REVIEW",
      isStale: false,
      approvedAt: null,
      planSchemaVersion: "2.0",
      validationState: base.validationState,
    });
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBeUndefined();
  });
  it("takes locks in the documented order before any write", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    await persistSlidePlanStageResult(fakeDb(d), CTX, req());
    expect(d.events).toEqual(["lock.job", "lock.script", "lock.lesson", "lesson.update", "plan.create"]);
  });
  it("preserves the server-derived review-item snapshot, matching the stage result's open ids", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const out = await persistSlidePlanStageResult(fakeDb(d), CTX, req());
    const stored = (d.plans[0]!.reviewItemsJson as { id: string; fingerprint: string }[]).map((i) => i.id);
    expect([...stored].sort()).toEqual([...base.openReviewItemIds].sort());
    expect([...out.reviewItemIds].sort()).toEqual([...base.openReviewItemIds].sort());
    expect((d.plans[0]!.reviewItemsJson as { fingerprint?: string }[]).every((i) => typeof i.fingerprint === "string")).toBe(true);
    expect(d.plans[0]!.validationDiagnosticsJson).toHaveProperty("items");
  });
  it("stores no raw model output and no stage-result extras (usage, diagnostics, advisories, eligibility)", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    await persistSlidePlanStageResult(fakeDb(d), CTX, req());
    const text = JSON.stringify(d.plans);
    expect(text).not.toContain(SENTINEL);
    expect(text).not.toContain("rawText");
    expect(text).not.toContain("technicalRenderEligibility");
    expect(text).not.toContain("actualUsage");
    expect(Object.keys(d.plans[0]!)).not.toContain("rawText");
  });
  it("is born PENDING_REVIEW for every accepted validation state; technical eligibility is never approval", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    for (const r of [base, alt]) {
      const d = makeData();
      const out = await persistSlidePlanStageResult(fakeDb(d), CTX, req({}, clone(r)));
      expect(out.approvalStatus).toBe("PENDING_REVIEW");
      expect(d.plans[0]!.approvalStatus).toBe("PENDING_REVIEW");
      expect(d.plans[0]!.approvedAt).toBeNull();
      if (r.technicalRenderEligibility.eligible) expect(out.validationState).toBe("PASS");
    }
  });
  it("lets a separate job for the same lesson create a separate, later version and leaves history untouched", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    const first = await persistSlidePlanStageResult(db, CTX, req());
    const snapshot = clone(d.plans[0]);
    const second = await persistSlidePlanStageResult(db, CTX, req({ generationJobId: "J2" }, clone(alt)));
    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(second.slidePlanVersionId).not.toBe(first.slidePlanVersionId);
    expect(clone(d.plans[0])).toEqual(snapshot);
    expect(d.plans).toHaveLength(2);
  });
});

describe("A4-R3-3 persistence: ownership and job identity", () => {
  it.each([
    ["workspace", () => ({ workspaceId: "W2", courseId: "C1" }), "NOT_FOUND"],
    ["unknown course", () => ({ workspaceId: "W1", courseId: "CX" }), "NOT_FOUND"],
  ])("rejects the wrong %s", async (_n, c, expected) => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    expect(await code(persistSlidePlanStageResult(fakeDb(d), c(), req()))).toBe(expected);
    noWrites(d);
  });
  it("rejects an unknown lesson and a lesson of another course", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.lessons.push({ id: "L3", courseId: "C2", approvedScriptVersionId: null, lastSlidePlanVersionNumber: 0 });
    const sr = { ...clone(base), lessonId: "L3" };
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({ lessonId: "L3" }, sr)))).toBe("NOT_FOUND");
    const sr2 = { ...clone(base), lessonId: "LX" };
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({ lessonId: "LX" }, sr2)))).toBe("NOT_FOUND");
    noWrites(d);
  });
  it("rejects a stage result describing a different lesson than the request", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({}, { ...clone(base), lessonId: "L2" })))).toBe("INVALID_INPUT");
    noWrites(d);
  });
  it("rejects an unknown job, a job of another course, another stage, or another lesson", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const cases: [string, Row | null, string][] = [
      ["unknown", null, "NOT_FOUND"],
      ["course", job("J1", { courseId: "C2" }), "JOB_MISMATCH"],
      ["stage", job("J1", { stage: "script" }), "JOB_MISMATCH"],
      ["lesson", job("J1", { inputSnapshot: { lessonId: "L2" } }), "JOB_MISMATCH"],
      ["no binding", job("J1", { inputSnapshot: null }), "JOB_MISMATCH"],
      ["contradicting target", job("J1", { targetType: "lesson", targetId: "L2" }), "JOB_MISMATCH"],
      ["foreign target type", job("J1", { targetType: "scriptVersion", targetId: "x" }), "JOB_MISMATCH"],
    ];
    for (const [name, j, expected] of cases) {
      const d = makeData();
      d.jobs = j ? [j] : [];
      expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req())), name).toBe(expected);
      noWrites(d);
    }
  });
  it("accepts a lesson binding carried by targetType/targetId", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.jobs = [job("J1", { inputSnapshot: null, targetType: "lesson", targetId: "L1" })];
    expect((await persistSlidePlanStageResult(fakeDb(d), CTX, req())).replayed).toBe(false);
  });
  it("A4-R3-4A: also accepts the generation module's capitalised 'Lesson' target (with a nested-only snapshot), without weakening identity checks", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    // what a real slide_plan job looks like: the lesson at the top level of the snapshot AND in the target
    const real = (over: Record<string, unknown>) =>
      job("J1", { inputSnapshot: { lessonId: "L1", stageInput: { lessonId: "L1" } }, targetType: "Lesson", targetId: "L1", ...over });
    for (const [name, j, expected] of [
      ["Lesson target + matching snapshot", real({}), null],
      ["Lesson target alone", real({ inputSnapshot: null }), null],
      ["lowercase target still accepted", real({ targetType: "lesson" }), null],
      ["Lesson target contradicting the snapshot", real({ targetId: "L2" }), "JOB_MISMATCH"],
      ["Lesson target for another lesson than requested", real({ inputSnapshot: null, targetId: "L2" }), "JOB_MISMATCH"],
      ["other capitalisation", real({ targetType: "LESSON" }), "JOB_MISMATCH"],
      ["padded type", real({ targetType: "Lesson " }), "JOB_MISMATCH"],
      ["a different model name", real({ targetType: "SlideDeckVersion" }), "JOB_MISMATCH"],
      ["Lesson type but no target id and no snapshot lesson", real({ inputSnapshot: null, targetId: null }), "JOB_MISMATCH"],
    ] as const) {
      const d = makeData();
      d.jobs = [j];
      expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req())), name).toBe(expected);
      if (expected) noWrites(d);
    }
  });
  it("only creates for an in-flight job: RUNNING, or SUCCEEDED inside the worker's success transaction", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    for (const [status, completedAt, expected] of [
      ["RUNNING", null, null],
      ["SUCCEEDED", null, null],
      ["SUCCEEDED", new Date(), "JOB_STATE"],
      ["QUEUED", null, "JOB_STATE"],
      ["FAILED", null, "JOB_STATE"],
      ["FAILED_VALIDATION", null, "JOB_STATE"],
      ["CANCELLED", null, "JOB_STATE"],
    ] as const) {
      const d = makeData();
      d.jobs = [job("J1", { status, completedAt })];
      expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req())), `${status}/${completedAt}`).toBe(expected);
      if (expected) noWrites(d);
    }
  });
});

describe("A4-R3-3 hardening: job transaction ownership (M1)", () => {
  it("a SUCCEEDED job with a null completedAt is accepted only when THIS transaction wrote the job row", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const owned = makeData();
    owned.jobs = [job("J1", { status: "SUCCEEDED", completedAt: null })];
    expect((await persistSlidePlanStageResult(fakeDb(owned), CTX, req())).replayed).toBe(false);
    // committed/seeded SUCCEEDED with a null completedAt: same row values, but not written by this transaction
    const seeded = makeData();
    seeded.jobs = [job("J1", { status: "SUCCEEDED", completedAt: null })];
    seeded.jobOwned = false;
    expect(await code(persistSlidePlanStageResult(fakeDb(seeded), CTX, req()))).toBe("JOB_STATE");
    noWrites(seeded);
    expect(seeded.events).toEqual(["lock.job"]); // refused before the script and lesson locks
  });
  it("fails closed when the ownership probe returns nothing usable", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.jobs = [job("J1", { status: "SUCCEEDED", completedAt: null })];
    const db = fakeDb(d);
    const raw = (db as unknown as { $queryRaw: (s: TemplateStringsArray) => Promise<unknown> }).$queryRaw;
    (db as unknown as { $queryRaw: unknown }).$queryRaw = async (s: TemplateStringsArray) =>
      /GenerationJob/.test(s.join("?")) ? [] : raw(s);
    expect(await code(persistSlidePlanStageResult(db, CTX, req()))).toBe("JOB_STATE");
    noWrites(d);
  });
  it("does not weaken the other states: RUNNING needs no ownership; every other state is refused whatever the probe says", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const running = makeData();
    running.jobOwned = false;
    expect((await persistSlidePlanStageResult(fakeDb(running), CTX, req())).version).toBe(1);
    for (const status of ["QUEUED", "FAILED", "FAILED_VALIDATION", "PAUSED_FOR_CREDITS", "CANCEL_REQUESTED", "CANCELLED"]) {
      const d = makeData();
      d.jobs = [job("J1", { status, completedAt: null })];
      d.jobOwned = true;
      expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req())), status).toBe("JOB_STATE");
      noWrites(d);
    }
    const finished = makeData();
    finished.jobs = [job("J1", { status: "SUCCEEDED", completedAt: new Date() })];
    expect(await code(persistSlidePlanStageResult(fakeDb(finished), CTX, req()))).toBe("JOB_STATE");
  });
  it("replay of an already persisted job does not depend on ownership", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    await persistSlidePlanStageResult(fakeDb(d), CTX, req());
    d.jobs[0] = job("J1", { status: "SUCCEEDED", completedAt: new Date() });
    d.jobOwned = false;
    expect((await persistSlidePlanStageResult(fakeDb(d), CTX, req())).replayed).toBe(true);
  });
});

describe("A4-R3-3 hardening: D4 slide cap at the persistence boundary", () => {
  const nSlides = (n: number) => {
    const script = {
      scriptVersionId: `sv-${n}`,
      sections: [
        {
          id: "section-1",
          heading: "",
          content: Array.from({ length: n }, (_, i) => `Topic number ${i + 1} matters. Its detail number ${i + 1} is explained here.`).join("\n\n"),
        },
      ],
    } as ApprovedScriptInput;
    const ids = buildSentenceIndex(script).sentences.map((s) => s.id);
    const slides = Array.from({ length: n }, (_, i) => ({
      layoutIntent: "key-concept",
      title: { provenance: "exact-quote", sentenceIds: [ids[2 * i]] },
      elements: [{ id: `e${i}`, type: "paragraph", provenance: "exact-quote", sentenceIds: [ids[2 * i + 1]] }],
      narration: [{ sentenceIds: [ids[2 * i], ids[2 * i + 1]] }],
    }));
    return { script, raw: JSON.stringify({ draftVersion: DRAFT_SCHEMA_VERSION, slides }) };
  };
  async function twenty() {
    const { script, raw } = nSlides(20);
    const prompt = buildSlidePlanPrompt({ index: buildSentenceIndex(script), script });
    const auth = createExperimentalAuthorization({
      confirmation: AUTHORIZATION_PHRASE,
      authorizedBy: "test-user",
      scope: {
        modelId: CONFIG.modelId,
        promptFingerprint: prompt.fingerprint,
        scriptFingerprint: scriptFingerprint(script),
        wireSchemaFingerprint: context().wireFp,
        maxCalls: CONFIG.maxCalls,
        maxEstimatedCostMicroUsd: CONFIG.maxEstimatedCostMicroUsd,
      },
    });
    const r = await runSlidePlanStage({
      lessonId: "L1",
      script,
      scriptSnapshot: { scriptVersionId: script.scriptVersionId, scriptFingerprint: scriptFingerprint(script) },
      config: { ...CONFIG },
      executionMode: "offline_test",
      transport: fakeTransport([okResponse(raw)]),
      authorization: auth,
    });
    if (r.kind !== "success") throw new Error(`fixture run failed: ${r.kind}`);
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = script.scriptVersionId;
    d.scripts[0] = {
      id: script.scriptVersionId,
      lessonId: "L1",
      courseId: "C1",
      status: "APPROVED",
      contentJson: { sections: [], content: script.sections[0]!.content }, // manual-script shape: one section-1
    } as Row;
    return { r, d, script };
  }
  const reqFor20 = (r: Awaited<ReturnType<typeof twenty>>["r"], script: ApprovedScriptInput) => ({
    generationJobId: "J1",
    lessonId: "L1",
    expectedScriptVersionId: script.scriptVersionId,
    expectedScriptFingerprint: scriptFingerprint(script),
    stageResult: clone(r) as never,
  });
  it("uses the single authoritative constant", () => {
    expect(MAX_SLIDE_PLAN_SLIDES).toBe(20);
  });
  it("accepts exactly 20 slides when otherwise valid", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { r, d, script } = await twenty();
    expect(r.plan.slides).toHaveLength(20);
    const out = await persistSlidePlanStageResult(fakeDb(d), CTX, reqFor20(r, script));
    expect(out.approvalStatus).toBe("PENDING_REVIEW");
    expect((d.plans[0]!.planJson as unknown[]).length).toBe(20);
  });
  it("rejects 21 slides whole, with a generic typed error, before any database statement, and persists nothing", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const { r, d, script } = await twenty();
    const over = clone(r);
    over.plan.slides.push(clone(over.plan.slides[19]!));
    expect(over.plan.slides).toHaveLength(21);
    const db = fakeDb(d);
    let err: (Error & { code?: string }) | null = null;
    try {
      await persistSlidePlanStageResult(db, CTX, { ...reqFor20(r, script), stageResult: over as never });
    } catch (e) {
      err = e as Error & { code?: string };
    }
    expect(err?.code).toBe("TOO_MANY_SLIDES");
    expect(err?.message).not.toContain("Topic number");
    expect(d.calls).toBe(0); // no statement of any kind reached the database
    expect(d.plans).toHaveLength(0);
    expect(d.lessons[0]!.lastSlidePlanVersionNumber).toBe(0);
    expect(over.plan.slides).toHaveLength(21); // never truncated
  });
});

describe("A4-R3-3 hardening: privacy-safe errors (M2)", () => {
  const SECRET = "SECRET_LESSON_TEXT_zebra_quote_9f3a";
  const known = () => new Prisma.PrismaClientKnownRequestError(`Invalid \`prisma.x()\` invocation: planJson ${SECRET}`, { code: "P2010", clientVersion: "test" });
  const validation = () => new Prisma.PrismaClientValidationError(`Argument planJson: ${SECRET}`, { clientVersion: "test" });
  const plain = () => new Error(`driver said: ${SECRET}`);
  const helper = () => new SlidePlanPersistenceError("INVALID_INPUT", `planJson.0.title: ${SECRET}`);
  type Inst = (db: PrismaClient, e: () => Error) => void;
  const at = (path: string[]): Inst => (db, e) => {
    let o = db as unknown as Record<string, unknown>;
    for (const k of path.slice(0, -1)) o = o[k] as Record<string, unknown>;
    o[path[path.length - 1]!] = async () => {
      throw e();
    };
  };
  const cases: [string, Inst, () => Error][] = [
    ["course lookup", at(["course", "findFirst"]), known],
    ["lesson lookup", at(["lesson", "findUnique"]), plain],
    ["job lock (raw SQL)", at(["$queryRaw"]), known],
    ["job read", at(["generationJob", "findUnique"]), validation],
    ["replay lookup", at(["slidePlanVersion", "findUnique"]), plain],
    ["script read", at(["scriptVersion", "findUnique"]), known],
    ["counter bump", at(["lesson", "update"]), validation],
    ["insert (Prisma validation error)", at(["slidePlanVersion", "create"]), validation],
    ["insert (plain error)", at(["slidePlanVersion", "create"]), plain],
    ["insert (persistence helper error)", at(["slidePlanVersion", "create"]), helper],
  ];
  const assertSafe = (err: unknown) => {
    const e = err as Error & { code?: string; cause?: unknown };
    expect(e.code).toBe("PERSISTENCE_FAILED");
    expect(e.message).not.toContain(SECRET);
    expect(String(e)).not.toContain(SECRET);
    expect(e.cause).toBeUndefined();
    expect(inspect(e, { depth: 6 })).not.toContain(SECRET);
    expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).not.toContain(SECRET);
  };
  const quiet = async <T>(fn: () => Promise<T>) => {
    const seen: unknown[][] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
    for (const k of Object.keys(orig) as (keyof typeof orig)[]) console[k] = (...a: unknown[]) => void seen.push(a);
    try {
      return { value: await fn().then((v) => ({ ok: v }), (e) => ({ err: e })), seen };
    } finally {
      Object.assign(console, orig);
    }
  };
  it.each(cases)("self-transacting variant: an unexpected %s failure surfaces only a generic typed error", async (_n, install, mk) => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    install(db, mk);
    const out = await quiet(() => persistSlidePlanStageResult(db, CTX, req()));
    assertSafe((out.value as { err?: unknown }).err);
    expect(JSON.stringify(out.seen)).not.toContain(SECRET); // nothing logged
    expect(d.plans).toHaveLength(0);
  });
  it.each(cases)("transaction-joining variant: an unexpected %s failure surfaces only a generic typed error", async (_n, install, mk) => {
    const { persistSlidePlanStageResultIn } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    install(db, mk);
    const out = await quiet(() =>
      (db as unknown as { $transaction: (f: (tx: never) => Promise<unknown>) => Promise<unknown> }).$transaction((tx) =>
        (registerPublicationCourseLockForTests(tx, CTX.courseId, CTX.workspaceId), persistSlidePlanStageResultIn(tx as never, CTX, req())),
      ),
    );
    assertSafe((out.value as { err?: unknown }).err);
    expect(JSON.stringify(out.seen)).not.toContain(SECRET);
  });
  it("an error raised by the transaction machinery itself is also replaced", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const db = fakeDb(makeData());
    (db as unknown as { $transaction: unknown }).$transaction = async () => {
      throw known();
    };
    const out = await quiet(() => persistSlidePlanStageResult(db, CTX, req()));
    assertSafe((out.value as { err?: unknown }).err);
    expect(JSON.stringify(out.seen)).not.toContain(SECRET);
  });
  it("our own typed errors and their codes pass through unchanged", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = "sv-new";
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req()))).toBe("SNAPSHOT_CHANGED");
    expect(await code(persistSlidePlanStageResult(fakeDb(makeData()), { workspaceId: "W2", courseId: "C1" }, req()))).toBe("NOT_FOUND");
  });
});

describe("A4-R3-3 hardening: retry only a unique-key race (L5)", () => {
  it("a deterministic replay mismatch is NOT retried: exactly one transaction", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    await persistSlidePlanStageResult(db, CTX, req());
    d.txCount = 0;
    expect(await code(persistSlidePlanStageResult(db, CTX, req({}, clone(alt))))).toBe("CONFLICT");
    expect(d.txCount).toBe(1);
  });
  it("a unique-key race IS retried once, in a fresh transaction, and resolves to the winner's replay", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const ref = makeData();
    await persistSlidePlanStageResult(fakeDb(ref), CTX, req());
    const d = makeData();
    let raced = false;
    const db = fakeDb(d, {
      beforeCreate: () => {
        if (raced) return;
        raced = true;
        d.plans.push({ ...ref.plans[0]!, id: "plan-winner", version: 1 });
      },
    });
    const out = await persistSlidePlanStageResult(db, CTX, req());
    expect(out).toMatchObject({ slidePlanVersionId: "plan-winner", replayed: true });
    expect(d.txCount).toBe(2);
    expect(d.callsAfterAbort).toBe(0); // nothing was issued through the aborted transaction; the retry used a new one
  });
  it("a unique-key race whose winner differs is retried once, then fails closed with CONFLICT", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const ref = makeData();
    await persistSlidePlanStageResult(fakeDb(ref), CTX, req({}, clone(alt)));
    const d = makeData();
    let raced = false;
    const db = fakeDb(d, {
      beforeCreate: () => {
        if (raced) return;
        raced = true;
        d.plans.push({ ...ref.plans[0]!, id: "plan-winner", version: 1 });
      },
    });
    expect(await code(persistSlidePlanStageResult(db, CTX, req()))).toBe("CONFLICT");
    expect(d.txCount).toBe(2);
    expect(d.callsAfterAbort).toBe(0);
  });
  it("no other error is retried", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = "sv-new";
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req()))).toBe("SNAPSHOT_CHANGED");
    expect(d.txCount).toBe(1);
  });
});

describe("A4-R3-3 persistence: script snapshot guard", () => {
  it("rejects when the approved script moved to another version (scenario A/B), inserting nothing", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = "sv-new";
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req()))).toBe("SNAPSHOT_CHANGED");
    noWrites(d);
  });
  it("never retries or substitutes: a pointer that moves while waiting for the lock is rejected, not followed", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    const orig = (db as unknown as { $queryRaw: (s: TemplateStringsArray) => Promise<unknown[]> }).$queryRaw;
    (db as unknown as { $queryRaw: unknown }).$queryRaw = async (s: TemplateStringsArray) => {
      if (/Lesson/.test(s.join("?"))) d.lessons[0]!.approvedScriptVersionId = "sv-new"; // approval commits as we acquire the lock
      return orig(s);
    };
    expect(await code(persistSlidePlanStageResult(db, CTX, req()))).toBe("SNAPSHOT_CHANGED");
    noWrites(d);
    expect(d.events.filter((e) => e === "lock.lesson")).toHaveLength(1); // one attempt only
  });
  it("rejects when the lesson has no approved script", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = null;
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req()))).toBe("SNAPSHOT_CHANGED");
    noWrites(d);
  });
  it.each(["STALE", "IN_REVIEW", "NOT_STARTED"])("rejects an approved-pointer script whose status is %s", async (status) => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.scripts[0]!.status = status;
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req()))).toBe("SNAPSHOT_CHANGED");
    noWrites(d);
  });
  it("accepts a WAIVED script, as the existing creation service does", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.scripts[0]!.status = "WAIVED";
    expect((await persistSlidePlanStageResult(fakeDb(d), CTX, req())).version).toBe(1);
  });
  it("rejects a wrong expected script version and a wrong expected fingerprint", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({ expectedScriptVersionId: "sv-new" })))).toBe("SNAPSHOT_CHANGED");
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({ expectedScriptFingerprint: "a".repeat(64) })))).toBe("SNAPSHOT_CHANGED");
    noWrites(d);
  });
  it("rejects when the stored script content no longer matches the snapshot fingerprint", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const sections = clone(FIX.script.sections);
    sections[0]!.content = `${sections[0]!.content} Edited afterwards.`;
    d.scripts[0]!.contentJson = { sections };
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req()))).toBe("SNAPSHOT_CHANGED");
    noWrites(d);
  });
  it("rejects a script that cannot be rebuilt, and a script of another lesson", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.scripts[0]!.contentJson = { sections: [] };
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req()))).toBe("SCRIPT_INVALID");
    const d2 = makeData();
    d2.scripts[0]!.lessonId = "L2";
    expect(await code(persistSlidePlanStageResult(fakeDb(d2), CTX, req()))).toBe("SNAPSHOT_CHANGED");
    noWrites(d);
    noWrites(d2);
  });
  it("rejects a stage result whose own version metadata disagrees with the expected snapshot", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const sr = clone(base);
    sr.versions.scriptFingerprint = "b".repeat(64);
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({}, sr)))).toBe("SNAPSHOT_CHANGED");
    const sr2 = clone(base);
    sr2.versions.scriptVersionId = "other";
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({}, sr2)))).toBe("SNAPSHOT_CHANGED");
    noWrites(d);
  });
});

describe("A4-R3-3 persistence: stage result validation", () => {
  it("accepts only a success result with the mandatory human-approval flags", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const bad: [string, (r: Record<string, unknown>) => void][] = [
      ["kind", (r) => (r.kind = "invalid-plan")],
      ["planStatus", (r) => (r.planStatus = "OK")],
      ["approved", (r) => (r.humanDeckApproved = true)],
      ["auto", (r) => (r.autoApproved = true)],
      ["approval not required", (r) => (r.humanDeckApprovalRequired = false)],
      ["FAIL", (r) => (r.validationState = "FAIL")],
      ["INCONCLUSIVE", (r) => (r.validationState = "INCONCLUSIVE")],
      ["rawText in plan", (r) => ((r.plan as Record<string, unknown>).rawText = "x")],
      ["no slides", (r) => ((r.plan as Record<string, unknown>).slides = [])],
    ];
    for (const [name, mutate] of bad) {
      const d = makeData();
      const sr = clone(base) as unknown as Record<string, unknown>;
      mutate(sr);
      expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({}, sr))), name).toBe("INVALID_INPUT");
      noWrites(d);
    }
  });
  it("rejects unknown request fields, such as a caller-supplied approval status or version number", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({ approvalStatus: "APPROVED" })))).toBe("INVALID_INPUT");
    expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({ version: 9 })))).toBe("INVALID_INPUT");
    expect(await code(persistSlidePlanStageResult(fakeDb(d), { ...CTX, lessonId: "L1" } as never, req()))).toBe("INVALID_INPUT");
    noWrites(d);
  });
  it("rejects results that contradict themselves or the server-side validation", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const mutations: [string, (r: ReturnType<typeof clone<typeof base>>) => void][] = [
      ["swapped review id", (r) => { r.openReviewItemIds = r.openReviewItemIds.length ? ["not-an-item", ...r.openReviewItemIds.slice(1)] : ["not-an-item"]; r.reviewItemCount = r.openReviewItemIds.length; r.reviewItemsRequireDecisions = true; r.validationState = "NEEDS_HUMAN_REVIEW"; r.technicalRenderEligibility.eligible = false; }],
      ["state flipped", (r) => { r.validationState = r.validationState === "PASS" ? "NEEDS_HUMAN_REVIEW" : "PASS"; }],
      ["eligibility flipped", (r) => { r.technicalRenderEligibility.eligible = !r.technicalRenderEligibility.eligible; }],
      ["count off", (r) => { r.reviewItemCount += 1; }],
      ["slide no longer valid", (r) => { (r.plan.slides[0] as { mapping: { scriptSectionId: string } }).mapping.scriptSectionId = "no-such-section"; }],
    ];
    for (const [name, mutate] of mutations) {
      const d = makeData();
      const sr = clone(base);
      mutate(sr);
      expect(await code(persistSlidePlanStageResult(fakeDb(d), CTX, req({}, sr))), name).toBe("INCONSISTENT_RESULT");
      noWrites(d);
    }
  });
});

describe("A4-R3-3 persistence: idempotency, conflicts and races", () => {
  it("returns the existing record for a duplicate delivery, creating nothing new and advancing no counter", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    const first = await persistSlidePlanStageResult(db, CTX, req());
    const counter = d.lessons[0]!.lastSlidePlanVersionNumber;
    const second = await persistSlidePlanStageResult(db, CTX, req());
    expect(second).toEqual({ ...first, replayed: true });
    expect(d.plans).toHaveLength(1);
    expect(d.lessons[0]!.lastSlidePlanVersionNumber).toBe(counter);
  });
  it("replays a completed job's record even after the approved script moved on, without touching the script locks", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    await persistSlidePlanStageResult(db, CTX, req());
    d.lessons[0]!.approvedScriptVersionId = "sv-new";
    d.jobs[0] = job("J1", { status: "SUCCEEDED", completedAt: new Date() });
    d.events.length = 0;
    const out = await persistSlidePlanStageResult(db, CTX, req());
    expect(out.replayed).toBe(true);
    expect(d.events).toEqual(["lock.job"]);
  });
  it("fails with CONFLICT for the same job with a different plan, different prompt version, or different snapshot", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    await persistSlidePlanStageResult(db, CTX, req());
    const before = clone(d.plans);
    expect(await code(persistSlidePlanStageResult(db, CTX, req({}, clone(alt))))).toBe("CONFLICT");
    const sr = clone(base);
    sr.versions.promptVersion = "other-prompt-version";
    expect(await code(persistSlidePlanStageResult(db, CTX, req({}, sr)))).toBe("CONFLICT");
    d.plans[0]!.scriptFingerprint = "c".repeat(64); // recorded identity differs from the claimed one
    expect(await code(persistSlidePlanStageResult(db, CTX, req()))).toBe("CONFLICT");
    d.plans[0]!.scriptFingerprint = before[0]!.scriptFingerprint;
    expect(d.plans).toHaveLength(1);
    expect(clone(d.plans)).toEqual(before);
  });
  it("a replay for a job that belongs to another lesson or course is still refused", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    await persistSlidePlanStageResult(db, CTX, req());
    d.jobs[0] = job("J1", { inputSnapshot: { lessonId: "L2" } });
    expect(await code(persistSlidePlanStageResult(db, CTX, req()))).toBe("JOB_MISMATCH");
  });
  it("unique-key race (identical plan): the loser re-resolves in a fresh transaction and returns the winner's record", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const ref = makeData();
    await persistSlidePlanStageResult(fakeDb(ref), CTX, req());
    const d = makeData();
    let raced = false;
    const db = fakeDb(d, {
      beforeCreate: () => {
        if (raced) return;
        raced = true;
        // the other writer commits its identical record between our replay check and our insert
        d.plans.push({ ...ref.plans[0]!, id: "plan-winner", version: 1 });
      },
    });
    const out = await persistSlidePlanStageResult(db, CTX, req());
    expect(out).toMatchObject({ slidePlanVersionId: "plan-winner", replayed: true });
    expect(d.plans).toHaveLength(1);
    expect(d.events.filter((e) => e === "plan.create")).toHaveLength(0);
  });
  it("unique-key race (different plan): the loser fails closed with CONFLICT and writes nothing", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const ref = makeData();
    await persistSlidePlanStageResult(fakeDb(ref), CTX, req({}, clone(alt)));
    const d = makeData();
    let raced = false;
    const db = fakeDb(d, {
      beforeCreate: () => {
        if (raced) return;
        raced = true;
        d.plans.push({ ...ref.plans[0]!, id: "plan-winner", version: 1 });
      },
    });
    expect(await code(persistSlidePlanStageResult(db, CTX, req()))).toBe("CONFLICT");
    expect(d.plans).toHaveLength(1);
    expect(d.plans[0]!.id).toBe("plan-winner");
  });
  it("the In variant, after a failed unique-key insert, issues NO further statement in the aborted transaction", async () => {
    const { persistSlidePlanStageResultIn } = await svcP;
    const d = makeData();
    let raced = false;
    const db = fakeDb(d, {
      beforeCreate: () => {
        if (raced) return;
        raced = true;
        d.plans.push({ id: "w", generationJobId: "J1" });
      },
    });
    let thrown: (Error & { code?: string; uniqueRace?: boolean }) | null = null;
    try {
      await (db as unknown as { $transaction: (f: (tx: never) => Promise<unknown>) => Promise<unknown> }).$transaction(
        (tx) => (registerPublicationCourseLockForTests(tx, CTX.courseId, CTX.workspaceId), persistSlidePlanStageResultIn(tx as never, CTX, req())),
      );
    } catch (e) {
      thrown = e as Error & { code?: string; uniqueRace?: boolean };
    }
    expect(thrown?.code).toBe("CONFLICT");
    expect(thrown?.uniqueRace).toBe(true);
    // the stand-in refuses and counts every statement issued after the failed insert: none may have been attempted
    expect(d.callsAfterAbort).toBe(0);
    expect(d.events[d.events.length - 1]).toBe("lesson.update"); // the last statement before the failed insert
  });
  it("rolls back the version counter when the insert fails", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    const db = fakeDb(d, { beforeCreate: () => { throw new Error("boom"); } });
    expect(await code(persistSlidePlanStageResult(db, CTX, req()))).toBe("PERSISTENCE_FAILED"); // generic, not the raw error
    expect(d.lessons[0]!.lastSlidePlanVersionNumber).toBe(0);
    expect(d.plans).toHaveLength(0);
  });
});

describe("A4-R3-3 persistence: privacy and scope", () => {
  it("error messages are fixed and generic: no lesson text, quotes or ids from the plan", async () => {
    const { persistSlidePlanStageResult } = await svcP;
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = "sv-new";
    try {
      await persistSlidePlanStageResult(fakeDb(d), CTX, req());
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      for (const s of FIX.script.sections) expect(msg).not.toContain(s.content.slice(0, 20));
      expect(msg).not.toContain(SV);
      expect(msg).not.toContain(SENTINEL);
    }
  });
  it("the service source does not log, touch billing, create/update jobs, or import the adapter or any transport", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "../src/modules/lessonPlans/slidePlans.stageResult.service.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/console\.|logger|telemetry/i);
    expect(code).not.toMatch(/credit|ledger|quote|billing/i);
    expect(code).not.toMatch(/generationJob\.(create|update|delete)/);
    expect(code).not.toMatch(/slidePlanStageAdapter|transport|anthropic|fetch\(/i);
    expect(code).not.toMatch(/approvedSlidePlanVersionId|slidePlanVersion\.update|slidePlanReviewDecision|slidePlanRender/);
  });
});
