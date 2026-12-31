import { describe, expect, it } from "vitest";
import type { Course, GenerationJob, Prisma } from "@prisma/client";
import { preflightDependentBasis } from "../src/modules/generation/preflightBasis";

/**
 * UX-3C.5A.4B.5.6-Fix1 (H13 / H14, F47). REAL classification (classifyDependentBasis + verifyOriginalAcceptanceEvidence, never a stubbed verdict) through preflightDependentBasis, for script,
 * slides, voice and video, against the same in-memory transaction world the completion suite uses (no database, no provider). Nonzero reservation (100) throughout.
 * The Course lock is replaced by a runner that executes the body directly; the hold writer is a recorder so "no release / no hold unless required" is asserted exactly.
 */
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

const OWNED = { id: "J1", status: "RUNNING" } as never;
function harness(over: { owned?: boolean } = {}) {
  const base = world();
  const calls = { locks: 0, holds: [] as { code: string }[], ownershipReads: 0 };
  const tx = { ...(base.tx as object), generationJob: { count: async () => { calls.ownershipReads += 1; return over.owned === false ? 0 : 1; }, updateMany: async (a: { data: { errorCode?: string; status?: string } }) => { expect(a.data.status).toBe("OPERATOR_HOLD"); calls.holds.push({ code: a.data.errorCode as string }); return { count: 1 }; } } } as unknown as Prisma.TransactionClient;
  const lockedTransaction = (async (_db: unknown, _w: string, _c: string, fn: (t: unknown, c: unknown) => Promise<unknown>) => {
    calls.locks += 1;
    return fn(tx, courseRef.value);
  }) as never;
  const persistHold = (async (_d: unknown, _id: string, _where: unknown, hold: { code: string }) => { calls.holds.push(hold); return "HELD"; }) as never;
  return { ...base, calls, deps: { lockedTransaction, persistHold } };
}
const courseRef: { value: unknown } = { value: course() };
const run = (h: ReturnType<typeof harness>, job: GenerationJob) => preflightDependentBasis({} as never, job, "W1", OWNED, h.deps);
const ledgerUntouched = (h: ReturnType<typeof harness>) => {
  expect(h.w.ledger).toHaveLength(1);
  expect((h.w.ledger[0] as unknown as { amount: number }).amount).toBe(100);
  expect(h.w.writes).toHaveLength(0); // the preflight is read-only: no domain write of any kind
};

describe("F47 preflight with the real classifier", () => {
  it("CURRENT basis proceeds for every dependent stage, with one lock, one ownership read and no write", async () => {
    for (const s of STAGES) {
      courseRef.value = course();
      const h = harness();
      expect((await run(h, jobOf(s, { ...SNAP[s] }))).kind, s).toBe("PROCEED");
      expect(h.calls.locks).toBe(1);
      expect(h.calls.ownershipReads).toBe(1);
      expect(h.calls.holds).toHaveLength(0);
      ledgerUntouched(h);
    }
  });

  it("SUPERSEDED basis refuses (PREFLIGHT_BASIS_SUPERSEDED) for every stage; the preflight itself neither writes nor holds - the ordinary fenced failure path releases", async () => {
    const cases: Record<string, (h: ReturnType<typeof harness>) => void> = {
      script: () => { courseRef.value = course({ approvedOutlineVersionId: "O2" }); },
      slides: (h) => { h.w.lessons[0]!.approvedScriptVersionId = "S2"; },
      voice: (h) => { h.w.lessons[0]!.approvedScriptVersionId = "S2"; },
      video: (h) => { h.w.lessons[0]!.approvedSlideDeckVersionId = "D2"; },
    };
    for (const s of STAGES) {
      courseRef.value = course();
      const h = harness();
      cases[s]!(h);
      const out = await run(h, jobOf(s, { ...SNAP[s] }));
      expect(out.kind, s).toBe("REFUSE");
      expect((out as { code: string }).code, s).toBe("PREFLIGHT_BASIS_SUPERSEDED");
      expect(h.calls.holds, s).toHaveLength(0);
      ledgerUntouched(h);
    }
  });

  it("a confirmed-valid job whose required dependency row is gone is UNVERIFIABLE: refused (release path), never held", async () => {
    courseRef.value = course();
    const h = harness();
    h.w.scripts.length = 0;
    const out = await run(h, jobOf("slides", { ...SNAP.slides }));
    expect(out.kind).toBe("REFUSE");
    expect((out as { code: string }).code).toBe("PREFLIGHT_BASIS_UNVERIFIABLE");
    expect(h.calls.holds).toHaveLength(0);
  });

  it("CORRUPT snapshot is HELD with COMPLETION_SNAPSHOT_INVALID for every stage - never refused, so the reservation is never released by the preflight", async () => {
    for (const s of STAGES) {
      courseRef.value = course();
      const h = harness();
      const out = await run(h, jobOf(s, {}));
      expect(out.kind, s).toBe("HELD");
      expect(h.calls.holds.map((x) => x.code), s).toEqual(["COMPLETION_SNAPSHOT_INVALID"]);
      ledgerUntouched(h);
    }
  });

  it("UNCONFIRMED evidence (reservation amount disagrees with the quote) is HELD with COMPLETION_EVIDENCE_UNCONFIRMED for every stage; it is never released because a validator refused", async () => {
    for (const s of STAGES) {
      courseRef.value = course();
      const h = harness();
      h.w.ledger[0]!.amount = 7;
      const out = await run(h, jobOf(s, { ...SNAP[s] }));
      expect(out.kind, s).toBe("HELD");
      expect(h.calls.holds.map((x) => x.code), s).toEqual(["COMPLETION_EVIDENCE_UNCONFIRMED"]);
      expect(h.w.writes).toHaveLength(0);
    }
  });

  it("missing reservation ledger entry is UNCONFIRMED, even when the live basis is ALSO superseded (evidence is verified FIRST)", async () => {
    courseRef.value = course();
    const h = harness();
    h.w.ledger.length = 0;
    h.w.lessons[0]!.approvedScriptVersionId = "S2";
    const out = await run(h, jobOf("voice", { ...SNAP.voice }));
    expect(out.kind).toBe("HELD");
    expect(h.calls.holds.map((x) => x.code)).toEqual(["COMPLETION_EVIDENCE_UNCONFIRMED"]);
  });

  it("a job that is no longer owned never classifies, holds or releases (OWNERSHIP_LOST)", async () => {
    courseRef.value = course();
    const h = harness({ owned: false });
    h.w.lessons[0]!.approvedScriptVersionId = "S2";
    const out = await run(h, jobOf("voice", { ...SNAP.voice }));
    expect(out.kind).toBe("OWNERSHIP_LOST");
    expect(h.calls.holds).toHaveLength(0);
    ledgerUntouched(h);
  });

  it("a transient database failure inside the classification is DEFERRED: the error is not mistaken for any basis outcome, nothing is held or released", async () => {
    courseRef.value = course();
    const h = harness();
    (h.tx as unknown as { creditLedgerEntry: { findMany: () => Promise<never> } }).creditLedgerEntry.findMany = async () => {
      throw Object.assign(new Error("terminating connection"), { code: "P1017" });
    };
    const out = await run(h, jobOf("voice", { ...SNAP.voice }));
    expect(out.kind).toBe("DEFERRED");
    expect(h.calls.holds).toHaveLength(0);
    ledgerUntouched(h);
  });
});
