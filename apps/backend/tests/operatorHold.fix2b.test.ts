import { describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";

vi.mock("../src/lib/prisma", () => ({ prisma: {} }));

import { HOLD_ERROR_MESSAGE, HOLD_REASON_CODES, OperatorHoldRequired, holdData, isOperationalCompletionFailure, persistHoldFenced } from "../src/modules/generation/operatorHold";
import { HELD_JOB_CONFLICT_CODE, assertNoHeldConflict, resolveHeldLessonId } from "../src/modules/generation/heldJobGuard";
import {
  OPERATOR_RESOLUTION_AUDIT_KIND,
  ResolutionUnauthorizedError,
  inspectHeldJob,
  issueHostAuthority,
  listHeldJobs,
  normalizeResolutionReason,
  resolveHeldJob,
} from "../src/modules/generation/operatorHoldResolution";
import { StageExecutionError } from "../src/providers/ai/types";
import { CodedHttpError } from "../src/middleware/errorHandler";
import { canonicalJson } from "../src/modules/lifecycle/originalEvidence";

// UX-3C.5A.4B.5.4-Fix2B. PREPARED, NOT RUN. Unit tests (in-memory stubs, no database, no provider) for: the hold write contract, the ambiguous-persistence protocol, the D43 conflicting-job guard,
// and the transactional operator resolution service. Real-PostgreSQL coverage (actual worker, recovery, locks, concurrency) is in operatorHold.fix2b.postgres.integration.test.ts.

type Row = Record<string, unknown> & { id: string };

describe("hold write contract (operatorHold.holdData)", () => {
  it("sets status, heldAt, the fixed reason and message, NULL completedAt, and only preserves usage when it is in hand; it never names a financial or result column", () => {
    const now = new Date("2026-12-14T00:00:00Z");
    const d = holdData({ code: HOLD_REASON_CODES.EVIDENCE_CORRUPT, usage: { inputTokens: 5 } }, now) as Record<string, unknown>;
    expect(d).toEqual({ status: "OPERATOR_HOLD", heldAt: now, completedAt: null, errorCode: "COMPLETION_SNAPSHOT_INVALID", errorMessage: HOLD_ERROR_MESSAGE, usageMetadataJson: { inputTokens: 5 } });
    const noUsage = holdData({ code: HOLD_REASON_CODES.EVIDENCE_UNCONFIRMED }, now) as Record<string, unknown>;
    expect("usageMetadataJson" in noUsage).toBe(false);
    for (const forbidden of ["actualCreditsUsed", "targetId", "targetType", "lockedBy", "claimedAt", "startedAt", "quoteId", "idempotencyKey"]) expect(forbidden in d).toBe(false);
  });
  it("the reason codes are the two fixed machine-readable values", () => {
    expect(HOLD_REASON_CODES).toEqual({ EVIDENCE_CORRUPT: "COMPLETION_SNAPSHOT_INVALID", EVIDENCE_UNCONFIRMED: "COMPLETION_EVIDENCE_UNCONFIRMED" });
  });
  it("canonicalJson ignores key order and distinguishes values", () => {
    expect(canonicalJson({ a: 1, b: { c: [1, 2], d: null } })).toBe(canonicalJson({ b: { d: null, c: [1, 2] }, a: 1 }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
    expect(canonicalJson({ a: undefined, b: 1 })).toBe(canonicalJson({ b: 1 }));
  });
});

describe("ambiguous hold persistence (persistHoldFenced): ordinary failure settlement is never an outcome", () => {
  const hold = { code: HOLD_REASON_CODES.EVIDENCE_CORRUPT } as const;
  const fence = { id: "J1", status: "RUNNING" };
  function db(script: ("OK" | "ZERO_HELD" | "ZERO_OTHER" | "THROW")[]) {
    const calls: string[] = [];
    let i = 0;
    const client = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const step = script[Math.min(i, script.length - 1)]!;
        i += 1;
        if (step === "THROW") {
          calls.push("throw");
          throw new Error("connection terminated");
        }
        const tx = {
          generationJob: {
            updateMany: async () => {
              calls.push("updateMany");
              return { count: step === "OK" ? 1 : 0 };
            },
            findUnique: async () => {
              calls.push("findUnique");
              return { status: step === "ZERO_HELD" ? "OPERATOR_HOLD" : "FAILED" };
            },
          },
        };
        return fn(tx);
      },
    } as unknown as Pick<PrismaClient, "$transaction">;
    return { client, calls };
  }
  const deps = { sleep: async () => undefined, delaysMs: [1, 1, 1] as const };

  it("a fenced write that matches the still-running job makes the hold durable", async () => {
    const x = db(["OK"]);
    expect(await persistHoldFenced(x.client, "J1", fence, hold, deps)).toBe("HELD");
    expect(x.calls).toEqual(["updateMany"]);
  });
  it("LOST ACKNOWLEDGEMENT: the first attempt's commit is unknown (error); the next attempt matches nothing and READS OPERATOR_HOLD -> HELD (never a blind second write)", async () => {
    const x = db(["THROW", "ZERO_HELD"]);
    expect(await persistHoldFenced(x.client, "J1", fence, hold, deps)).toBe("HELD");
    expect(x.calls).toEqual(["throw", "updateMany", "findUnique"]);
  });
  it("ROLLBACK then success: the retry applies the fenced write", async () => {
    const x = db(["THROW", "THROW", "OK"]);
    expect(await persistHoldFenced(x.client, "J1", fence, hold, deps)).toBe("HELD");
  });
  it("OWNERSHIP LOSS: the fence matches nothing and the job is not held (recovery / cancellation / another claim) -> OWNERSHIP_LOST, no mutation", async () => {
    const x = db(["ZERO_OTHER"]);
    expect(await persistHoldFenced(x.client, "J1", fence, hold, deps)).toBe("OWNERSHIP_LOST");
    expect(x.calls).toEqual(["updateMany", "findUnique"]);
  });
  it("DATABASE OUTAGE / RETRY EXHAUSTION: bounded attempts (delays + 1) then UNPERSISTED; nothing else is attempted and no error escapes", async () => {
    const x = db(["THROW"]);
    expect(await persistHoldFenced(x.client, "J1", fence, hold, deps)).toBe("UNPERSISTED");
    expect(x.calls).toEqual(["throw", "throw", "throw", "throw"]);
  });
  it("the budget is bounded in time by its delay list (default well under the 600 s recovery timeout)", async () => {
    const { defaultHoldPersistDeps } = await import("../src/modules/generation/operatorHold");
    expect(defaultHoldPersistDeps().delaysMs.reduce((a, b) => a + b, 0)).toBeLessThan(10_000);
  });
});

describe("D43 conflicting paid-job guard (heldJobGuard)", () => {
  function world() {
    const w = {
      held: [] as Row[],
      lessons: [{ id: "L1", courseId: "C1" }, { id: "L2", courseId: "C1" }, { id: "LX", courseId: "C9" }] as Row[],
      scripts: [{ id: "S1", courseId: "C1", lessonId: "L1" }] as Row[],
      decks: [{ id: "D1", courseId: "C1", lessonId: "L1" }] as Row[],
    };
    const byId = (rows: Row[]) => ({ findUnique: async (a: { where: { id: string } }) => rows.find((r) => r.id === a.where.id) ?? null });
    const tx = {
      generationJob: { findMany: async (a: { where: { courseId: string; stage: string; status: string } }) => w.held.filter((j) => j.courseId === a.where.courseId && j.stage === a.where.stage && j.status === a.where.status) },
      lesson: byId(w.lessons),
      scriptVersion: byId(w.scripts),
      slideDeckVersion: byId(w.decks),
    } as unknown as Prisma.TransactionClient;
    return { w, tx };
  }
  const heldJob = (stage: string, stageInput: Record<string, unknown>) => ({ id: `H-${stage}`, courseId: "C1", stage, status: "OPERATOR_HOLD", inputSnapshot: { stageInput } });
  const conflict = (p: Promise<void>) => p.then(() => null, (e: { statusCode?: number; errorCode?: string }) => e);

  it("same lesson and stage is refused with the stable code; an unrelated lesson and an independent stage are allowed; no hold means no restriction", async () => {
    const { w, tx } = world();
    expect(await conflict(assertNoHeldConflict(tx, "C1", "script", { lessonId: "L1" }))).toBeNull();
    w.held.push(heldJob("script", { lessonId: "L1", moduleId: "M1" }));
    const e = (await conflict(assertNoHeldConflict(tx, "C1", "script", { lessonId: "L1" })))!;
    expect(e.errorCode).toBe(HELD_JOB_CONFLICT_CODE);
    expect(e.statusCode ?? 409).toBe(409);
    expect(await conflict(assertNoHeldConflict(tx, "C1", "script", { lessonId: "L2" }))).toBeNull(); // unrelated lesson
    expect(await conflict(assertNoHeldConflict(tx, "C1", "slides", { lessonId: "L1" }))).toBeNull(); // independent stage
    expect(await conflict(assertNoHeldConflict(tx, "C2", "script", { lessonId: "L1" }))).toBeNull(); // another course
    expect(await conflict(assertNoHeldConflict(tx, "C1", "script_edit", { lessonId: "L1" }))).toBeNull(); // a held `script` does not block the independent script_edit stage (D74: script_edit is now scoped on its OWN holds)
  });
  it("slides / voice / video resolve the held lesson from the PERSISTED script / deck row, not from the possibly corrupt snapshot", async () => {
    const { w, tx } = world();
    w.held.push(heldJob("slides", { lessonId: "L1", scriptVersionId: "S1" }));
    expect(await resolveHeldLessonId(tx, w.held[0] as never)).toBe("L1");
    expect((await conflict(assertNoHeldConflict(tx, "C1", "slides", { lessonId: "L1" })))?.errorCode).toBe(HELD_JOB_CONFLICT_CODE);
    expect(await conflict(assertNoHeldConflict(tx, "C1", "slides", { lessonId: "L2" }))).toBeNull();
    const v = world();
    v.w.held.push(heldJob("video", { lessonId: "L1", deckVersionId: "D1", audioVersionId: "A1" }));
    expect(await resolveHeldLessonId(v.tx, v.w.held[0] as never)).toBe("L1");
  });
  it("CONSERVATIVE FALLBACK: a snapshot lesson that contradicts the persisted row, or no establishable lesson, blocks the whole stage in the course (and only that)", async () => {
    const a = world();
    a.w.held.push(heldJob("slides", { lessonId: "L2", scriptVersionId: "S1" })); // snapshot says L2, the script row says L1
    expect(await resolveHeldLessonId(a.tx, a.w.held[0] as never)).toBeNull();
    expect((await conflict(assertNoHeldConflict(a.tx, "C1", "slides", { lessonId: "L2" })))?.errorCode).toBe(HELD_JOB_CONFLICT_CODE);
    expect((await conflict(assertNoHeldConflict(a.tx, "C1", "slides", { lessonId: "L1" })))?.errorCode).toBe(HELD_JOB_CONFLICT_CODE);
    expect(await conflict(assertNoHeldConflict(a.tx, "C1", "voice", { lessonId: "L1" }))).toBeNull(); // independent stage unaffected
    const b = world();
    b.w.held.push(heldJob("script", {})); // no lesson at all
    expect((await conflict(assertNoHeldConflict(b.tx, "C1", "script", { lessonId: "L2" })))?.errorCode).toBe(HELD_JOB_CONFLICT_CODE);
    const c = world();
    c.w.held.push(heldJob("script", { lessonId: "LX" })); // lesson of another course: not trustworthy
    expect(await resolveHeldLessonId(c.tx, c.w.held[0] as never)).toBeNull();
  });
  it("D74 script_edit: the held lesson is resolved from the PERSISTED base ScriptVersion; same Lesson refused, unrelated Lesson and independent stages allowed", async () => {
    const { w, tx } = world();
    w.held.push(heldJob("script_edit", { lessonId: "L1", baseScriptVersionId: "S1", selection: {} }));
    expect(await resolveHeldLessonId(tx, w.held[0] as never)).toBe("L1");
    expect((await conflict(assertNoHeldConflict(tx, "C1", "script_edit", { lessonId: "L1" })))?.errorCode).toBe(HELD_JOB_CONFLICT_CODE);
    expect(await conflict(assertNoHeldConflict(tx, "C1", "script_edit", { lessonId: "L2" }))).toBeNull(); // unrelated Lesson
    expect(await conflict(assertNoHeldConflict(tx, "C1", "script", { lessonId: "L1" }))).toBeNull(); // independent stages
    expect(await conflict(assertNoHeldConflict(tx, "C1", "slides", { lessonId: "L1" }))).toBeNull();
    expect(await conflict(assertNoHeldConflict(tx, "C2", "script_edit", { lessonId: "L1" }))).toBeNull(); // another course
  });
  it("D74 script_edit CONTRADICTORY or MALFORMED identity is never a trusted scope: course-wide same-stage protection (and only that)", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["snapshot lesson contradicts the base row's lesson", { lessonId: "L2", baseScriptVersionId: "S1" }],
      ["no frozen lessonId although the base row exists", { baseScriptVersionId: "S1" }],
      ["no frozen baseScriptVersionId", { lessonId: "L1" }],
      ["base row does not exist", { lessonId: "L1", baseScriptVersionId: "S404" }],
      ["base row belongs to another course", { lessonId: "L1", baseScriptVersionId: "SX" }],
      ["empty identifiers", { lessonId: "", baseScriptVersionId: "" }],
      ["non-string identifiers", { lessonId: 5, baseScriptVersionId: { id: "S1" } }],
    ];
    for (const [name, input] of cases) {
      const { w, tx } = world();
      w.scripts.push({ id: "SX", courseId: "C9", lessonId: "L1" });
      w.held.push(heldJob("script_edit", input));
      expect(await resolveHeldLessonId(tx, w.held[0] as never), name).toBeNull();
      expect((await conflict(assertNoHeldConflict(tx, "C1", "script_edit", { lessonId: "L1" })))?.errorCode, name).toBe(HELD_JOB_CONFLICT_CODE);
      expect((await conflict(assertNoHeldConflict(tx, "C1", "script_edit", { lessonId: "L2" })))?.errorCode, name).toBe(HELD_JOB_CONFLICT_CODE); // even an "unrelated" Lesson
      expect(await conflict(assertNoHeldConflict(tx, "C1", "script", { lessonId: "L2" })), name).toBeNull(); // independent stage unaffected
    }
    const none = world();
    none.w.held.push(heldJob("script_edit", {}));
    expect((await conflict(assertNoHeldConflict(none.tx, "C1", "script_edit", {})))?.errorCode).toBe(HELD_JOB_CONFLICT_CODE); // a request carrying no Lesson
  });
  it("a request that carries no lesson while a hold exists is refused (the scope cannot be shown disjoint)", async () => {
    const { w, tx } = world();
    w.held.push(heldJob("script", { lessonId: "L1" }));
    expect((await conflict(assertNoHeldConflict(tx, "C1", "script", {})))?.errorCode).toBe(HELD_JOB_CONFLICT_CODE);
  });
});

describe("operator resolution service (operatorHoldResolution)", () => {
  function world() {
    const w = {
      jobs: [{ id: "J1", courseId: "C1", stage: "script", quoteId: "Q1", status: "OPERATOR_HOLD", heldAt: new Date("2026-12-14T00:00:00Z"), completedAt: null, errorCode: "COMPLETION_SNAPSHOT_INVALID", lockedBy: "worker-1" }] as Row[],
      quotes: [{ id: "Q1", courseId: "C1", workspaceId: "W1", stage: "script", estimatedCredits: 100 }] as Row[],
      courses: [{ id: "C1", workspaceId: "W1" }] as Row[],
      ledger: [{ id: "E1", workspaceId: "W1", type: "RESERVE", amount: 100, jobId: "J1", quoteId: "Q1", metadataJson: null }] as Row[],
      balance: { workspaceId: "W1", availableCredits: 900, reservedCredits: 100 },
      txCount: 0,
    };
    const matches = (r: Row, where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => r[k] === v);
    const makeClient = () => ({
      generationJob: {
        findMany: async (a: { where: Record<string, unknown> }) => w.jobs.filter((r) => matches(r, a.where)),
        findUnique: async (a: { where: { id: string } }) => w.jobs.find((r) => r.id === a.where.id) ?? null,
        findUniqueOrThrow: async (a: { where: { id: string } }) => w.jobs.find((r) => r.id === a.where.id)!,
        updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const hit = w.jobs.filter((r) => matches(r, a.where));
          hit.forEach((r) => Object.assign(r, a.data));
          return { count: hit.length };
        },
      },
      generationQuote: { findUnique: async (a: { where: { id: string } }) => w.quotes.find((r) => r.id === a.where.id) ?? null },
      course: { findUnique: async (a: { where: { id: string } }) => w.courses.find((r) => r.id === a.where.id) ?? null },
      creditLedgerEntry: {
        findMany: async (a: { where: Record<string, unknown> }) => w.ledger.filter((r) => matches(r, a.where)),
        create: async (a: { data: Record<string, unknown> }) => {
          const row = { id: `E${w.ledger.length + 1}`, ...a.data } as Row;
          w.ledger.push(row);
          return row;
        },
      },
      workspaceCreditBalance: {
        updateMany: async (a: { where: { workspaceId: string; reservedCredits: { gte: number } }; data: { availableCredits: { increment: number }; reservedCredits: { decrement: number } } }) => {
          if (w.balance.workspaceId !== a.where.workspaceId || w.balance.reservedCredits < a.where.reservedCredits.gte) return { count: 0 };
          w.balance.availableCredits += a.data.availableCredits.increment;
          w.balance.reservedCredits -= a.data.reservedCredits.decrement;
          return { count: 1 };
        },
      },
    });
    const client = {
      ...makeClient(),
      // all-or-nothing: a throw restores every table (the rollback the real transaction provides)
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const saved = JSON.stringify({ jobs: w.jobs, ledger: w.ledger, balance: w.balance });
        const dates = w.jobs.map((j) => j.heldAt);
        w.txCount += 1;
        try {
          return await fn(makeClient());
        } catch (e) {
          const s = JSON.parse(saved);
          w.jobs.splice(0, w.jobs.length, ...s.jobs.map((j: Row, i: number) => ({ ...j, heldAt: dates[i] })));
          w.ledger.splice(0, w.ledger.length, ...s.ledger);
          Object.assign(w.balance, s.balance);
          throw e;
        }
      },
    } as unknown as PrismaClient;
    return { w, client };
  }
  const auth = () => issueHostAuthority({ operatorRef: "ops.alice", hostUser: "svc", hostName: "host-1" });
  const REASON = "Verified duplicate acceptance; releasing the reservation.";
  const money = (w: ReturnType<typeof world>["w"]) => ({ ledger: w.ledger.length, balance: { ...w.balance } });

  it("SUCCESS: exactly one full RELEASE, no CHARGE, balance moved once, job FAILED_VALIDATION with completedAt set, heldAt and the hold reason retained", async () => {
    const { w, client } = world();
    const r = await resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: auth(), dryRun: false });
    expect(r).toEqual({ kind: "RESOLVED", jobId: "J1", releasedAmount: 100 });
    expect(w.ledger.filter((e) => e.type === "RELEASE")).toHaveLength(1);
    expect(w.ledger.filter((e) => e.type === "CHARGE")).toHaveLength(0);
    expect(w.ledger.find((e) => e.type === "RELEASE")!.amount).toBe(100);
    expect(w.balance).toEqual({ workspaceId: "W1", availableCredits: 1000, reservedCredits: 0 });
    const job = w.jobs[0]!;
    expect(job.status).toBe("FAILED_VALIDATION");
    expect(job.completedAt).toBeInstanceOf(Date);
    expect(job.heldAt).toEqual(new Date("2026-12-14T00:00:00Z"));
    expect(job.errorCode).toBe("COMPLETION_SNAPSHOT_INVALID");
    expect(job.lockedBy).toBe("worker-1");
  });
  it("AUDIT: the RELEASE entry identifies the operator, host, reason, hold reason, hold time and resolution time", async () => {
    const { w, client } = world();
    await resolveHeldJob(client, { jobId: "J1", reason: `  ${REASON}  `, authority: auth(), dryRun: false });
    const meta = w.ledger.find((e) => e.type === "RELEASE")!.metadataJson as Record<string, unknown>;
    expect(meta).toMatchObject({ kind: OPERATOR_RESOLUTION_AUDIT_KIND, outcome: "FULL_RELEASE_NO_CHARGE", operator: "ops.alice", boundary: "HOST_CLI", hostUser: "svc", hostName: "host-1", reason: REASON, holdReason: "COMPLETION_SNAPSHOT_INVALID", heldAt: "2026-12-14T00:00:00.000Z" });
    expect(typeof meta.resolvedAt).toBe("string");
  });
  it("DRY RUN: validates and reports the releasable amount; writes nothing (no transaction, no ledger, no balance, no status)", async () => {
    const { w, client } = world();
    const before = JSON.stringify(w);
    expect(await resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: auth(), dryRun: true })).toEqual({ kind: "DRY_RUN_OK", jobId: "J1", releasableAmount: 100 });
    expect(JSON.stringify(w)).toBe(before);
    expect(w.txCount).toBe(0);
  });
  it("UNAUTHORIZED: no authority object, a forged object, an operator-name string, or an invalid reason is refused before anything is read or written", async () => {
    const { w, client } = world();
    const before = JSON.stringify(w);
    for (const authority of [undefined, null, "ops.alice", { operatorRef: "ops.alice", hostUser: "x", hostName: "y", boundary: "HOST_CLI" }]) {
      await expect(resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: authority as never, dryRun: false })).rejects.toBeInstanceOf(ResolutionUnauthorizedError);
    }
    await expect(resolveHeldJob(client, { jobId: "J1", reason: "short", authority: auth(), dryRun: false })).rejects.toBeInstanceOf(ResolutionUnauthorizedError);
    expect(() => issueHostAuthority({ operatorRef: "", hostUser: "x", hostName: "y" })).toThrow(ResolutionUnauthorizedError);
    expect(JSON.stringify(w)).toBe(before);
    expect(w.txCount).toBe(0);
  });
  it("reason normalisation: bounded printable text only", () => {
    expect(normalizeResolutionReason("  two   spaces  between words ")).toBe("two spaces between words");
    for (const bad of [undefined, 5, "", "1234567", "x".repeat(501), "line\u0000break here ok"]) expect(() => normalizeResolutionReason(bad)).toThrow(ResolutionUnauthorizedError);
  });
  it("INCONSISTENT EVIDENCE is refused with a fixed reason, the transaction is rolled back and the job stays HELD with every money row untouched", async () => {
    const cases: [string, (w: ReturnType<typeof world>["w"]) => void, string][] = [
      ["no reservation entry", (w) => { w.ledger.length = 0; }, "LEDGER_RESERVE_MISSING"],
      ["a prior settlement", (w) => { w.ledger.push({ id: "E2", workspaceId: "W1", type: "CHARGE", amount: 10, jobId: "J1", quoteId: "Q1", metadataJson: null }); }, "LEDGER_NOT_EXACT"],
      ["duplicate reservation", (w) => { w.ledger.push({ id: "E2", workspaceId: "W1", type: "RESERVE", amount: 100, jobId: "J1", quoteId: "Q1", metadataJson: null }); }, "LEDGER_NOT_EXACT"],
      ["amount differs from the quote", (w) => { w.ledger[0]!.amount = 90; }, "LEDGER_RESERVE_MISMATCH"],
      ["wrong workspace on the entry", (w) => { w.ledger[0]!.workspaceId = "W9"; }, "LEDGER_RESERVE_MISMATCH"],
      ["quote of another course", (w) => { w.quotes[0]!.courseId = "C9"; }, "IDENTITY_MISMATCH"],
      ["quote of another workspace than the course", (w) => { w.courses[0]!.workspaceId = "W9"; }, "IDENTITY_MISMATCH"],
      ["quote missing", (w) => { w.quotes.length = 0; }, "QUOTE_MISSING"],
      ["reserved balance does not hold the reservation", (w) => { w.balance.reservedCredits = 40; }, "BALANCE_INCONSISTENT"],
    ];
    for (const [label, mutate, reason] of cases) {
      const { w, client } = world();
      mutate(w);
      const before = { money: money(w), job: { ...w.jobs[0]! } };
      const r = await resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: auth(), dryRun: false });
      expect(r, label).toEqual({ kind: "REFUSED", jobId: "J1", reason });
      expect(money(w), label).toEqual(before.money);
      expect(w.jobs[0]!.status, label).toBe("OPERATOR_HOLD");
      expect(w.jobs[0]!.completedAt, label).toBeNull();
    }
  });
  it("REPEATED resolution (and the retry after a lost commit acknowledgement) releases nothing a second time and reports that an operator resolution already exists", async () => {
    const { w, client } = world();
    await resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: auth(), dryRun: false });
    const after = money(w);
    const again = await resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: auth(), dryRun: false });
    expect(again).toEqual({ kind: "NOT_HELD", jobId: "J1", status: "FAILED_VALIDATION", alreadyResolvedByOperator: true });
    expect(money(w)).toEqual(after);
    expect(w.ledger.filter((e) => e.type === "RELEASE")).toHaveLength(1);
  });
  it("a job that was never held (or does not exist) is NOT_HELD with no mutation", async () => {
    const { w, client } = world();
    w.jobs[0]!.status = "RUNNING";
    const before = JSON.stringify(w);
    expect(await resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: auth(), dryRun: false })).toEqual({ kind: "NOT_HELD", jobId: "J1", status: "RUNNING", alreadyResolvedByOperator: false });
    expect(await resolveHeldJob(client, { jobId: "nope", reason: REASON, authority: auth(), dryRun: false })).toEqual({ kind: "NOT_HELD", jobId: "nope", status: null, alreadyResolvedByOperator: false });
    expect(JSON.stringify(w)).toBe(before.replace(/"txCount":\d+/, `"txCount":${w.txCount}`));
  });
  it("CONCURRENT resolution: of two simultaneous calls, the fence lets exactly one release (the second finds the job no longer held)", async () => {
    const { w, client } = world();
    const [a, b] = await Promise.all([
      resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: auth(), dryRun: false }),
      resolveHeldJob(client, { jobId: "J1", reason: REASON, authority: auth(), dryRun: false }),
    ]);
    expect([a.kind, b.kind].sort()).toEqual(["NOT_HELD", "RESOLVED"]);
    expect(w.ledger.filter((e) => e.type === "RELEASE")).toHaveLength(1);
    expect(w.balance.reservedCredits).toBe(0);
    expect(w.balance.availableCredits).toBe(1000);
  });
  it("list and inspect expose fixed fields only (never a snapshot, usage metadata or payload) and inspect reports the same validation a resolution would run", async () => {
    const { w, client } = world();
    w.jobs[0]!.inputSnapshot = { stageInput: { secret: "customer content" } };
    w.jobs[0]!.usageMetadataJson = { prompt: "customer content" };
    const rows = await listHeldJobs(client);
    expect(rows).toEqual([{ jobId: "J1", courseId: "C1", stage: "script", status: "OPERATOR_HOLD", heldAt: new Date("2026-12-14T00:00:00Z"), holdReason: "COMPLETION_SNAPSHOT_INVALID", reservedAmount: 100 }]);
    const ins = await inspectHeldJob(client, "J1");
    expect(JSON.stringify(ins)).not.toContain("customer content");
    expect(ins.validation).toEqual({ ok: true, releasableAmount: 100 });
    w.ledger.length = 0;
    expect((await inspectHeldJob(client, "J1")).validation).toEqual({ ok: false, reason: "LEDGER_RESERVE_MISSING" });
  });
});

describe("Fix2C / F57: operational completion failures are never turned into an ordinary release", () => {
  const known = (code: string) => new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "5.22.0" });
  it("connection, pool, transaction, serialization, raw-statement (lock timeout) and retry-exhausted INTAKE_BUSY errors are operational", () => {
    for (const code of ["P1001", "P1017", "P2010", "P2024", "P2028", "P2034"]) expect(isOperationalCompletionFailure(known(code)), code).toBe(true);
    expect(isOperationalCompletionFailure(new Prisma.PrismaClientInitializationError("x", "5.22.0"))).toBe(true);
    expect(isOperationalCompletionFailure(new Prisma.PrismaClientUnknownRequestError("x", { clientVersion: "5.22.0" }))).toBe(true);
    expect(isOperationalCompletionFailure(new CodedHttpError(503, "INTAKE_BUSY", "busy"))).toBe(true);
  });
  it("typed domain refusals, hold requests, deterministic data errors and plain errors keep their established handling", () => {
    expect(isOperationalCompletionFailure(new StageExecutionError("FAILED_VALIDATION", "COMPLETION_BASIS_UNVERIFIABLE", "m"))).toBe(false);
    expect(isOperationalCompletionFailure(new OperatorHoldRequired(HOLD_REASON_CODES.EVIDENCE_CORRUPT, "R"))).toBe(false);
    expect(isOperationalCompletionFailure(known("P2002"))).toBe(false);
    expect(isOperationalCompletionFailure(new CodedHttpError(409, "OTHER", "m"))).toBe(false);
    expect(isOperationalCompletionFailure(new Error("boom"))).toBe(false);
    expect(isOperationalCompletionFailure("x")).toBe(false);
  });
});
