import { describe, expect, it } from "vitest";
import { CodedHttpError } from "../src/middleware/errorHandler";
import { preflightDependentBasis, stagePreflightApplies } from "../src/modules/generation/preflightBasis";

/**
 * UX-3C.5A.4B.5.6 (F47 / D69). The preflight decision table, with an injected Course-locked runner (no database, no provider). The classification itself
 * (classifyDependentBasis) is covered by its own suites; here its VERDICT is stubbed and the mapping, the no-throw contract and the no-release-on-doubt rule are pinned.
 */
const job = { id: "j1", courseId: "c1", stage: "slides", quoteId: "q1", inputSnapshot: null, createdAt: new Date(0) } as never;
const owned = { id: "j1", status: "RUNNING" } as never;

/** A runner that executes the body against a stub tx whose ownership count and classification are scripted. */
function runner(opts: { owned?: boolean; verdictKind?: string; throws?: unknown }) {
  const log = { lockCalls: 0, classifyReads: 0 };
  const lockedTransaction = (async (_db: unknown, _w: string, _c: string, fn: (tx: unknown, course: unknown) => Promise<unknown>) => {
    log.lockCalls += 1;
    if (opts.throws) throw opts.throws;
    const tx = { generationJob: { count: async () => (opts.owned === false ? 0 : 1) } };
    // classifyDependentBasis is not stubbable here without mocks: emulate by short-circuiting through the body only for ownership.
    if (opts.owned === false) return fn(tx, {});
    return { kind: opts.verdictKind } as unknown;
  }) as never;
  return { lockedTransaction, log };
}

const holdLog = () => {
  const calls: { code: string }[] = [];
  const persistHold = (async (_db: unknown, _id: string, _where: unknown, hold: { code: string }) => {
    calls.push(hold);
    return "HELD";
  }) as never;
  return { persistHold, calls };
};

describe("B5.6 F47: preflight decision table", () => {
  it("applies only to script, slides, voice, video and (D74) script_edit", () => {
    for (const s of ["script", "slides", "voice", "video", "script_edit"]) expect(stagePreflightApplies(s)).toBe(true);
    for (const s of ["slide_plan", "research", "strategy", "outline", "brief_analysis"]) expect(stagePreflightApplies(s)).toBe(false);
  });

  it("a stage outside the set proceeds without taking any lock", async () => {
    const r = runner({});
    const out = await preflightDependentBasis({} as never, { ...(job as object), stage: "slide_plan" } as never, "w", owned, { lockedTransaction: r.lockedTransaction });
    expect(out.kind).toBe("PROCEED");
    expect(r.log.lockCalls).toBe(0);
  });

  it("CURRENT proceeds", async () => {
    const out = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction: runner({ verdictKind: "CURRENT" }).lockedTransaction });
    expect(out.kind).toBe("PROCEED");
  });

  it("SUPERSEDED and UNVERIFIABLE refuse with a fixed code (no hold, no provider)", async () => {
    const h = holdLog();
    const a = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction: runner({ verdictKind: "SUPERSEDED" }).lockedTransaction, persistHold: h.persistHold });
    const b = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction: runner({ verdictKind: "UNVERIFIABLE" }).lockedTransaction, persistHold: h.persistHold });
    expect(a.kind).toBe("REFUSE");
    expect((a as { code: string }).code).toBe("PREFLIGHT_BASIS_SUPERSEDED");
    expect(b.kind).toBe("REFUSE");
    expect((b as { code: string }).code).toBe("PREFLIGHT_BASIS_UNVERIFIABLE");
    expect(h.calls).toHaveLength(0);
  });

  /** Runs the REAL body (real classifier on a null snapshot = CORRUPT, no database read) against a stub tx whose hold write is scripted. */
  const executing = (write: () => Promise<{ count: number }>, writes: { data: { status?: string; errorCode?: string } }[]) =>
    (async (_db: unknown, _w: string, _c: string, fn: (tx: unknown, course: unknown) => Promise<unknown>) =>
      fn({ generationJob: { count: async () => 1, updateMany: async (a: { data: { status?: string; errorCode?: string } }) => { writes.push(a); return write(); } } }, { id: "c1", workspaceId: "w" })) as never;

  it("H17: CORRUPT evidence is HELD by a write INSIDE the Course-locked transaction (same transaction as the classification); the separate fenced writer is not used", async () => {
    const h = holdLog();
    const writes: { data: { status?: string; errorCode?: string } }[] = [];
    const out = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction: executing(async () => ({ count: 1 }), writes), persistHold: h.persistHold });
    expect(out).toEqual({ kind: "HELD", hold: "HELD" });
    expect(writes).toHaveLength(1);
    expect([writes[0]!.data.status, writes[0]!.data.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_SNAPSHOT_INVALID"]);
    expect(h.calls).toHaveLength(0);
  });

  it("H17: an AMBIGUOUS in-transaction hold (the transaction threw after the hold was decided) falls back to the fenced idempotent writer - never a release, never DEFERRED", async () => {
    const h = holdLog();
    const writes: { data: { status?: string; errorCode?: string } }[] = [];
    const out = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction: executing(async () => { throw new Error("lost commit acknowledgement"); }, writes), persistHold: h.persistHold });
    expect(out.kind).toBe("HELD");
    expect(h.calls.map((c) => c.code)).toEqual(["COMPLETION_SNAPSHOT_INVALID"]);
  });

  it("H17: a hold write that matches no owned row is OWNERSHIP_LOST (nothing held, nothing released)", async () => {
    const h = holdLog();
    const out = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction: executing(async () => ({ count: 0 }), []), persistHold: h.persistHold });
    expect(out.kind).toBe("OWNERSHIP_LOST");
    expect(h.calls).toHaveLength(0);
  });

  it("a lost ownership never executes and never holds", async () => {
    const h = holdLog();
    const out = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction: runner({ owned: false }).lockedTransaction, persistHold: h.persistHold });
    expect(out.kind).toBe("OWNERSHIP_LOST");
    expect(h.calls).toHaveLength(0);
  });

  it("any database / lock / unexpected failure is DEFERRED: it never throws, never releases, never holds", async () => {
    const h = holdLog();
    for (const err of [new Error("connection reset"), Object.assign(new Error("busy"), { errorCode: "INTAKE_BUSY" }), "boom"]) {
      const out = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction: runner({ throws: err }).lockedTransaction, persistHold: h.persistHold, retry: { sleep: async () => {} } });
      expect(out.kind).toBe("DEFERRED");
    }
    expect(h.calls).toHaveLength(0);
  });

  it("a CONFIRMED lock timeout (body never entered) is retried with bounded backoff, then proceeds; the provider is never involved", async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const lockedTransaction = (async () => {
      attempts += 1;
      if (attempts <= 2) throw new CodedHttpError(503, "INTAKE_BUSY", "busy");
      return { kind: "CURRENT" };
    }) as never;
    const out = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction, retry: { sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5 } });
    expect(out.kind).toBe("PROCEED");
    expect(attempts).toBe(3);
    expect(sleeps).toHaveLength(2);
  });

  it("a lock that never frees exhausts the SAME bounded budget (1 + 5 attempts) and is DEFERRED - never released, never held", async () => {
    let attempts = 0;
    const h = holdLog();
    const lockedTransaction = (async () => { attempts += 1; throw new CodedHttpError(503, "INTAKE_BUSY", "busy"); }) as never;
    const out = await preflightDependentBasis({} as never, job, "w", owned, { lockedTransaction, persistHold: h.persistHold, retry: { sleep: async () => {}, random: () => 0.5 } });
    expect(out.kind).toBe("DEFERRED");
    expect(attempts).toBe(6);
    expect(h.calls).toHaveLength(0);
  });
});
