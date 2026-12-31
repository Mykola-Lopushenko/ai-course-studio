import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Course, Prisma } from "@prisma/client";

vi.mock("../src/lib/prisma", () => ({ prisma: {} }));

import { classifyDependentBasis, SUPERSESSION_REASONS } from "../src/modules/lifecycle/completionClassification";
import { staleDependentsForReplacedStrategy } from "../src/modules/lifecycle/downstreamStaleness";

// UX-3C.5A.4B.5.4-Fix1. PREPARED, NOT RUN. D29 classification (CURRENT / SUPERSEDED / UNVERIFIABLE / CORRUPT) and the D31 strategy-replacement cascade against in-memory transaction stubs.

type Row = Record<string, unknown> & { id: string };
function world() {
  const w = {
    lessons: [{ id: "L1", courseId: "C1", moduleId: "M1", approvedScriptVersionId: "S1", currentScriptVersionId: "S1", approvedSlideDeckVersionId: "D1", approvedAudioVersionId: "A1" }] as Row[],
    modules: [{ id: "M1", courseId: "C1", outlineVersionId: "O1" }] as Row[],
    scripts: [{ id: "S1", lessonId: "L1", courseId: "C1", outlineVersionId: "O1", status: "APPROVED" }] as Row[],
    decks: [{ id: "D1", lessonId: "L1", courseId: "C1", scriptVersionId: "S1", status: "APPROVED" }] as Row[],
    audios: [{ id: "A1", lessonId: "L1", courseId: "C1", scriptVersionId: "S1", status: "APPROVED" }] as Row[],
    videos: [] as Row[],
    outlines: [{ id: "O1", courseId: "C1", status: "APPROVED", strategyVersionId: null, canonicalBriefVersionId: "CB1" }] as Row[],
    strategies: [{ id: "ST-A", courseId: "C1", approvalStatus: "APPROVED", canonicalBriefVersionId: "CB1" }, { id: "ST-B", courseId: "C1", approvalStatus: "APPROVED", canonicalBriefVersionId: "CB1" }] as Row[],
    canonicals: [{ id: "CB1", courseId: "C1", status: "APPROVED", version: 1 }] as Row[],
    // Fix2B (D39): the ORIGINAL acceptance evidence. The quote mirrors whatever job() was last asked to classify, so a well-formed job is internally consistent by default.
    ledger: [{ id: "E1", workspaceId: "W1", type: "RESERVE", amount: 100, jobId: "J1", quoteId: "Q1" }] as Row[],
    quoteOver: {} as Record<string, unknown>,
  };
  const byId = (rows: Row[]) => ({ findUnique: async (a: { where: { id: string } }) => rows.find((r) => r.id === a.where.id) ?? null });
  const matches = (r: Row, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === "object" && "in" in (v as object)) return ((v as { in: unknown[] }).in).includes(r[k]);
      return r[k] === v;
    });
  const table = (rows: Row[]) => ({
    ...byId(rows),
    findMany: async (a: { where: Record<string, unknown> }) => rows.filter((r) => matches(r, a.where)),
    updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows.filter((r) => matches(r, a.where));
      hit.forEach((r) => Object.assign(r, a.data));
      return { count: hit.length };
    },
  });
  const tx = {
    lesson: byId(w.lessons),
    module: byId(w.modules),
    scriptVersion: table(w.scripts),
    slideDeckVersion: table(w.decks),
    audioVersion: table(w.audios),
    videoVersion: table(w.videos),
    outlineVersion: table(w.outlines),
    strategyVersion: byId(w.strategies),
    generationQuote: { findUnique: async () => ({ id: "Q1", courseId: "C1", workspaceId: "W1", stage: current.stage, estimatedCredits: 100, costDriversJson: current.snapshot, expiresAt: new Date(Date.now() + 3_600_000), ...w.quoteOver }) },
    creditLedgerEntry: { findMany: async () => w.ledger },
    canonicalBriefVersion: { findUnique: async (a: { where: { id: string } }) => w.canonicals.find((c) => c.id === a.where.id) ?? null, findFirst: async () => w.canonicals.filter((c) => c.status === "APPROVED" || c.status === "WAIVED").sort((a, b) => (b.version as number) - (a.version as number))[0] ?? null },
  } as unknown as Prisma.TransactionClient;
  return { w, tx };
}
const current: { stage: string; snapshot: Prisma.JsonValue | null } = { stage: "", snapshot: null };
const course = (over: Record<string, unknown> = {}) => ({ id: "C1", workspaceId: "W1", approvedOutlineVersionId: "O1", approvedStrategyVersionId: null as string | null, ...over }) as unknown as Course;
const job = (stage: string, stageInput: Record<string, unknown> | null) => {
  const inputSnapshot = (stageInput ? { stageInput } : null) as Prisma.JsonValue | null;
  current.stage = stage;
  current.snapshot = inputSnapshot;
  return { id: "J1", courseId: "C1", stage, quoteId: "Q1", createdAt: new Date(), inputSnapshot };
};
const SNAP = {
  script: { lessonId: "L1", moduleId: "M1", outlineVersionId: "O1", canonicalBriefVersionId: "CB1", strategyVersionId: null },
  slides: { lessonId: "L1", scriptVersionId: "S1", strategyVersionId: null },
  voice: { lessonId: "L1", scriptVersionId: "S1" },
  video: { lessonId: "L1", deckVersionId: "D1", audioVersionId: "A1" },
} as const;
const STAGES = ["script", "slides", "voice", "video"] as const;
const kindOf = async (tx: Prisma.TransactionClient, stage: string, input: Record<string, unknown> | null, c = course()) => classifyDependentBasis(tx, job(stage, input), c);

describe("D29 CURRENT", () => {
  it("a confirmed-current basis is CURRENT for every stage", async () => {
    for (const s of STAGES) {
      const { tx } = world();
      expect(await kindOf(tx, s, { ...SNAP[s] }), s).toEqual({ kind: "CURRENT", reason: null, persistable: true });
    }
  });
});

describe("D29 SUPERSEDED (confirmed by persisted live evidence, fixed reasons only)", () => {
  it("each confirmed supersession is SUPERSEDED with its reason", async () => {
    const a = world(); a.w.lessons[0]!.approvedScriptVersionId = "S2";
    expect(await kindOf(a.tx, "slides", { ...SNAP.slides })).toMatchObject({ kind: "SUPERSEDED", reason: "SCRIPT_NOT_APPROVED_POINTER" });
    expect(await kindOf(a.tx, "voice", { ...SNAP.voice })).toMatchObject({ kind: "SUPERSEDED" });
    const b = world(); b.w.lessons[0]!.approvedSlideDeckVersionId = "D2";
    expect(await kindOf(b.tx, "video", { ...SNAP.video })).toMatchObject({ kind: "SUPERSEDED", reason: "DECK_NOT_APPROVED_POINTER" });
    const c = world(); c.w.audios[0]!.status = "STALE";
    expect(await kindOf(c.tx, "video", { ...SNAP.video })).toMatchObject({ kind: "SUPERSEDED", reason: "AUDIO_NOT_ELIGIBLE" });
    const d = world();
    expect(await kindOf(d.tx, "script", { ...SNAP.script }, course({ approvedOutlineVersionId: "O2" }))).toMatchObject({ kind: "SUPERSEDED", reason: "OUTLINE_REPLACED" });
    d.w.canonicals.push({ id: "CB2", courseId: "C1", status: "APPROVED", version: 2 });
    expect(await kindOf(d.tx, "script", { ...SNAP.script })).toMatchObject({ kind: "SUPERSEDED", reason: "CANONICAL_REPLACED" });
  });
  it("strategy replacement is SUPERSEDED for every stage through the PERSISTED outline strategy; replaced, STALE and non-current-canonical strategies all count", async () => {
    for (const s of STAGES) {
      const { w, tx } = world();
      w.outlines[0]!.strategyVersionId = "ST-A";
      expect(await kindOf(tx, s, { ...SNAP[s] }, course({ approvedStrategyVersionId: "ST-A" })), `${s} unchanged`).toMatchObject({ kind: "CURRENT" });
      expect(await kindOf(tx, s, { ...SNAP[s] }, course({ approvedStrategyVersionId: "ST-B" })), s).toMatchObject({ kind: "SUPERSEDED", reason: "STRATEGY_BASIS_SUPERSEDED" });
    }
  });
  it("explicit null strategy stays exempt, also across a later null -> non-null approval", async () => {
    for (const s of STAGES) {
      const { tx } = world();
      for (const approved of [null, "ST-B"]) expect(await kindOf(tx, s, { ...SNAP[s] }, course({ approvedStrategyVersionId: approved })), `${s}/${approved}`).toMatchObject({ kind: "CURRENT" });
    }
  });
  it("only the fixed supersession reasons confirm supersession", () => {
    expect([...SUPERSESSION_REASONS].sort()).toEqual(
      ["AUDIO_NOT_APPROVED_POINTER", "AUDIO_NOT_ELIGIBLE", "DECK_NOT_APPROVED_POINTER", "DECK_NOT_ELIGIBLE", "OUTLINE_NOT_ELIGIBLE", "SCRIPT_NOT_APPROVED_POINTER", "SCRIPT_NOT_ELIGIBLE", "STRATEGY_BASIS_SUPERSEDED"].sort(),
    );
  });
});

describe("D29 UNVERIFIABLE (valid original basis, live evidence cannot be established)", () => {
  it("a missing LIVE row is UNVERIFIABLE, never SUPERSEDED and never CORRUPT; persistable only when no foreign key of the new version is lost", async () => {
    const a = world(); a.w.modules.length = 0;
    expect(await kindOf(a.tx, "script", { ...SNAP.script })).toEqual({ kind: "UNVERIFIABLE", reason: "MODULE_MISSING", persistable: true });
    const b = world(); b.w.canonicals.length = 0;
    expect(await kindOf(b.tx, "script", { ...SNAP.script })).toEqual({ kind: "UNVERIFIABLE", reason: "CANONICAL_UNREADABLE", persistable: true });
    const c = world(); c.w.lessons.length = 0;
    expect(await kindOf(c.tx, "voice", { ...SNAP.voice })).toEqual({ kind: "UNVERIFIABLE", reason: "LESSON_MISSING", persistable: false });
    const d = world(); d.w.scripts.length = 0;
    expect(await kindOf(d.tx, "slides", { ...SNAP.slides })).toEqual({ kind: "UNVERIFIABLE", reason: "SCRIPT_MISSING", persistable: false });
    const e = world(); e.w.decks.length = 0;
    expect(await kindOf(e.tx, "video", { ...SNAP.video })).toEqual({ kind: "UNVERIFIABLE", reason: "DECK_MISSING", persistable: false });
    const f = world(); f.w.outlines.length = 0;
    expect(await kindOf(f.tx, "script", { ...SNAP.script })).toEqual({ kind: "UNVERIFIABLE", reason: "OUTLINE_MISSING", persistable: false });
  });
  it("confirmed supersession wins over a merely missing detail (the module read is evidence only)", async () => {
    const { w, tx } = world(); w.modules.length = 0;
    expect(await kindOf(tx, "script", { ...SNAP.script }, course({ approvedOutlineVersionId: "O2" }))).toMatchObject({ kind: "SUPERSEDED" });
  });
});

describe("D29 CORRUPT (malformed, contradictory or invalid ORIGINAL evidence; shape alone is not integrity)", () => {
  it("a missing or malformed snapshot is CORRUPT for every stage", async () => {
    for (const s of STAGES) {
      const { tx } = world();
      expect((await kindOf(tx, s, null)).kind).toBe("CORRUPT");
      expect((await kindOf(tx, s, {})).kind).toBe("CORRUPT");
    }
  });
  it("a WELL-SHAPED snapshot that contradicts persisted immutable relations is CORRUPT", async () => {
    const cases: [string, (w: ReturnType<typeof world>["w"]) => void, string][] = [
      ["voice", (w) => { w.lessons[0]!.courseId = "C9"; }, "LESSON_FOREIGN_COURSE"],
      ["slides", (w) => { w.scripts[0]!.lessonId = "L-other"; }, "SCRIPT_CONTRADICTS_SNAPSHOT"],
      ["slides", (w) => { w.scripts[0]!.courseId = "C9"; }, "SCRIPT_CONTRADICTS_SNAPSHOT"],
      ["video", (w) => { w.decks[0]!.lessonId = "L-other"; }, "PARENT_CONTRADICTS_SNAPSHOT"],
      ["video", (w) => { w.audios[0]!.scriptVersionId = "S2"; }, "DECK_AUDIO_SCRIPT_MISMATCH"],
      ["script", (w) => { w.modules[0]!.outlineVersionId = "O-other"; }, "MODULE_CONTRADICTS_SNAPSHOT"],
      ["script", (w) => { w.lessons[0]!.moduleId = "M-other"; }, "LESSON_NOT_IN_MODULE"],
      ["script", (w) => { w.outlines[0]!.courseId = "C9"; }, "OUTLINE_FOREIGN_COURSE"],
    ];
    for (const [stage, mutate, reason] of cases) {
      const { w, tx } = world();
      mutate(w);
      expect(await kindOf(tx, stage, { ...SNAP[stage as (typeof STAGES)[number]] }), reason).toMatchObject({ kind: "CORRUPT", reason, persistable: false });
    }
  });
  it("a frozen non-null strategy that contradicts the persisted outline strategy is CORRUPT (never silently superseded)", async () => {
    for (const s of ["script", "slides"] as const) {
      const { w, tx } = world();
      w.outlines[0]!.strategyVersionId = "ST-A";
      expect(await kindOf(tx, s, { ...SNAP[s], strategyVersionId: "ST-B" }, course({ approvedStrategyVersionId: "ST-A" })), s).toMatchObject({ kind: "CORRUPT", reason: "FROZEN_STRATEGY_CONTRADICTS_OUTLINE" });
    }
  });
  it("a frozen non-null strategy on an explicit-null outline is exempt (the persisted outline relation is authoritative)", async () => {
    for (const s of ["script", "slides"] as const) {
      const { tx } = world();
      expect(await kindOf(tx, s, { ...SNAP[s], strategyVersionId: "ST-A" }, course({ approvedStrategyVersionId: "ST-B" })), s).toMatchObject({ kind: "CURRENT" });
    }
  });
});

describe("D39 original acceptance evidence (Fix2B): integrity not established -> UNCONFIRMED (protective hold), checked BEFORE any live state", () => {
  const mutations: [string, (w: ReturnType<typeof world>["w"]) => void, string][] = [
    ["quote for another course", (w) => { w.quoteOver.courseId = "C9"; }, "EVIDENCE_QUOTE_COURSE_MISMATCH"],
    ["quote for another stage", (w) => { w.quoteOver.stage = "other"; }, "EVIDENCE_QUOTE_STAGE_MISMATCH"],
    ["quote in another workspace", (w) => { w.quoteOver.workspaceId = "W9"; }, "EVIDENCE_QUOTE_WORKSPACE_MISMATCH"],
    ["job snapshot differs from the quote snapshot", (w) => { w.quoteOver.costDriversJson = { stageInput: { lessonId: "L-x" } }; }, "EVIDENCE_SNAPSHOT_QUOTE_MISMATCH"],
    ["job accepted after the quote expired", (w) => { w.quoteOver.expiresAt = new Date(Date.now() - 60_000); }, "EVIDENCE_ACCEPTED_AFTER_EXPIRY"],
    ["no reservation ledger entry", (w) => { w.ledger.length = 0; }, "EVIDENCE_LEDGER_RESERVE_MISSING"],
    ["a prior settlement exists", (w) => { w.ledger.push({ id: "E2", workspaceId: "W1", type: "RELEASE", amount: 100, jobId: "J1", quoteId: "Q1" }); }, "EVIDENCE_LEDGER_NOT_EXACT"],
    ["a duplicate reservation exists", (w) => { w.ledger.push({ id: "E2", workspaceId: "W1", type: "RESERVE", amount: 100, jobId: "J1", quoteId: "Q1" }); }, "EVIDENCE_LEDGER_NOT_EXACT"],
    ["reservation amount differs from the quote", (w) => { w.ledger[0]!.amount = 99; }, "EVIDENCE_LEDGER_RESERVE_MISMATCH"],
    ["reservation belongs to another workspace", (w) => { w.ledger[0]!.workspaceId = "W9"; }, "EVIDENCE_LEDGER_RESERVE_MISMATCH"],
    ["reservation references another quote", (w) => { w.ledger[0]!.quoteId = "Q9"; }, "EVIDENCE_LEDGER_RESERVE_MISMATCH"],
  ];
  it("every disagreement in the acceptance evidence is UNCONFIRMED for every stage (never CURRENT / SUPERSEDED / UNVERIFIABLE)", async () => {
    for (const s of STAGES) {
      for (const [label, mutate, reason] of mutations) {
        const { w, tx } = world();
        mutate(w);
        expect(await kindOf(tx, s, { ...SNAP[s] }), `${s}: ${label}`).toEqual({ kind: "UNCONFIRMED", reason, persistable: false });
      }
    }
  });
  it("unconfirmed evidence wins over a missing live row: an absent dependency is NOT treated as UNVERIFIABLE when the acceptance evidence is damaged", async () => {
    const { w, tx } = world();
    w.ledger.length = 0;
    w.lessons.length = 0;
    expect((await kindOf(tx, "voice", { ...SNAP.voice })).kind).toBe("UNCONFIRMED");
  });
  it("with the evidence CONFIRMED, a missing dependency is UNVERIFIABLE (release / born-STALE), never a hold", async () => {
    const { w, tx } = world();
    w.lessons.length = 0;
    expect(await kindOf(tx, "voice", { ...SNAP.voice })).toEqual({ kind: "UNVERIFIABLE", reason: "LESSON_MISSING", persistable: false });
  });
  it("a frozen canonical or strategy row that exists in ANOTHER course is CORRUPT", async () => {
    const a = world(); a.w.canonicals[0]!.courseId = "C9";
    expect(await kindOf(a.tx, "script", { ...SNAP.script })).toMatchObject({ kind: "CORRUPT", reason: "CANONICAL_FOREIGN_COURSE" });
    const b = world(); b.w.strategies[0]!.courseId = "C9";
    expect(await kindOf(b.tx, "slides", { ...SNAP.slides, strategyVersionId: "ST-A" })).toMatchObject({ kind: "CORRUPT", reason: "STRATEGY_FOREIGN_COURSE" });
  });
  it("a transient error while reading the acceptance evidence propagates (it is never UNCONFIRMED)", async () => {
    const { tx } = world();
    const boom = new Error("57P01");
    (tx as unknown as { creditLedgerEntry: { findMany: () => Promise<never> } }).creditLedgerEntry.findMany = async () => { throw boom; };
    expect(await kindOf(tx, "script", { ...SNAP.script }).then(() => null, (e: unknown) => e)).toBe(boom);
  });
});

describe("D29 operational failures are never basis outcomes", () => {
  it("a transient database error propagates unchanged from every stage (never SUPERSEDED / UNVERIFIABLE / CORRUPT)", async () => {
    for (const s of STAGES) {
      const { tx } = world();
      const boom = new Error("connection terminated");
      (tx as unknown as { lesson: { findUnique: () => Promise<never> } }).lesson.findUnique = async () => { throw boom; };
      expect(await kindOf(tx, s, { ...SNAP[s] }).then(() => null, (e: unknown) => e), s).toBe(boom);
    }
    for (const [s, table] of [["slides", "scriptVersion"], ["video", "slideDeckVersion"], ["script", "outlineVersion"]] as const) {
      const { tx } = world();
      const boom = new Error("57P01 terminating connection");
      (tx as unknown as Record<string, { findUnique: () => Promise<never> }>)[table]!.findUnique = async () => { throw boom; };
      expect(await kindOf(tx, s, { ...SNAP[s] }).then(() => null, (e: unknown) => e), `${s}/${table}`).toBe(boom);
    }
  });
});

describe("D31 strategy-replacement cascade (staleDependentsForReplacedStrategy)", () => {
  function cascadeWorld() {
    const x = world();
    x.w.outlines.push({ id: "O-A", courseId: "C1", status: "APPROVED", strategyVersionId: "ST-A", canonicalBriefVersionId: "CB1" }, { id: "O-B", courseId: "C1", status: "APPROVED", strategyVersionId: "ST-B", canonicalBriefVersionId: "CB1" });
    x.w.scripts.length = 0;
    x.w.scripts.push(
      { id: "SA", lessonId: "L1", courseId: "C1", outlineVersionId: "O-A", status: "APPROVED" },
      { id: "SA-draft", lessonId: "L1", courseId: "C1", outlineVersionId: "O-A", status: "IN_REVIEW" },
      { id: "SA-old", lessonId: "L1", courseId: "C1", outlineVersionId: "O-A", status: "STALE" },
      { id: "SB", lessonId: "L1", courseId: "C1", outlineVersionId: "O-B", status: "APPROVED" },
      { id: "SN", lessonId: "L1", courseId: "C1", outlineVersionId: "O1", status: "APPROVED" }, // O1 records NO strategy: explicit null
      { id: "S-other-course", lessonId: "L9", courseId: "C9", outlineVersionId: "O-A", status: "APPROVED" },
    );
    x.w.decks.length = 0;
    x.w.decks.push({ id: "DA", lessonId: "L1", courseId: "C1", scriptVersionId: "SA", status: "APPROVED" }, { id: "DB", lessonId: "L1", courseId: "C1", scriptVersionId: "SB", status: "APPROVED" }, { id: "DN", lessonId: "L1", courseId: "C1", scriptVersionId: "SN", status: "APPROVED" });
    x.w.audios.length = 0;
    x.w.audios.push({ id: "AA", lessonId: "L1", courseId: "C1", scriptVersionId: "SA", status: "IN_REVIEW" });
    x.w.videos.push({ id: "VA", lessonId: "L1", courseId: "C1", deckVersionId: "DA", audioVersionId: "AA", status: "APPROVED" }, { id: "VB", lessonId: "L1", courseId: "C1", deckVersionId: "DB", audioVersionId: "AB", status: "APPROVED" });
    return x;
  }
  const statuses = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.id, r.status]));

  it("stales exactly the LIVE scripts of outlines that recorded the replaced strategy, plus their decks, audio and videos; nothing else", async () => {
    const { w, tx } = cascadeWorld();
    await staleDependentsForReplacedStrategy(tx, "C1", "ST-A");
    expect(statuses(w.scripts)).toEqual({ SA: "STALE", "SA-draft": "STALE", "SA-old": "STALE", SB: "APPROVED", SN: "APPROVED", "S-other-course": "APPROVED" });
    expect(statuses(w.decks)).toEqual({ DA: "STALE", DB: "APPROVED", DN: "APPROVED" });
    expect(statuses(w.audios)).toEqual({ AA: "STALE" });
    expect(statuses(w.videos)).toEqual({ VA: "STALE", VB: "APPROVED" });
  });
  it("explicit-null outlines are exempt, an unused strategy id is a no-op, and a second run is idempotent", async () => {
    const { w, tx } = cascadeWorld();
    const before = JSON.stringify(w);
    await staleDependentsForReplacedStrategy(tx, "C1", "ST-UNUSED");
    expect(JSON.stringify(w)).toBe(before);
    await staleDependentsForReplacedStrategy(tx, "C1", "ST-A");
    const after = JSON.stringify(w);
    await staleDependentsForReplacedStrategy(tx, "C1", "ST-A");
    expect(JSON.stringify(w)).toBe(after);
    expect(w.scripts.find((r) => r.id === "SN")!.status).toBe("APPROVED");
  });
  it("never touches approval pointers (stale rows stay readable) or jobs / quotes / ledger / balances / Artifacts (no forbidden delegate is accessed or invoked, and no such row changes)", async () => {
    const { w, tx } = cascadeWorld();
    const pointers = JSON.stringify(w.lessons);
    const money = JSON.stringify({ ledger: (w as { ledger?: unknown }).ledger ?? null, quoteOver: (w as { quoteOver?: unknown }).quoteOver ?? null });
    // BEHAVIOURAL guard. The fixture tx legitimately carries quote / ledger delegates since Fix2B (original-evidence validation shares it), so the SHAPE of the object proves nothing. What matters is
    // what the cascade REACHES: every property read on the transaction client is recorded, and only the five stage-version delegates it is specified to use may be touched.
    const reached: string[] = [];
    const guarded = new Proxy(tx as object, {
      get: (target, key) => {
        if (typeof key === "string") reached.push(key);
        return (target as Record<string | symbol, unknown>)[key];
      },
    }) as typeof tx;
    // Control: the guard really records an access to a forbidden delegate that exists in this fixture (so an empty result below cannot be a blind spot).
    void (guarded as unknown as Record<string, unknown>).generationQuote;
    void (guarded as unknown as Record<string, unknown>).creditLedgerEntry;
    expect(reached).toEqual(["generationQuote", "creditLedgerEntry"]);
    reached.length = 0;

    await staleDependentsForReplacedStrategy(guarded, "C1", "ST-A");

    expect(reached.filter((k) => /job|quote|ledger|balance|artifact/i.test(k))).toEqual([]);
    expect([...new Set(reached)].filter((k) => !["outlineVersion", "scriptVersion", "slideDeckVersion", "audioVersion", "videoVersion"].includes(k))).toEqual([]);
    expect(reached.length).toBeGreaterThan(0); // the cascade did run through the guarded client
    expect(JSON.stringify(w.lessons)).toBe(pointers); // approval pointers untouched
    expect(JSON.stringify({ ledger: (w as { ledger?: unknown }).ledger ?? null, quoteOver: (w as { quoteOver?: unknown }).quoteOver ?? null })).toBe(money); // no financial row changed
  });
  it("source: both strategy approve and waive call the cascade only when the pointer moves to a DIFFERENT strategy, inside the Course-locked transaction", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "strategy", "strategy.service.ts"), "utf8");
    expect(src.match(/staleDependentsForReplacedStrategy\(tx, courseId, course\.approvedStrategyVersionId\)/g)).toHaveLength(2);
    expect(src.match(/course\.approvedStrategyVersionId && course\.approvedStrategyVersionId !== versionId/g)).toHaveLength(2);
    expect(src).not.toMatch(/forkedFromId/);
  });
});
