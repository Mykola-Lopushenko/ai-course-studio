import { describe, expect, it, vi } from "vitest";
import type { Course, GenerationJob, Prisma } from "@prisma/client";

vi.mock("../src/lib/prisma", () => ({ prisma: {} }));

import {
  acceptedSnapshotIsWellFormed,
  assertCompletionConsistency,
  COMPLETION_ERROR_CODES,
  DEPENDENT_COMPLETION_STAGES,
  markStaleOnArrival,
  requiresCourseFirstCompletion,
  runCourseFirstCompletion,
} from "../src/modules/generation/completionConsistency";
import { CodedHttpError } from "../src/middleware/errorHandler";
import { HOLD_REASON_CODES, OperatorHoldRequired } from "../src/modules/generation/operatorHold";
import { handleScriptSuccess } from "../src/modules/scripts/scripts.service";

// UX-3C.5A.4B.5.4. PREPARED, NOT RUN. Unit tests of the dependent-stage completion contract against an in-memory transaction stub (no database, no provider).
// Full worker / real-PostgreSQL coverage is in completion.b54.postgres.integration.test.ts.

type Row = Record<string, unknown> & { id: string };
function world() {
  const w = {
    lessons: [{ id: "L1", courseId: "C1", moduleId: "M1", approvedScriptVersionId: "S1", currentScriptVersionId: "S1", approvedSlideDeckVersionId: "D1", approvedAudioVersionId: "A1", lastScriptVersionNumber: 1 }] as Row[],
    modules: [{ id: "M1", courseId: "C1", outlineVersionId: "O1" }] as Row[],
    scripts: [{ id: "S1", lessonId: "L1", courseId: "C1", outlineVersionId: "O1", status: "APPROVED" }] as Row[],
    decks: [{ id: "D1", lessonId: "L1", courseId: "C1", scriptVersionId: "S1", status: "APPROVED" }] as Row[],
    audios: [{ id: "A1", lessonId: "L1", courseId: "C1", scriptVersionId: "S1", status: "APPROVED" }] as Row[],
    outlines: [{ id: "O1", courseId: "C1", status: "APPROVED", strategyVersionId: null, canonicalBriefVersionId: "CB1" }] as Row[],
    strategies: [{ id: "ST-A", courseId: "C1", approvalStatus: "APPROVED", canonicalBriefVersionId: "CB1" }, { id: "ST-B", courseId: "C1", approvalStatus: "APPROVED", canonicalBriefVersionId: "CB1" }] as Row[],
    canonicals: [{ id: "CB1", courseId: "C1", status: "APPROVED", version: 1 }] as Row[],
    writes: [] as { table: string; op: string; data: Record<string, unknown> }[],
    // Fix2B (D39): consistent ORIGINAL acceptance evidence, mirroring whatever jobOf() last built.
    ledger: [{ id: "E1", workspaceId: "W1", type: "RESERVE", amount: 100, jobId: "J1", quoteId: "Q1" }] as Row[],
  };
  const byId = (rows: Row[]) => ({ findUnique: async (a: { where: { id: string } }) => rows.find((r) => r.id === a.where.id) ?? null });
  const tx = {
    lesson: {
      ...byId(w.lessons),
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        w.writes.push({ table: "lesson", op: "update", data: a.data });
        const row = w.lessons.find((r) => r.id === a.where.id)!;
        if (a.data.lastScriptVersionNumber) row.lastScriptVersionNumber = (row.lastScriptVersionNumber as number) + 1;
        if (a.data.currentScriptVersionId) row.currentScriptVersionId = a.data.currentScriptVersionId;
        return row;
      },
    },
    module: byId(w.modules),
    scriptVersion: {
      ...byId(w.scripts),
      create: async (a: { data: Record<string, unknown> }) => {
        w.writes.push({ table: "scriptVersion", op: "create", data: a.data });
        const row = { id: "S-NEW", ...a.data } as Row;
        w.scripts.push(row);
        return row;
      },
    },
    slideDeckVersion: { ...byId(w.decks), update: async (a: { data: Record<string, unknown> }) => { w.writes.push({ table: "deck", op: "update", data: a.data }); } },
    audioVersion: { ...byId(w.audios), update: async (a: { data: Record<string, unknown> }) => { w.writes.push({ table: "audio", op: "update", data: a.data }); } },
    videoVersion: { update: async (a: { data: Record<string, unknown> }) => { w.writes.push({ table: "video", op: "update", data: a.data }); } },
    outlineVersion: byId(w.outlines),
    strategyVersion: byId(w.strategies),
    generationQuote: { findUnique: async () => ({ id: "Q1", courseId: "C1", workspaceId: "W1", stage: current.stage, estimatedCredits: 100, costDriversJson: current.snapshot, expiresAt: new Date(Date.now() + 3_600_000) }) },
    creditLedgerEntry: { findMany: async () => w.ledger },
    canonicalBriefVersion: { findUnique: async (a: { where: { id: string } }) => w.canonicals.find((c) => c.id === a.where.id) ?? null, findFirst: async () => w.canonicals.filter((c) => c.status === "APPROVED" || c.status === "WAIVED").sort((a, b) => (b.version as number) - (a.version as number))[0] ?? null },
  } as unknown as Prisma.TransactionClient;
  return { w, tx };
}

const current: { stage: string; snapshot: Prisma.JsonValue | null } = { stage: "", snapshot: null };
const course = (over: Record<string, unknown> = {}) => ({ id: "C1", workspaceId: "W1", approvedOutlineVersionId: "O1", approvedStrategyVersionId: null as string | null, archivedAt: null, status: "IN_PROGRESS", ...over }) as unknown as Course;
const jobOf = (stage: string, stageInput: Record<string, unknown>) => {
  const inputSnapshot = { stageInput };
  current.stage = stage;
  current.snapshot = inputSnapshot as unknown as Prisma.JsonValue;
  return { id: "J1", courseId: "C1", stage, quoteId: "Q1", createdAt: new Date(), inputSnapshot } as unknown as GenerationJob;
};
const SNAP = {
  script: { lessonId: "L1", moduleId: "M1", outlineVersionId: "O1", canonicalBriefVersionId: "CB1", strategyVersionId: null },
  slides: { lessonId: "L1", scriptVersionId: "S1", strategyVersionId: null },
  voice: { lessonId: "L1", scriptVersionId: "S1" },
  video: { lessonId: "L1", deckVersionId: "D1", audioVersionId: "A1" },
} as const;
const STAGES = ["script", "slides", "voice", "video"] as const;

describe("B5.4 which stages complete Course-first", () => {
  it("the four dependent paid stages are Course-first; script_edit, brief_analysis and slide_plan are not", () => {
    for (const s of STAGES) expect(requiresCourseFirstCompletion(s)).toBe(true);
    expect([...DEPENDENT_COMPLETION_STAGES].sort()).toEqual([...STAGES].sort());
    for (const s of ["script_edit", "brief_analysis", "slide_plan"]) expect(requiresCourseFirstCompletion(s)).toBe(false);
  });
});

describe("B5.4 accepted-snapshot well-formedness (corrupt evidence is never 'superseded')", () => {
  it("accepts the real snapshot shapes, including an explicitly frozen null strategy", () => {
    for (const s of STAGES) expect(acceptedSnapshotIsWellFormed(s, { ...SNAP[s] })).toBe(true);
    expect(acceptedSnapshotIsWellFormed("slides", { ...SNAP.slides, strategyVersionId: "ST-A" })).toBe(true);
  });
  it("rejects a missing, empty or mistyped identity for every stage, and a missing or malformed strategy key for script and slides", () => {
    for (const s of STAGES) {
      for (const key of Object.keys(SNAP[s]).filter((k) => k !== "strategyVersionId")) {
        for (const bad of [undefined, "", 7, null]) expect(acceptedSnapshotIsWellFormed(s, { ...SNAP[s], [key]: bad }), `${s}.${key}=${String(bad)}`).toBe(false);
      }
    }
    for (const s of ["script", "slides"] as const) {
      const { strategyVersionId: _omit, ...without } = SNAP[s] as Record<string, unknown>;
      expect(acceptedSnapshotIsWellFormed(s, without)).toBe(false);
      for (const bad of [undefined, "", 3, {}]) expect(acceptedSnapshotIsWellFormed(s, { ...SNAP[s], strategyVersionId: bad })).toBe(false);
    }
    expect(acceptedSnapshotIsWellFormed("outline", {})).toBe(false);
  });
});

describe("B5.4 assertCompletionConsistency for the dependent stages", () => {
  it("current basis: every stage completes normally (not stale)", async () => {
    for (const s of STAGES) {
      const { tx } = world();
      expect(await assertCompletionConsistency(tx, jobOf(s, { ...SNAP[s] }), course()), s).toEqual({ staleOnArrival: false });
    }
  });
  it("Fix2B: a corrupt snapshot is NOT published stale and NOT failed: it requests the PROTECTIVE HOLD (OperatorHoldRequired, COMPLETION_SNAPSHOT_INVALID) for every stage", async () => {
    for (const s of STAGES) {
      const { tx } = world();
      const e = await assertCompletionConsistency(tx, jobOf(s, {}), course()).then(() => null, (x: unknown) => x);
      expect(e, s).toBeInstanceOf(OperatorHoldRequired);
      expect((e as OperatorHoldRequired).holdCode).toBe(HOLD_REASON_CODES.EVIDENCE_CORRUPT);
    }
  });
  it("Fix2B: unconfirmed acceptance evidence (reservation does not match the quote) requests the hold with its own reason code", async () => {
    for (const s of STAGES) {
      const { w, tx } = world();
      w.ledger[0]!.amount = 7;
      const e = await assertCompletionConsistency(tx, jobOf(s, { ...SNAP[s] }), course()).then(() => null, (x: unknown) => x);
      expect(e, s).toBeInstanceOf(OperatorHoldRequired);
      expect((e as OperatorHoldRequired).holdCode).toBe(HOLD_REASON_CODES.EVIDENCE_UNCONFIRMED);
    }
  });
  it("Fix2B: a confirmed-valid job whose required dependency is gone is refused FAILED_VALIDATION (ordinary release), never held", async () => {
    const { w, tx } = world();
    w.scripts.length = 0;
    const e = await assertCompletionConsistency(tx, jobOf("slides", { ...SNAP.slides }), course()).then(() => null, (x: unknown) => x as { code?: string; terminalStatus?: string });
    expect([e?.terminalStatus, e?.code]).toEqual(["FAILED_VALIDATION", COMPLETION_ERROR_CODES.BASIS_UNVERIFIABLE]);
  });
  it("script-parent supersession (a different script approved): slides and voice complete born-stale", async () => {
    for (const s of ["slides", "voice"] as const) {
      const { w, tx } = world();
      w.lessons[0]!.approvedScriptVersionId = "S2";
      expect((await assertCompletionConsistency(tx, jobOf(s, { ...SNAP[s] }), course())).staleOnArrival, s).toBe(true);
    }
  });
  it("deck / audio supersession: video completes born-stale", async () => {
    for (const mutate of [(w: ReturnType<typeof world>["w"]) => { w.lessons[0]!.approvedSlideDeckVersionId = "D2"; }, (w: ReturnType<typeof world>["w"]) => { w.audios[0]!.status = "STALE"; }]) {
      const { w, tx } = world();
      mutate(w);
      expect((await assertCompletionConsistency(tx, jobOf("video", { ...SNAP.video }), course())).staleOnArrival).toBe(true);
    }
  });
  it("canonical and outline supersession: script completes born-stale", async () => {
    const a = world();
    a.w.canonicals.push({ id: "CB2", courseId: "C1", status: "APPROVED", version: 2 });
    expect((await assertCompletionConsistency(a.tx, jobOf("script", { ...SNAP.script }), course())).staleOnArrival).toBe(true);
    const b = world();
    expect((await assertCompletionConsistency(b.tx, jobOf("script", { ...SNAP.script }), course({ approvedOutlineVersionId: "O2" }))).staleOnArrival).toBe(true);
  });
  it("strategy replacement (authoritative PERSISTED outline strategy): every stage with a non-null outline strategy completes born-stale; a frozen value alone never supersedes", async () => {
    for (const s of STAGES) {
      const { w, tx } = world();
      w.outlines[0]!.strategyVersionId = "ST-A";
      const input = s === "slides" || s === "script" ? { ...SNAP[s], strategyVersionId: "ST-A" } : { ...SNAP[s] };
      expect((await assertCompletionConsistency(tx, jobOf(s, input), course({ approvedStrategyVersionId: "ST-B" }))).staleOnArrival, s).toBe(true);
      expect((await assertCompletionConsistency(tx, jobOf(s, input), course({ approvedStrategyVersionId: "ST-A" }))).staleOnArrival, `${s} unchanged`).toBe(false);
    }
    // explicit-null outline: a frozen non-null strategy cannot supersede it (symmetry with the replacement cascade, which follows the persisted outline relation).
    for (const s of ["script", "slides"] as const) {
      const { tx } = world();
      expect((await assertCompletionConsistency(tx, jobOf(s, { ...SNAP[s], strategyVersionId: "ST-A" }), course({ approvedStrategyVersionId: "ST-B" }))).staleOnArrival, s).toBe(false);
    }
  });
  it("null-strategy cases stay current, including a later null -> non-null approval", async () => {
    for (const s of STAGES) {
      const { tx } = world();
      expect((await assertCompletionConsistency(tx, jobOf(s, { ...SNAP[s] }), course({ approvedStrategyVersionId: "ST-B" }))).staleOnArrival, s).toBe(false);
    }
  });
  it("an accepted job completes after the course was ARCHIVED: archive is a creation-only rule", async () => {
    for (const s of STAGES) {
      const { tx } = world();
      expect((await assertCompletionConsistency(tx, jobOf(s, { ...SNAP[s] }), course({ archivedAt: new Date(), status: "ARCHIVED" }))).staleOnArrival, s).toBe(false);
    }
  });
  it("a transient database error is NEVER classified as supersession: it is rethrown unchanged", async () => {
    const { tx } = world();
    const boom = new Error("connection terminated");
    (tx as unknown as { lesson: { findUnique: () => Promise<never> } }).lesson.findUnique = async () => { throw boom; };
    for (const s of STAGES) {
      const e = await assertCompletionConsistency(tx, jobOf(s, { ...SNAP[s] }), course()).then(() => null, (x: unknown) => x);
      expect(e, s).toBe(boom);
    }
  });
  it("a non-supersession coded error (e.g. INTAKE_BUSY) is rethrown, not stale", async () => {
    const { tx } = world();
    const busy = new CodedHttpError(503, "INTAKE_BUSY", "busy");
    (tx as unknown as { scriptVersion: { findUnique: () => Promise<never> } }).scriptVersion.findUnique = async () => { throw busy; };
    expect(await assertCompletionConsistency(tx, jobOf("voice", { ...SNAP.voice }), course()).then(() => null, (x: unknown) => x)).toBe(busy);
  });
});

describe("B5.4 born-STALE publication", () => {
  it("markStaleOnArrival stales the slides / voice / video version it is given and nothing else", async () => {
    for (const [stage, table] of [["slides", "deck"], ["voice", "audio"], ["video", "video"]] as const) {
      const { w, tx } = world();
      await markStaleOnArrival(tx, stage, "NEW-1");
      expect(w.writes).toEqual([{ table, op: "update", data: { status: "STALE" } }]);
    }
    const { w, tx } = world();
    await markStaleOnArrival(tx, "script", "S-NEW"); // handled by the handler itself
    expect(w.writes).toEqual([]);
  });

  const output = { lessonTitle: "T", objectives: ["o"], sections: [{ heading: "H", content: "Body text here." }] };
  const scriptJob = () => ({ ...jobOf("script", { ...SNAP.script }), courseId: "C1" }) as GenerationJob;

  it("a CURRENT script moves currentScriptVersionId and is IN_REVIEW", async () => {
    const { w, tx } = world();
    const r = await handleScriptSuccess(tx, scriptJob(), { output } as never, { staleOnArrival: false });
    expect(r.targetId).toBe("S-NEW");
    expect(w.scripts.find((s) => s.id === "S-NEW")!.status).toBe("IN_REVIEW");
    expect(w.lessons[0]!.currentScriptVersionId).toBe("S-NEW");
  });
  it("a BORN-STALE script is created STALE, consumes the next version number, and never moves currentScriptVersionId (a newer current script is preserved)", async () => {
    const { w, tx } = world();
    w.lessons[0]!.currentScriptVersionId = "S-NEWER";
    const r = await handleScriptSuccess(tx, scriptJob(), { output } as never, { staleOnArrival: true });
    const created = w.scripts.find((s) => s.id === r.targetId)!;
    expect(created.status).toBe("STALE");
    expect(created.version).toBe(2); // lastScriptVersionNumber 1 -> 2: numbering stays consistent
    expect(created.outlineVersionId).toBe("O1"); // original frozen reference kept
    expect(w.lessons[0]!.lastScriptVersionNumber).toBe(2);
    expect(w.lessons[0]!.currentScriptVersionId).toBe("S-NEWER");
    expect(w.lessons[0]!.approvedScriptVersionId).toBe("S1"); // approved pointer untouched
  });
  it("without a context the handler behaves exactly as before B5.4", async () => {
    const { w, tx } = world();
    await handleScriptSuccess(tx, scriptJob(), { output } as never);
    expect(w.lessons[0]!.currentScriptVersionId).toBe("S-NEW");
  });
});

describe("B5.4 completion-only retry (provider result reused, never repeated)", () => {
  const busy = () => new CodedHttpError(503, "INTAKE_BUSY", "busy");
  it("retries ONLY confirmed pre-body Course-lock contention, reuses the in-memory result, and calls the 'provider' once", async () => {
    let providerCalls = 0;
    const providerResult = (() => { providerCalls += 1; return { output: "result" }; })(); // the provider ran ONCE, before any transaction
    let attempts = 0;
    const sleeps: number[] = [];
    const out = await runCourseFirstCompletion(
      "W1", "C1",
      async () => providerResult.output,
      {
        sleep: async (ms) => { sleeps.push(ms); },
        random: () => 0.5,
        lockedTransaction: (async (_db: unknown, _w: string, _c: string, fn: (tx: unknown, c: unknown) => Promise<unknown>) => {
          attempts += 1;
          if (attempts <= 2) throw busy(); // body never entered
          return fn({}, {});
        }) as never,
      },
    );
    expect(out).toBe("result");
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(providerCalls).toBe(1);
  });
  it("exhaustion after five retries rethrows INTAKE_BUSY (the ordinary failure path then releases the reservation)", async () => {
    let attempts = 0;
    const e = await runCourseFirstCompletion("W1", "C1", async () => "x", {
      sleep: async () => undefined,
      random: () => 0.5,
      lockedTransaction: (async () => { attempts += 1; throw busy(); }) as never,
    }).then(() => null, (x: unknown) => x as { errorCode?: string });
    expect(attempts).toBe(6);
    expect(e?.errorCode).toBe("INTAKE_BUSY");
  });
  it("an error once the body has started (possible ambiguous commit) is NEVER retried", async () => {
    let attempts = 0;
    const lost = new Error("commit acknowledgement lost");
    const e = await runCourseFirstCompletion("W1", "C1", async () => "x", {
      sleep: async () => undefined,
      lockedTransaction: (async (_d: unknown, _w: string, _c: string, fn: (tx: unknown, c: unknown) => Promise<unknown>) => { attempts += 1; await fn({}, {}); throw lost; }) as never,
    }).then(() => null, (x: unknown) => x);
    expect(e).toBe(lost);
    expect(attempts).toBe(1);
  });
});
