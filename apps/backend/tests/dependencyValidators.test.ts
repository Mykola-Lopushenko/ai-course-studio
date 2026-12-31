import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import {
  assertApprovalParentCurrent,
  assertFrozenDependenciesCurrent,
  assertVideoApprovalChainCurrent,
  findScriptEditApplicationViolation,
  findStrategyBasisViolation,
  frozenStrategyVerdict,
  findScriptEditBaseViolation,
  findScriptParentViolation,
  findVideoDependencyViolation,
} from "../src/modules/lifecycle/dependencyValidators";
import { ApprovalPointerConflict, runCourseFirstApprovalTransaction } from "../src/modules/lifecycle/approvalFence";

// UX-3C.5A.4B.5.3. PREPARED, NOT RUN. Pure unit tests of the shared dependency validators against an in-memory stub of the transaction client (no database, no provider).

type Row = Record<string, unknown> & { id: string };
function world(over: Partial<Record<"lessons" | "scripts" | "decks" | "audios" | "outlines" | "strategies" | "canonicals", Row[]>> = {}) {
  const w = {
    lessons: [{ id: "L1", courseId: "C1", approvedScriptVersionId: "S1", currentScriptVersionId: "S1", approvedSlideDeckVersionId: "D1", approvedAudioVersionId: "A1" }] as Row[],
    scripts: [{ id: "S1", lessonId: "L1", courseId: "C1", outlineVersionId: "O1", status: "APPROVED" }] as Row[],
    decks: [{ id: "D1", lessonId: "L1", courseId: "C1", scriptVersionId: "S1", status: "APPROVED" }] as Row[],
    audios: [{ id: "A1", lessonId: "L1", courseId: "C1", scriptVersionId: "S1", status: "APPROVED" }] as Row[],
    outlines: [{ id: "O1", courseId: "C1", status: "APPROVED", strategyVersionId: null, canonicalBriefVersionId: "CB1" }] as Row[],
    strategies: [] as Row[],
    canonicals: [{ id: "CB1", courseId: "C1", status: "APPROVED", version: 1 }] as Row[],
    ...over,
  };
  const byId = (rows: Row[]) => ({ findUnique: async (a: { where: { id: string } }) => rows.find((r) => r.id === a.where.id) ?? null });
  const tx = {
    lesson: byId(w.lessons),
    scriptVersion: byId(w.scripts),
    slideDeckVersion: byId(w.decks),
    audioVersion: byId(w.audios),
    outlineVersion: byId(w.outlines),
    strategyVersion: byId(w.strategies),
    canonicalBriefVersion: { findFirst: async () => w.canonicals.filter((c) => c.status === "APPROVED" || c.status === "WAIVED").sort((a, b) => (b.version as number) - (a.version as number))[0] ?? null },
  } as unknown as Prisma.TransactionClient;
  return { w, tx };
}
const quoteOf = (stage: string, stageInput: Record<string, unknown>) => ({ stage, costDriversJson: { stageInput } as unknown as Prisma.JsonValue });
const course = (over: Record<string, unknown> = {}) => ({ id: "C1", approvedOutlineVersionId: "O1", approvedStrategyVersionId: null as string | null, ...over });
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e as { status?: number; errorCode?: string };
  }
};

describe("V-ScriptParent", () => {
  it("accepts the lesson's approved, eligible script (APPROVED and WAIVED)", async () => {
    const { w, tx } = world();
    expect(await findScriptParentViolation(tx, "C1", { lessonId: "L1", scriptVersionId: "S1" })).toBeNull();
    w.scripts[0]!.status = "WAIVED";
    expect(await findScriptParentViolation(tx, "C1", { lessonId: "L1", scriptVersionId: "S1" })).toBeNull();
  });
  it("refuses a missing reference, a foreign course or lesson, a superseded pointer and every ineligible status", async () => {
    const { w, tx } = world();
    expect(await findScriptParentViolation(tx, "C1", { lessonId: "L1", scriptVersionId: null })).not.toBeNull();
    expect(await findScriptParentViolation(tx, "C2", { lessonId: "L1", scriptVersionId: "S1" })).toBe("LESSON_NOT_IN_COURSE");
    w.lessons[0]!.approvedScriptVersionId = "S2";
    expect(await findScriptParentViolation(tx, "C1", { lessonId: "L1", scriptVersionId: "S1" })).toBe("SCRIPT_NOT_APPROVED_POINTER");
    w.lessons[0]!.approvedScriptVersionId = "S1";
    for (const status of ["STALE", "IN_REVIEW", "NOT_STARTED"]) {
      w.scripts[0]!.status = status;
      expect(await findScriptParentViolation(tx, "C1", { lessonId: "L1", scriptVersionId: "S1" })).toBe("SCRIPT_NOT_ELIGIBLE");
    }
    w.scripts[0]!.status = "APPROVED";
    w.scripts[0]!.courseId = "C9";
    expect(await findScriptParentViolation(tx, "C1", { lessonId: "L1", scriptVersionId: "S1" })).toBe("SCRIPT_NOT_IN_LESSON");
  });
});

describe("V-Video", () => {
  const ref = { lessonId: "L1", deckVersionId: "D1", audioVersionId: "A1" };
  it("accepts a coherent chain", async () => {
    expect(await findVideoDependencyViolation(world().tx, "C1", ref)).toBeNull();
  });
  it("refuses moved pointers, foreign rows, ineligible statuses and a mixed or stale script chain", async () => {
    let { w, tx } = world();
    w.lessons[0]!.approvedSlideDeckVersionId = "D2";
    expect(await findVideoDependencyViolation(tx, "C1", ref)).toBe("DECK_NOT_APPROVED_POINTER");
    ({ w, tx } = world());
    w.lessons[0]!.approvedAudioVersionId = "A2";
    expect(await findVideoDependencyViolation(tx, "C1", ref)).toBe("AUDIO_NOT_APPROVED_POINTER");
    ({ w, tx } = world());
    w.decks[0]!.courseId = "C9";
    expect(await findVideoDependencyViolation(tx, "C1", ref)).toBe("DECK_NOT_IN_LESSON");
    ({ w, tx } = world());
    w.audios[0]!.status = "STALE";
    expect(await findVideoDependencyViolation(tx, "C1", ref)).toBe("AUDIO_NOT_ELIGIBLE");
    ({ w, tx } = world());
    w.decks[0]!.status = "IN_REVIEW";
    expect(await findVideoDependencyViolation(tx, "C1", ref)).toBe("DECK_NOT_ELIGIBLE");
    ({ w, tx } = world());
    w.audios[0]!.scriptVersionId = "S2"; // mixed: deck on S1, audio on S2
    expect(await findVideoDependencyViolation(tx, "C1", ref)).toBe("DECK_AUDIO_SCRIPT_MISMATCH");
    ({ w, tx } = world());
    w.scripts[0]!.status = "STALE"; // both built on a script that has gone stale
    expect(await findVideoDependencyViolation(tx, "C1", ref)).toBe("SCRIPT_NOT_ELIGIBLE");
  });
});

describe("V-ScriptEdit", () => {
  const ref = { lessonId: "L1", baseScriptVersionId: "S1" };
  it("accepts the current, non-stale base (an IN_REVIEW current script is a valid edit base)", async () => {
    const { w, tx } = world();
    expect(await findScriptEditBaseViolation(tx, "C1", ref)).toBeNull();
    w.scripts[0]!.status = "IN_REVIEW";
    expect(await findScriptEditBaseViolation(tx, "C1", ref)).toBeNull();
  });
  it("refuses a superseded pointer, a STALE base, foreign references and a missing outline; never requires the latest outline (unchanged lineage)", async () => {
    let { w, tx } = world();
    w.lessons[0]!.currentScriptVersionId = "S2";
    expect(await findScriptEditBaseViolation(tx, "C1", ref)).toBe("BASE_NOT_CURRENT_POINTER");
    ({ w, tx } = world());
    w.scripts[0]!.status = "STALE";
    expect(await findScriptEditBaseViolation(tx, "C1", ref)).toBe("BASE_STALE");
    ({ w, tx } = world());
    expect(await findScriptEditBaseViolation(tx, "C2", ref)).toBe("LESSON_NOT_IN_COURSE");
    ({ w, tx } = world());
    w.outlines.length = 0;
    expect(await findScriptEditBaseViolation(tx, "C1", ref)).toBe("BASE_OUTLINE_MISSING");
    ({ w, tx } = world({ outlines: [{ id: "O1", courseId: "C1", status: "STALE", strategyVersionId: null }, { id: "O2", courseId: "C1", status: "APPROVED", strategyVersionId: null }] }));
    expect(await findScriptEditBaseViolation(tx, "C1", ref)).toBeNull(); // the base's own (older) outline row exists: unchanged lineage is NOT invalidated by outline status alone
  });
});

describe("V-Script additions (outline and strategy basis)", () => {
  const input = { lessonId: "L1", moduleId: "M1", outlineVersionId: "O1", canonicalBriefVersionId: "CB1", strategyVersionId: null as string | null };
  it("accepts an approved outline with no recorded strategy (the supported null-strategy case)", async () => {
    const { tx } = world();
    await expect(assertFrozenDependenciesCurrent(tx, course(), quoteOf("script", input))).resolves.toBeUndefined();
  });
  it("refuses a STALE or missing approved outline", async () => {
    const { w, tx } = world();
    w.outlines[0]!.status = "STALE";
    expect((await refused(assertFrozenDependenciesCurrent(tx, course(), quoteOf("script", input))))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    w.outlines.length = 0;
    expect((await refused(assertFrozenDependenciesCurrent(tx, course(), quoteOf("script", input))))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
  });
  it("STRATEGY REPLACEMENT: an outline built on strategy A is refused for new paid work once strategy B is the approved pointer, although nothing was materialized STALE", async () => {
    const strategies: Row[] = [
      { id: "ST-A", courseId: "C1", approvalStatus: "APPROVED", canonicalBriefVersionId: "CB1" },
      { id: "ST-B", courseId: "C1", approvalStatus: "APPROVED", canonicalBriefVersionId: "CB1" },
    ];
    const { w, tx } = world({ strategies });
    w.outlines[0]!.strategyVersionId = "ST-A";
    const ok = course({ approvedStrategyVersionId: "ST-A" });
    await expect(assertFrozenDependenciesCurrent(tx, ok, quoteOf("script", { ...input, strategyVersionId: "ST-A" }))).resolves.toBeUndefined();
    const replaced = course({ approvedStrategyVersionId: "ST-B" });
    expect((await refused(assertFrozenDependenciesCurrent(tx, replaced, quoteOf("script", { ...input, strategyVersionId: "ST-A" }))))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    // the historical rows themselves are untouched by the validator
    expect(w.outlines[0]!.status).toBe("APPROVED");
    expect(strategies[0]!.approvalStatus).toBe("APPROVED");
  });
  it("a quote that froze a strategy which is no longer the approved pointer is refused even for an outline with no strategy; a quote that froze none is not compared", async () => {
    const { tx } = world();
    expect((await refused(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: "ST-B" }), quoteOf("script", { ...input, strategyVersionId: "ST-A" }))))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    await expect(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: "ST-B" }), quoteOf("script", { ...input, strategyVersionId: null }))).resolves.toBeUndefined();
  });
  it("a STALE or non-current-canonical strategy on the outline is refused (existing strategy consistency contract)", async () => {
    const { w, tx } = world({ strategies: [{ id: "ST-A", courseId: "C1", approvalStatus: "STALE", canonicalBriefVersionId: "CB1" }] });
    w.outlines[0]!.strategyVersionId = "ST-A";
    expect((await refused(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: "ST-A" }), quoteOf("script", { ...input, strategyVersionId: "ST-A" }))))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
  });
});

describe("dispatcher", () => {
  it("revalidates slides / voice / video / script_edit quotes and ignores every other stage", async () => {
    const { w, tx } = world();
    const ok = [
      quoteOf("slides", { lessonId: "L1", scriptVersionId: "S1", strategyVersionId: null }),
      quoteOf("voice", { lessonId: "L1", scriptVersionId: "S1" }),
      quoteOf("video", { lessonId: "L1", deckVersionId: "D1", audioVersionId: "A1" }),
      quoteOf("script_edit", { lessonId: "L1", baseScriptVersionId: "S1" }),
    ];
    for (const q of ok) await expect(assertFrozenDependenciesCurrent(tx, course(), q)).resolves.toBeUndefined();
    await expect(assertFrozenDependenciesCurrent(tx, course(), quoteOf("outline", {}))).resolves.toBeUndefined();
    w.lessons[0]!.approvedScriptVersionId = "S2";
    w.lessons[0]!.currentScriptVersionId = "S2";
    for (const q of ok) expect((await refused(assertFrozenDependenciesCurrent(tx, course(), q)))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
  });
  it("fails closed on a quote without readable frozen evidence", async () => {
    const { tx } = world();
    for (const stage of ["slides", "voice", "video", "script_edit"]) {
      expect((await refused(assertFrozenDependenciesCurrent(tx, course(), { stage, costDriversJson: null })))?.status).toBe(409);
    }
  });
});

describe("approval parent validation (D17)", () => {
  it("passes for a deck / audio on the approved script; refuses one built on a superseded script; leaves 404 / STALE to the status fence", async () => {
    const { w, tx } = world();
    await expect(assertApprovalParentCurrent(tx, "deck", { id: "D1", lessonId: "L1", courseId: "C1" })).resolves.toBeUndefined();
    await expect(assertApprovalParentCurrent(tx, "audio", { id: "A1", lessonId: "L1", courseId: "C1" })).resolves.toBeUndefined();
    w.lessons[0]!.approvedScriptVersionId = "S2";
    expect((await refused(assertApprovalParentCurrent(tx, "deck", { id: "D1", lessonId: "L1", courseId: "C1" })))?.errorCode).toBe("APPROVAL_PARENT_SUPERSEDED");
    expect((await refused(assertApprovalParentCurrent(tx, "audio", { id: "A1", lessonId: "L1", courseId: "C1" })))?.errorCode).toBe("APPROVAL_PARENT_SUPERSEDED");
    await expect(assertApprovalParentCurrent(tx, "deck", { id: "missing", lessonId: "L1", courseId: "C1" })).resolves.toBeUndefined();
    w.decks[0]!.status = "STALE";
    await expect(assertApprovalParentCurrent(tx, "deck", { id: "D1", lessonId: "L1", courseId: "C1" })).resolves.toBeUndefined();
  });
});

describe("runCourseFirstApprovalTransaction", () => {
  function fakeDb() {
    const order: string[] = [];
    const tx = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        order.push(/set_config/.test(sql) ? "set_lock_timeout" : /FOR NO KEY UPDATE/.test(sql) ? "lock_course" : "other_raw");
        return /FOR NO KEY UPDATE/.test(sql) ? [{ id: "C1" }] : [];
      },
      course: { findFirst: async () => ({ id: "C1", workspaceId: "W1" }) },
    };
    const db = { $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)) };
    return { db, order };
  }
  it("takes the Course lock before the callback runs", async () => {
    const { db, order } = fakeDb();
    const result = await runCourseFirstApprovalTransaction(db as never, { workspaceId: "W1", courseId: "C1" }, async () => {
      order.push("callback");
      return "done";
    });
    expect(result).toBe("done");
    expect(order).toEqual(["set_lock_timeout", "lock_course", "callback"]);
  });
  it("retries the whole transaction (re-locking first) on a pointer conflict and is bounded", async () => {
    const { db, order } = fakeDb();
    let calls = 0;
    await runCourseFirstApprovalTransaction(db as never, { workspaceId: "W1", courseId: "C1" }, async () => {
      calls += 1;
      if (calls < 3) throw new ApprovalPointerConflict();
      return "ok";
    });
    expect(calls).toBe(3);
    expect(order.filter((o) => o === "lock_course")).toHaveLength(3);
    const { db: db2 } = fakeDb();
    await expect(runCourseFirstApprovalTransaction(db2 as never, { workspaceId: "W1", courseId: "C1" }, async () => { throw new ApprovalPointerConflict(); })).rejects.toMatchObject({ status: 409 });
  });
  it("does not retry any other error and maps nothing else", async () => {
    const { db } = fakeDb();
    let calls = 0;
    await expect(runCourseFirstApprovalTransaction(db as never, { workspaceId: "W1", courseId: "C1" }, async () => { calls += 1; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.4B.5.3-Fix1. PREPARED, NOT RUN. D22 (strategy replacement across script_edit / slides / voice / video) and D23 (video approval chain).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const STRATEGIES = (): Row[] => [
  { id: "ST-A", courseId: "C1", approvalStatus: "APPROVED", canonicalBriefVersionId: "CB1" },
  { id: "ST-B", courseId: "C1", approvalStatus: "APPROVED", canonicalBriefVersionId: "CB1" },
];
const PAID_STAGES = (strategy: string | null): { name: string; quote: ReturnType<typeof quoteOf> }[] => [
  { name: "script_edit", quote: quoteOf("script_edit", { lessonId: "L1", baseScriptVersionId: "S1" }) },
  { name: "slides", quote: quoteOf("slides", { lessonId: "L1", scriptVersionId: "S1", strategyVersionId: strategy }) },
  { name: "voice", quote: quoteOf("voice", { lessonId: "L1", scriptVersionId: "S1" }) },
  { name: "video", quote: quoteOf("video", { lessonId: "L1", deckVersionId: "D1", audioVersionId: "A1" }) },
];

describe("frozen strategy evidence (explicit null vs missing / malformed)", () => {
  it("distinguishes an explicitly frozen null from a missing or malformed value", () => {
    expect(frozenStrategyVerdict({ strategyVersionId: null }, "ST-B")).toBe("OK");
    expect(frozenStrategyVerdict({ strategyVersionId: null }, null)).toBe("OK");
    expect(frozenStrategyVerdict({ strategyVersionId: "ST-A" }, "ST-A")).toBe("OK");
    expect(frozenStrategyVerdict({ strategyVersionId: "ST-A" }, "ST-B")).toBe("SUPERSEDED");
    expect(frozenStrategyVerdict({ strategyVersionId: "ST-A" }, null)).toBe("SUPERSEDED");
    expect(frozenStrategyVerdict({}, null)).toBe("MISSING_OR_MALFORMED");
    expect(frozenStrategyVerdict(null, null)).toBe("MISSING_OR_MALFORMED");
    expect(frozenStrategyVerdict({ strategyVersionId: undefined }, null)).toBe("MISSING_OR_MALFORMED");
    expect(frozenStrategyVerdict({ strategyVersionId: 7 }, null)).toBe("MISSING_OR_MALFORMED");
    expect(frozenStrategyVerdict({ strategyVersionId: "" }, null)).toBe("MISSING_OR_MALFORMED");
  });
});

describe("D22 strategy replacement across every affected paid stage", () => {
  it("accepts all four stages while the outline's strategy is still the approved pointer", async () => {
    const { w, tx } = world({ strategies: STRATEGIES() });
    w.outlines[0]!.strategyVersionId = "ST-A";
    for (const { name, quote } of PAID_STAGES("ST-A")) {
      await expect(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: "ST-A" }), quote), name).resolves.toBeUndefined();
    }
  });
  it("refuses all four stages once strategy B replaced A, with nothing materialized STALE and no row rewritten", async () => {
    const { w, tx } = world({ strategies: STRATEGIES() });
    w.outlines[0]!.strategyVersionId = "ST-A";
    const snapshot = JSON.stringify(w);
    for (const { name, quote } of PAID_STAGES("ST-A")) {
      const e = await refused(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: "ST-B" }), quote));
      expect([name, e?.status, e?.errorCode]).toEqual([name, 409, "QUOTE_BASIS_SUPERSEDED"]);
    }
    expect(JSON.stringify(w)).toBe(snapshot); // read-only: the historical rows (outline, scripts, decks, audio, strategies) are untouched
  });
  it("refuses a STALE or non-current-canonical strategy on the outline for every stage (existing consistency contract)", async () => {
    const { w, tx } = world({ strategies: STRATEGIES() });
    w.outlines[0]!.strategyVersionId = "ST-A";
    (w.strategies[0] as Row).approvalStatus = "STALE";
    for (const { quote } of PAID_STAGES("ST-A")) expect((await refused(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: "ST-A" }), quote)))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
  });
  it("slides: a frozen strategy that is no longer the pointer is refused even when the persisted chain has no strategy; missing or malformed evidence fails closed", async () => {
    const { tx } = world({ strategies: STRATEGIES() });
    expect((await refused(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: "ST-B" }), quoteOf("slides", { lessonId: "L1", scriptVersionId: "S1", strategyVersionId: "ST-A" }))))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    expect((await refused(assertFrozenDependenciesCurrent(tx, course(), quoteOf("slides", { lessonId: "L1", scriptVersionId: "S1" }))))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    expect((await refused(assertFrozenDependenciesCurrent(tx, course(), quoteOf("slides", { lessonId: "L1", scriptVersionId: "S1", strategyVersionId: 42 }))))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
  });
  it("supported null-strategy cases, including a later null -> non-null approval, stay valid for all four stages", async () => {
    const { tx } = world({ strategies: STRATEGIES() }); // outline records NO strategy
    for (const approved of [null, "ST-B"]) {
      for (const { name, quote } of PAID_STAGES(null)) {
        await expect(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: approved }), quote), `${name}/${approved}`).resolves.toBeUndefined();
      }
    }
  });
  it("script_edit proposal application: a superseded strategy basis returns a violation, so no new live version can be created", async () => {
    const { w, tx } = world({ strategies: STRATEGIES() });
    w.outlines[0]!.strategyVersionId = "ST-A";
    expect(await findScriptEditApplicationViolation(tx, course({ approvedStrategyVersionId: "ST-A" }), { lessonId: "L1", baseScriptVersionId: "S1" })).toBeNull();
    expect(await findScriptEditApplicationViolation(tx, course({ approvedStrategyVersionId: "ST-B" }), { lessonId: "L1", baseScriptVersionId: "S1" })).toBe("STRATEGY_BASIS_SUPERSEDED");
    w.scripts[0]!.status = "STALE";
    expect(await findScriptEditApplicationViolation(tx, course({ approvedStrategyVersionId: "ST-A" }), { lessonId: "L1", baseScriptVersionId: "S1" })).toBe("BASE_STALE");
  });
});

// B5.3-Fix2. Lineage safety. The validator must decide ONLY from the script's OWN outline and that outline's recorded strategy; fork ancestry (Lesson.forkedFromId) must never grant eligibility.
describe("Fix2 lineage safety: fork ancestry never grants eligibility", () => {
  type Setup = {
    /** [id, status, strategy] of every outline in the chain, oldest first; the LAST one is the course's approved outline. */
    outlines: [string, string, string | null][];
    /** the script under test lives on the FIRST outline's lesson (an ancestor). */
    approvedStrategy: string | null;
    breadcrumbs?: boolean;
    descendantLessonContentChanged?: boolean;
  };
  function lineage({ outlines, approvedStrategy, breadcrumbs = true, descendantLessonContentChanged = false }: Setup) {
    const base = world({ strategies: STRATEGIES() });
    const { w } = base;
    w.outlines.length = 0;
    for (const [id, status, strategyVersionId] of outlines) w.outlines.push({ id, courseId: "C1", status, strategyVersionId, canonicalBriefVersionId: "CB1" });
    w.scripts[0]!.outlineVersionId = outlines[0]![0];
    const reads = { lessonFindMany: 0, moduleFindUnique: 0 };
    // Persisted ancestry exists (successive forks L1 <- LN1 <- LN2) but the validator must not read it.
    const lessons: Row[] = breadcrumbs
      ? [
          { id: "LN1", moduleId: "M1", forkedFromId: "L1", title: "t", objective: "o" },
          { id: "LN2", moduleId: "M2", forkedFromId: "LN1", title: descendantLessonContentChanged ? "CHANGED" : "t", objective: "o" },
        ]
      : [];
    const tx = {
      ...base.tx,
      module: { findUnique: async () => { reads.moduleFindUnique += 1; return null; } },
      lesson: {
        ...(base.tx as unknown as { lesson: object }).lesson,
        findMany: async () => { reads.lessonFindMany += 1; return lessons; },
      },
    } as unknown as Prisma.TransactionClient;
    return { w, tx, reads, current: course({ approvedOutlineVersionId: outlines[outlines.length - 1]![0], approvedStrategyVersionId: approvedStrategy }) };
  }

  it("genuine unchanged lineage: a live script on an ancestor outline stays valid while its recorded strategy is still the approved pointer", async () => {
    const f = lineage({ outlines: [["O0", "STALE", "ST-A"], ["O1", "APPROVED", "ST-A"]], approvedStrategy: "ST-A" });
    expect(await findStrategyBasisViolation(f.tx, f.current, "S1")).toBeNull();
  });
  it("fork ancestry with CHANGED lesson content grants nothing: validity is decided by the strategy basis alone (lesson change is the staleness cascade's job, not this validator's)", async () => {
    const ok = lineage({ outlines: [["O0", "STALE", "ST-A"], ["O1", "APPROVED", "ST-A"]], approvedStrategy: "ST-A", descendantLessonContentChanged: true });
    expect(await findStrategyBasisViolation(ok.tx, ok.current, "S1")).toBeNull(); // unchanged by ancestry content: no new refusal policy
    const replaced = lineage({ outlines: [["O0", "STALE", "ST-A"], ["O1", "APPROVED", "ST-A"]], approvedStrategy: "ST-B", descendantLessonContentChanged: true });
    expect(await findStrategyBasisViolation(replaced.tx, replaced.current, "S1")).toBe("STRATEGY_BASIS_SUPERSEDED");
  });
  it("fork ancestry with a CHANGED STRATEGY: a script generated on strategy A is refused even though a newer descendant outline records approved strategy B (the superseded script is NOT made eligible by a descendant)", async () => {
    const f = lineage({ outlines: [["O0", "STALE", "ST-A"], ["O1", "APPROVED", "ST-B"]], approvedStrategy: "ST-B" });
    expect(await findStrategyBasisViolation(f.tx, f.current, "S1")).toBe("STRATEGY_BASIS_SUPERSEDED");
  });
  it("multiple successive forks: the verdict follows the script's own outline across any chain length, in both the valid and the replaced case", async () => {
    const valid = lineage({ outlines: [["O0", "STALE", "ST-A"], ["O1", "STALE", "ST-A"], ["O2", "APPROVED", "ST-A"]], approvedStrategy: "ST-A" });
    expect(await findStrategyBasisViolation(valid.tx, valid.current, "S1")).toBeNull();
    const replaced = lineage({ outlines: [["O0", "STALE", "ST-A"], ["O1", "STALE", "ST-A"], ["O2", "APPROVED", "ST-B"]], approvedStrategy: "ST-B" });
    expect(await findStrategyBasisViolation(replaced.tx, replaced.current, "S1")).toBe("STRATEGY_BASIS_SUPERSEDED");
  });
  it("missing or insufficient lineage evidence changes nothing: with no breadcrumbs the result is identical, and the ancestry tables are never read at all", async () => {
    for (const breadcrumbs of [true, false]) {
      const f = lineage({ outlines: [["O0", "STALE", "ST-A"], ["O1", "APPROVED", "ST-A"]], approvedStrategy: "ST-A", breadcrumbs });
      expect(await findStrategyBasisViolation(f.tx, f.current, "S1")).toBeNull();
      const g = lineage({ outlines: [["O0", "STALE", "ST-A"], ["O1", "APPROVED", "ST-A"]], approvedStrategy: "ST-B", breadcrumbs });
      expect(await findStrategyBasisViolation(g.tx, g.current, "S1")).toBe("STRATEGY_BASIS_SUPERSEDED");
      expect(f.reads).toEqual({ lessonFindMany: 0, moduleFindUnique: 0 });
      expect(g.reads).toEqual({ lessonFindMany: 0, moduleFindUnique: 0 });
    }
  });
  it("a script on the CURRENT outline still requires that outline to be APPROVED / WAIVED; an older outline needs no status; a null strategy is never checked", async () => {
    const stale = lineage({ outlines: [["O1", "STALE", "ST-A"]], approvedStrategy: "ST-A" });
    expect(await findStrategyBasisViolation(stale.tx, stale.current, "S1")).toBe("OUTLINE_NOT_ELIGIBLE");
    const nullStrategy = lineage({ outlines: [["O0", "STALE", null], ["O1", "APPROVED", "ST-B"]], approvedStrategy: "ST-B" });
    expect(await findStrategyBasisViolation(nullStrategy.tx, nullStrategy.current, "S1")).toBeNull();
  });
});

describe("Fix2 null-strategy contract at every affected stage (F29: null = not checked; non-null = must be the approved pointer)", () => {
  const stageQuote = (stage: string, strategy: Record<string, unknown>) =>
    stage === "slides" ? quoteOf("slides", { lessonId: "L1", scriptVersionId: "S1", ...strategy }) : stage === "script" ? quoteOf("script", { lessonId: "L1", moduleId: "M1", outlineVersionId: "O1", canonicalBriefVersionId: "CB1", ...strategy }) : null;
  for (const stage of ["script", "slides"]) {
    it(`${stage}: explicit null accepted (also across null -> non-null); missing, undefined, empty and non-string evidence fail closed; a replaced non-null strategy is refused`, async () => {
      const { tx } = world({ strategies: STRATEGIES() });
      for (const approved of [null, "ST-B"]) {
        await expect(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: approved }), stageQuote(stage, { strategyVersionId: null })!)).resolves.toBeUndefined();
      }
      for (const bad of [{}, { strategyVersionId: undefined }, { strategyVersionId: "" }, { strategyVersionId: 7 }, { strategyVersionId: {} }]) {
        expect((await refused(assertFrozenDependenciesCurrent(tx, course(), stageQuote(stage, bad)!)))?.errorCode, JSON.stringify(bad)).toBe("QUOTE_BASIS_SUPERSEDED");
      }
      expect((await refused(assertFrozenDependenciesCurrent(tx, course({ approvedStrategyVersionId: "ST-B" }), stageQuote(stage, { strategyVersionId: "ST-A" })!)))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    });
  }
  it("voice, video and script_edit freeze no strategy: they are never failed for a missing key, and are judged only by the persisted outline strategy (null stays valid, non-null must be the pointer)", async () => {
    const nullWorld = world({ strategies: STRATEGIES() });
    for (const { quote } of PAID_STAGES(null)) {
      if (quote.stage === "slides") continue;
      await expect(assertFrozenDependenciesCurrent(nullWorld.tx, course({ approvedStrategyVersionId: "ST-B" }), quote)).resolves.toBeUndefined();
    }
    const strat = world({ strategies: STRATEGIES() });
    strat.w.outlines[0]!.strategyVersionId = "ST-A";
    for (const { quote } of PAID_STAGES("ST-A")) {
      if (quote.stage === "slides") continue;
      expect((await refused(assertFrozenDependenciesCurrent(strat.tx, course({ approvedStrategyVersionId: "ST-B" }), quote)))?.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    }
  });
});

describe("D23 video approval validates the complete pinned chain before the fence", () => {
  function videoWorld() {
    const base = world();
    const videos: Row[] = [{ id: "V1", lessonId: "L1", courseId: "C1", deckVersionId: "D1", audioVersionId: "A1", status: "IN_REVIEW" }];
    const tx = { ...base.tx, videoVersion: { findUnique: async (a: { where: { id: string } }) => videos.find((v) => v.id === a.where.id) ?? null } } as unknown as Prisma.TransactionClient;
    return { ...base, videos, tx };
  }
  const ref = { id: "V1", lessonId: "L1", courseId: "C1" };
  it("passes for a video pinned to the lesson's approved deck and audio on the approved script", async () => {
    await expect(assertVideoApprovalChainCurrent(videoWorld().tx, ref)).resolves.toBeUndefined();
  });
  it("refuses a video pinned to a deck or audio that is no longer the approved pointer, ineligible, built on different scripts, or on a stale script", async () => {
    for (const mutate of [
      (v: ReturnType<typeof videoWorld>) => { v.w.lessons[0]!.approvedSlideDeckVersionId = "D2"; },
      (v: ReturnType<typeof videoWorld>) => { v.w.lessons[0]!.approvedAudioVersionId = "A2"; },
      (v: ReturnType<typeof videoWorld>) => { v.w.decks[0]!.status = "STALE"; },
      (v: ReturnType<typeof videoWorld>) => { v.w.audios[0]!.status = "IN_REVIEW"; },
      (v: ReturnType<typeof videoWorld>) => { v.w.audios[0]!.scriptVersionId = "S2"; },
      (v: ReturnType<typeof videoWorld>) => { v.w.scripts[0]!.status = "STALE"; },
      (v: ReturnType<typeof videoWorld>) => { v.videos[0]!.deckVersionId = "D-other"; },
    ]) {
      const v = videoWorld();
      mutate(v);
      expect((await refused(assertVideoApprovalChainCurrent(v.tx, ref)))?.errorCode).toBe("APPROVAL_PARENT_SUPERSEDED");
    }
  });
  it("leaves a missing, foreign or already STALE video to the status fence (existing 404 / stale precedence and messages)", async () => {
    const v = videoWorld();
    v.w.lessons[0]!.approvedSlideDeckVersionId = "D2"; // chain broken, but the row itself is the fence's business
    await expect(assertVideoApprovalChainCurrent(v.tx, { ...ref, id: "missing" })).resolves.toBeUndefined();
    await expect(assertVideoApprovalChainCurrent(v.tx, { ...ref, lessonId: "L9" })).resolves.toBeUndefined();
    v.videos[0]!.status = "STALE";
    await expect(assertVideoApprovalChainCurrent(v.tx, ref)).resolves.toBeUndefined();
  });
});

// B5.3-Fix3. PREPARED, NOT RUN. A manually edited approved script (no structured sections) is a fully supported base for slides / voice / video; only a script whose outline reference does not
// resolve (a state the required FK makes unreachable in production) is refused.
describe("Fix3 manually edited approved script", () => {
  const manual = (w: ReturnType<typeof world>["w"]) => {
    w.scripts[0]!.contentJson = { lessonTitle: "Manual", objectives: [], content: "Manually rewritten narration.", sections: [], sourceReferences: [] };
  };
  it("a manual edit keeps the base's outlineVersionId, so the approved script with sections: [] passes slides, voice and video acceptance (null and non-null strategy)", async () => {
    for (const strategy of [null, "ST-A"]) {
      const { w, tx } = world({ strategies: STRATEGIES() });
      manual(w);
      w.outlines[0]!.strategyVersionId = strategy;
      const c = course({ approvedStrategyVersionId: strategy });
      for (const { name, quote } of PAID_STAGES(strategy)) {
        await expect(assertFrozenDependenciesCurrent(tx, c, quote), `${name}/${strategy}`).resolves.toBeUndefined();
      }
    }
  });
  it("no bypass: the same script whose outlineVersionId resolves to no row is refused for slides, voice and video (OUTLINE_MISSING -> QUOTE_BASIS_SUPERSEDED)", async () => {
    const { w, tx } = world({ strategies: STRATEGIES() });
    manual(w);
    w.scripts[0]!.outlineVersionId = "unused-for-this-test";
    expect(await findStrategyBasisViolation(tx, course(), "S1")).toBe("OUTLINE_MISSING");
    for (const { name, quote } of PAID_STAGES(null)) {
      if (quote.stage === "script_edit") continue;
      expect((await refused(assertFrozenDependenciesCurrent(tx, course(), quote)))?.errorCode, name).toBe("QUOTE_BASIS_SUPERSEDED");
    }
  });
});
