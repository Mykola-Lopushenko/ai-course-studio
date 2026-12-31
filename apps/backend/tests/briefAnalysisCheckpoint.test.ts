import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BriefAnalysisResultCheckpoint as Row } from "@prisma/client";
import {
  BRIEF_ANALYSIS_STAGE,
  CHECKPOINT_SCHEMA_VERSION,
  CHECKPOINT_TRANSACTION_OPTIONS,
  APPLICATION_MAX_PUBLISH_ATTEMPTS_PER_EPISODE,
  APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS,
  DB_PUBLISH_ATTEMPTS_CEILING,
  DB_USAGE_MAX_BYTES,
  RECOVERY_DEADLINE_HOURS,
  RECOVERY_LEASE_SECONDS,
  RECOVERY_MAX_BACKOFF_MINUTES,
  USAGE_NOT_STORABLE_CODE,
  UNSTORABLE_USAGE_KEY,
  unstorableUsageSentinel,
  isUnstorableUsageSentinel,
  CheckpointCanonicalizationError,
  DB_RESULT_MAX_BYTES,
  MAX_RESOLUTION_ATTEMPTS,
  RESULT_MAX_CANONICAL_BYTES,
  USAGE_MAX_CANONICAL_BYTES,
  canonicalSerialize,
  classifyCheckpointOutcome,
  classifyDbError,
  computeInputSnapshotSha256,
  computeResultSha256,
  assessUsageEvidence,
  requirePublicationEligibility,
  loadValidatedBriefAnalysisCheckpoint,
  persistBriefAnalysisCheckpoint,
  toSanitizedCheckpointDiagnostic,
  validateActualCreditsUsed,
  validateBriefAnalysisResult,
  validateCheckpointRow,
  validateUsageMetadata,
  type BriefAnalysisCheckpointInput,
  type CheckpointDb,
  type CheckpointOutcome,
} from "../src/modules/generation/briefAnalysisCheckpoint";

/**
 * UX-3C.5A.4A.P2.1. Unit / service tests of the Brief-analysis checkpoint foundation (offline: no database, no provider, no network).
 *
 * The fake below models ONLY what this module is allowed to touch: the job-row lock query, `set_config`, and checkpoint findUnique/create, with real
 * commit / rollback semantics and scripted failure points. Every other transaction member is a FORBIDDEN Proxy trap, so any financial, job-status, Brief or
 * provider access made by the module throws and is recorded. This fake does NOT prove PostgreSQL row-lock behavior - the opt-in PostgreSQL suite does.
 */

const SECRET = "SECRET-SUMMARY-XYZ-do-not-log";
const BT = String.fromCharCode(96);
const OUTPUT = {
  recommendations: [{ key: "r1", kind: "missing_information", summary: SECRET, suggestedValueJson: { a: 1, b: [1, 2, { c: null }] } }],
  clarificationQuestions: [{ question: "Who is the audience?", reasonContext: "needed" }],
};
// COMPLETE usage evidence under the P2-D1 contract: model + all four counts present as non-negative integers (cache counts are 0, never null).
const USAGE = { model: "claude-test", inputTokens: 120, outputTokens: 45, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
const CLAIMED_AT = new Date("2026-12-09T10:00:00.000Z");
const SNAPSHOT = { stageInput: { basisBriefVersionId: "basis-1" }, estimatedCredits: 3 };
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface Job { id: string; stage: string; status: string; lockedBy: string | null; claimedAt: Date | null; inputSnapshot: unknown }
const JOB: Job = { id: "job-1", stage: "brief_analysis", status: "RUNNING", lockedBy: "worker-A:ep1", claimedAt: CLAIMED_AT, inputSnapshot: SNAPSHOT };
const TOKEN = { jobId: "job-1", lockedBy: "worker-A:ep1", claimedAt: CLAIMED_AT };
const INPUT = (over: Partial<BriefAnalysisCheckpointInput> = {}): BriefAnalysisCheckpointInput => ({ token: { ...TOKEN }, output: clone(OUTPUT), actualCreditsUsed: 7, usageMetadata: clone(USAGE), ...over });

function validRow(over: Partial<Row> = {}): Row {
  const inputSha = computeInputSnapshotSha256(SNAPSHOT);
  const resultSha = computeResultSha256({ jobId: "job-1", inputSnapshotSha256: inputSha, result: OUTPUT as never, actualCreditsUsed: 7, usageMetadata: USAGE });
  const now = new Date("2026-12-09T10:00:05.000Z");
  return {
    id: "cp-1", jobId: "job-1", schemaVersion: 1, state: "PENDING_PUBLICATION", resultJson: clone(OUTPUT) as never, actualCreditsUsed: 7, usageMetadataJson: clone(USAGE) as never,
    inputSnapshotSha256: inputSha, resultSha256: resultSha, publishAttempts: 0, nextPublishAt: null, lastErrorCode: null, createdAt: now, updatedAt: now, publishedAt: null,
    abandonedAt: null, payloadPurgedAt: null, ...over,
  } as Row;
}

type Behavior = "ok" | "commitThenThrow" | "rollbackThenThrow" | "lockTimeoutInside" | "unknownInside" | "unreachable" | "connectionInside" | "constraintResult" | "constraintUsage" | "constraintForeign" | "arbitraryMessageInside" | "engineConstraintResult";
/** PrismaClientInitializationError: the Prisma code is in `errorCode`, NOT `code` (library.d.ts:2314). */
function initErr(errorCode: string): Error {
  return Object.assign(new Error(`${SECRET} cannot reach server`), { name: "PrismaClientInitializationError", errorCode });
}
/**
 * The Prisma 5.22.0 model create() failure shape CONFIRMED at runtime (R3): PrismaClientUnknownRequestError, no `code`, no `meta`; the message carries the engine's
 * Debug rendering. Only the fragments `code: "23514"` and `check constraint \"<name>\"` (escaped quotes) were observed verbatim; the surrounding layout here is a
 * reconstruction. The failing-row echo (`detail: Some(...)`) deliberately contains the SECRET and misleading classification text.
 */
function engineErr(sqlstate: string, constraint: string | null, opts: { name?: string; head?: string; rowEcho?: string } = {}): Error {
  const q = String.fromCharCode(92) + '"'; // backslash + double quote
  const message = constraint === null ? `database rejected the statement` : `new row for relation ${q}BriefAnalysisResultCheckpoint${q} violates check constraint ${q}${constraint}${q}`;
  const text =
    `${opts.head ?? ""}\nInvalid ${BT}prisma.briefAnalysisResultCheckpoint.create()${BT} invocation in\n/x/briefAnalysisCheckpoint.ts:1:1\n\n\nError occurred during query execution:\n` +
    `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlstate}", message: "${message}", severity: "ERROR", ` +
    `detail: Some("Failing row contains (${SECRET} ${opts.rowEcho ?? ""})"), column: None, hint: None }), transient: false })`;
  return Object.assign(new Error(text), { name: opts.name ?? "PrismaClientUnknownRequestError" });
}
/** A failed Prisma statement that carries the SQLSTATE in the message ("Code: `XXXXX`") and no meta (repo fallback shape), optionally naming a constraint. */
function messageErr(sqlstate: string, name = "PrismaClientUnknownRequestError", constraint?: string): Error {
  return Object.assign(new Error(`Invalid invocation ${SECRET}. Code: \`${sqlstate}\`. Message: \`violates check constraint "${constraint ?? "x"}"\``), { name });
}
function dbErr(name: string, code: string, sqlstate?: string): Error {
  return Object.assign(new Error(`${SECRET} raw driver text`), { name, code, meta: sqlstate ? { code: sqlstate } : undefined });
}

function makeFake(o: { jobs?: Job[]; checkpoints?: Row[]; behaviors?: Behavior[]; beforeTx?: (n: number, jobs: Map<string, Job>) => void } = {}) {
  const jobs = new Map((o.jobs ?? [JOB]).map((j) => [j.id, { ...j }]));
  let cps = new Map((o.checkpoints ?? []).map((r) => [r.jobId, clone(r) as Row]));
  const behaviors = [...(o.behaviors ?? [])];
  const log: string[] = [];
  const txOptions: unknown[] = [];
  const forbidden: string[] = [];
  let seq = 0;
  let txCount = 0;
  let current: Behavior = "ok";
  const makeTx = () =>
    new Proxy(
      {
        $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes("set_config")) { log.push("set_config"); return [{ set_config: "x" }]; }
          if (sql.includes('FROM "GenerationJob"') && sql.includes("FOR UPDATE")) {
            log.push("job.lock");
            if (values.length !== 1) throw new Error("the job lock must be parameterized with exactly the job id");
            if (current === "lockTimeoutInside") throw dbErr("PrismaClientKnownRequestError", "P2010", "55P03");
            if (current === "unknownInside") throw dbErr("PrismaClientUnknownRequestError", "P9999");
            if (current === "connectionInside") throw initErr("P1017");
            // A NON-Prisma error whose message merely contains SQLSTATE-like and constraint-like text (V1-D4): must never qualify as a database error.
            if (current === "arbitraryMessageInside") throw new Error(`${SECRET} Code: ${BT}40001${BT} violates check constraint "BriefAnalysisResultCheckpoint_result_payload"`);
            const j = jobs.get(String(values[0]));
            return j ? [{ ...j }] : [];
          }
          throw new Error("UNEXPECTED_RAW_SQL");
        },
        briefAnalysisResultCheckpoint: {
          findUnique: async (a: { where: { jobId: string } }) => { log.push("cp.find"); const r = cps.get(a.where.jobId); return r ? clone(r) : null; },
          create: async (a: { data: Record<string, unknown> }) => {
            log.push("cp.create");
            if (current === "constraintResult") throw messageErr("23514", "PrismaClientUnknownRequestError", "BriefAnalysisResultCheckpoint_result_payload");
            if (current === "constraintUsage") throw messageErr("23514", "PrismaClientUnknownRequestError", "BriefAnalysisResultCheckpoint_usage_payload");
            if (current === "engineConstraintResult") throw engineErr("23514", "BriefAnalysisResultCheckpoint_result_payload");
            if (current === "constraintForeign") throw messageErr("23514", "PrismaClientUnknownRequestError", "SomeOtherTable_check");
            if (cps.has(String(a.data.jobId))) throw dbErr("PrismaClientKnownRequestError", "P2002");
            const now = new Date();
            const row = { id: `cp-${++seq}`, publishAttempts: 0, nextPublishAt: null, lastErrorCode: null, createdAt: now, updatedAt: now, publishedAt: null, abandonedAt: null, payloadPurgedAt: null, usageMetadataJson: null, ...clone(a.data) } as Row;
            cps = new Map(cps).set(row.jobId, row);
            return clone(row);
          },
        },
      } as Record<string, unknown>,
      { get(t, p) { if (p in t) return t[p as string]; if (typeof p === "symbol") return undefined; forbidden.push(String(p)); throw new Error(`FORBIDDEN_TX_ACCESS ${String(p)}`); } },
    );
  const db = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
      txOptions.push(options);
      o.beforeTx?.(txCount++, jobs);
      current = behaviors.shift() ?? "ok";
      if (current === "unreachable") throw initErr("P1001");
      const snapshot = new Map(cps);
      let result: unknown;
      try { result = await fn(makeTx()); } catch (e) { cps = snapshot; throw e; }
      if (current === "rollbackThenThrow") { cps = snapshot; throw dbErr("PrismaClientKnownRequestError", "P2028"); }
      if (current === "commitThenThrow") throw dbErr("PrismaClientUnknownRequestError", "P9998");
      return result;
    },
  } as unknown as CheckpointDb;
  return { db, jobs, log, txOptions, forbidden, rows: () => [...cps.values()], row: () => cps.get("job-1") };
}
const kinds = (o: CheckpointOutcome) => o.kind;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("canonical serialization", () => {
  it("is independent of object key order and preserves array order", () => {
    expect(canonicalSerialize({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalSerialize({ a: { c: 3, d: 2 }, b: 1 }));
    expect(canonicalSerialize([1, 2, 3])).not.toBe(canonicalSerialize([3, 2, 1]));
    expect(canonicalSerialize({ b: 1, a: [2, 1] })).toBe('{"a":[2,1],"b":1}');
  });
  it("keeps JSON null distinct from a missing field and from other values", () => {
    expect(canonicalSerialize({ a: null })).toBe('{"a":null}');
    expect(canonicalSerialize({})).not.toBe(canonicalSerialize({ a: null }));
    expect(canonicalSerialize({ a: false })).not.toBe(canonicalSerialize({ a: null }));
    expect(canonicalSerialize({ a: "1" })).not.toBe(canonicalSerialize({ a: 1 }));
  });
  it.each([
    ["undefined property", { a: undefined }, "UNDEFINED_VALUE"],
    ["undefined array element", [undefined], "UNDEFINED_VALUE"],
    ["NaN", { a: NaN }, "NON_FINITE_NUMBER"],
    ["Infinity", { a: Infinity }, "NON_FINITE_NUMBER"],
    ["-Infinity", [-Infinity], "NON_FINITE_NUMBER"],
    ["Date", { a: new Date() }, "NOT_PLAIN_OBJECT"],
    ["Map", new Map(), "NOT_PLAIN_OBJECT"],
    ["function", { a: () => 1 }, "UNSUPPORTED_TYPE"],
    ["bigint", { a: 1n }, "UNSUPPORTED_TYPE"],
    ["symbol value", { a: Symbol("x") }, "UNSUPPORTED_TYPE"],
    ["sparse array", new Array(2), "SPARSE_ARRAY"],
    ["NUL in string", { a: "x\u0000y" }, "NUL_CHARACTER"],
    ["NUL in key", { "k\u0000": 1 }, "NUL_CHARACTER"],
  ])("rejects %s explicitly (never silently converts)", (_n, value, code) => {
    expect(() => canonicalSerialize(value)).toThrowError(CheckpointCanonicalizationError);
    try { canonicalSerialize(value); } catch (e) { expect((e as CheckpointCanonicalizationError).code).toBe(code); }
  });
  it("rejects cycles and excessive depth", () => {
    const a: Record<string, unknown> = {}; a.self = a;
    expect(() => canonicalSerialize(a)).toThrowError(CheckpointCanonicalizationError);
    let deep: unknown = 1; for (let i = 0; i < 80; i++) deep = [deep];
    expect(() => canonicalSerialize(deep)).toThrowError(CheckpointCanonicalizationError);
  });
  it("does not normalize user text", () => {
    expect(canonicalSerialize({ a: " Café " })).not.toBe(canonicalSerialize({ a: "Café" }));
    expect(canonicalSerialize({ a: "  x" })).toContain("  x");
  });
});

describe("hashing", () => {
  const base = () => ({ jobId: "job-1", inputSnapshotSha256: computeInputSnapshotSha256(SNAPSHOT), result: clone(OUTPUT) as never, actualCreditsUsed: 7, usageMetadata: clone(USAGE) as Record<string, unknown> | undefined });
  it("produces lowercase 64-hex digests", () => {
    expect(computeInputSnapshotSha256(SNAPSHOT)).toMatch(/^[0-9a-f]{64}$/);
    expect(computeResultSha256(base())).toMatch(/^[0-9a-f]{64}$/);
  });
  it("is stable under object key reordering", () => {
    const reordered = { ...base(), result: { clarificationQuestions: OUTPUT.clarificationQuestions, recommendations: [{ suggestedValueJson: { b: [1, 2, { c: null }], a: 1 }, summary: SECRET, kind: "missing_information", key: "r1" }] } as never };
    expect(computeResultSha256(reordered)).toBe(computeResultSha256(base()));
  });
  it("changes when the result, credits, usage, input provenance or job id changes", () => {
    const h = computeResultSha256(base());
    const changedResult = clone(OUTPUT); changedResult.recommendations[0]!.summary = "other";
    expect(computeResultSha256({ ...base(), result: changedResult as never })).not.toBe(h);
    expect(computeResultSha256({ ...base(), actualCreditsUsed: 8 })).not.toBe(h);
    expect(computeResultSha256({ ...base(), usageMetadata: { ...USAGE, outputTokens: 46 } })).not.toBe(h);
    expect(computeResultSha256({ ...base(), inputSnapshotSha256: computeInputSnapshotSha256({ ...SNAPSHOT, estimatedCredits: 4 }) })).not.toBe(h);
    expect(computeResultSha256({ ...base(), jobId: "job-2" })).not.toBe(h);
  });
  it("distinguishes absent usage from empty usage and from reordered arrays", () => {
    expect(computeResultSha256({ ...base(), usageMetadata: undefined })).not.toBe(computeResultSha256({ ...base(), usageMetadata: {} }));
    const swapped = clone(OUTPUT); swapped.clarificationQuestions.push({ question: "second", reasonContext: "x" });
    const swapped2 = clone(swapped); swapped2.clarificationQuestions.reverse();
    expect(computeResultSha256({ ...base(), result: swapped as never })).not.toBe(computeResultSha256({ ...base(), result: swapped2 as never }));
  });
  it("does not include mutable recovery fields (they are not even inputs)", () => {
    expect(Object.keys(base()).sort()).toEqual(["actualCreditsUsed", "inputSnapshotSha256", "jobId", "result", "usageMetadata"]);
  });
  it("rejects a non-object input snapshot", () => {
    expect(() => computeInputSnapshotSha256(null)).toThrow();
    expect(() => computeInputSnapshotSha256([1])).toThrow();
    expect(() => computeInputSnapshotSha256({ a: NaN })).toThrow();
  });
});

describe("payload validation", () => {
  it("accepts the real Brief output shape (shared schema)", () => { expect(validateBriefAnalysisResult(OUTPUT).ok).toBe(true); });
  it("accepts an empty-but-valid result", () => { expect(validateBriefAnalysisResult({ recommendations: [], clarificationQuestions: [] }).ok).toBe(true); });
  it.each([
    ["null", null, "RESULT_NOT_OBJECT"],
    ["array", [], "RESULT_NOT_OBJECT"],
    ["missing field", { recommendations: [] }, "RESULT_SCHEMA_INVALID"],
    ["bad kind", { recommendations: [{ key: "k", kind: "nope", summary: "s" }], clarificationQuestions: [] }, "RESULT_SCHEMA_INVALID"],
    ["empty key", { recommendations: [{ key: "", kind: "recommendation", summary: "s" }], clarificationQuestions: [] }, "RESULT_SCHEMA_INVALID"],
    ["unknown field (would be stripped)", { recommendations: [], clarificationQuestions: [], extra: 1 }, "RESULT_HAS_UNKNOWN_FIELDS"],
    ["nested unknown field", { recommendations: [{ key: "k", kind: "recommendation", summary: "s", extra: 1 }], clarificationQuestions: [] }, "RESULT_HAS_UNKNOWN_FIELDS"],
    ["non-finite number inside", { recommendations: [{ key: "k", kind: "recommendation", summary: "s", suggestedValueJson: { n: NaN } }], clarificationQuestions: [] }, "RESULT_NOT_CANONICAL_JSON"],
  ])("rejects %s", (_n, v, code) => { expect(validateBriefAnalysisResult(v)).toEqual({ ok: false, code }); });
  it("enforces the result size ceiling (and the runtime ceiling is below the database ceiling)", () => {
    expect(RESULT_MAX_CANONICAL_BYTES).toBeLessThan(DB_RESULT_MAX_BYTES);
    const big = { recommendations: [{ key: "k", kind: "recommendation", summary: "x".repeat(RESULT_MAX_CANONICAL_BYTES) }], clarificationQuestions: [] };
    expect(validateBriefAnalysisResult(big)).toEqual({ ok: false, code: "RESULT_TOO_LARGE" });
  });
  it("credits: verbatim integer >= 0; zero is valid; missing / fractional / negative / non-finite / too large are not", () => {
    expect(validateActualCreditsUsed(0)).toEqual({ ok: true, value: 0 });
    expect(validateActualCreditsUsed(12)).toEqual({ ok: true, value: 12 });
    expect(validateActualCreditsUsed(undefined)).toEqual({ ok: false, code: "CREDITS_MISSING" });
    expect(validateActualCreditsUsed(null)).toEqual({ ok: false, code: "CREDITS_MISSING" });
    for (const bad of [-1, 1.5, NaN, Infinity, "3", 2_147_483_648, Number.MAX_SAFE_INTEGER + 2]) expect(validateActualCreditsUsed(bad)).toEqual({ ok: false, code: "CREDITS_INVALID" });
  });
  it("usage: undefined is valid (SQL NULL); JSON null / scalars / arrays / non-JSON / oversize are rejected", () => {
    expect(validateUsageMetadata(undefined)).toEqual({ ok: true, value: undefined });
    expect(validateUsageMetadata({})).toEqual({ ok: true, value: {} });
    expect(validateUsageMetadata(null)).toEqual({ ok: false, code: "USAGE_JSON_NULL" });
    expect(validateUsageMetadata(5)).toEqual({ ok: false, code: "USAGE_NOT_OBJECT" });
    expect(validateUsageMetadata([])).toEqual({ ok: false, code: "USAGE_NOT_OBJECT" });
    expect(validateUsageMetadata({ a: NaN })).toEqual({ ok: false, code: "USAGE_NOT_CANONICAL_JSON" });
    expect(validateUsageMetadata({ blob: "x".repeat(USAGE_MAX_CANONICAL_BYTES) })).toEqual({ ok: false, code: "USAGE_TOO_LARGE" });
  });
});

describe("persisted row validation (read path)", () => {
  it("accepts a valid PENDING row and returns the validated payload", () => {
    const v = validateCheckpointRow(validRow());
    expect(v.kind).toBe("VALID_PENDING");
    if (v.kind === "VALID_PENDING") { expect(v.checkpoint.actualCreditsUsed).toBe(7); expect(v.checkpoint.result).toEqual(OUTPUT); }
  });
  it("fails closed on an unsupported schema version (not 'corrupt', never repaired)", () => {
    expect(validateCheckpointRow(validRow({ schemaVersion: 2 }))).toEqual({ kind: "UNSUPPORTED_SCHEMA_VERSION" });
    expect(validateCheckpointRow(validRow({ schemaVersion: 0 }))).toEqual({ kind: "UNSUPPORTED_SCHEMA_VERSION" });
  });
  it.each([
    ["unknown state", { state: "WEIRD" as never }, "STATE_INVALID"],
    ["uppercase hash", { resultSha256: "A".repeat(64) }, "HASH_FORMAT_INVALID"],
    ["short hash", { inputSnapshotSha256: "ab" }, "HASH_FORMAT_INVALID"],
    ["negative credits", { actualCreditsUsed: -1 }, "CREDITS_INVALID"],
    ["negative attempts", { publishAttempts: -1 }, "BOOKKEEPING_INVALID"],
    ["bad error code", { lastErrorCode: "lower case!" }, "BOOKKEEPING_INVALID"],
    ["missing payload (SQL NULL)", { resultJson: null }, "PAYLOAD_MISSING"],
    ["payload is JSON array", { resultJson: [] as never }, "PAYLOAD_INVALID"],
    ["payload fails schema", { resultJson: { recommendations: 1 } as never }, "PAYLOAD_INVALID"],
    ["usage is JSON array", { usageMetadataJson: [] as never }, "USAGE_INVALID"],
    ["PENDING with publishedAt", { publishedAt: new Date() }, "LIFECYCLE_INVALID"],
    ["PENDING with abandonedAt", { abandonedAt: new Date() }, "LIFECYCLE_INVALID"],
    ["PENDING with payloadPurgedAt", { payloadPurgedAt: new Date() }, "LIFECYCLE_INVALID"],
    ["PUBLISHED retaining payload", { state: "PUBLISHED" as never, publishedAt: new Date() }, "LIFECYCLE_INVALID"],
    ["PUBLISHED without publishedAt", { state: "PUBLISHED" as never, resultJson: null }, "LIFECYCLE_INVALID"],
    ["ABANDONED without abandonedAt", { state: "ABANDONED" as never }, "LIFECYCLE_INVALID"],
    ["ABANDONED purged but payload present", { state: "ABANDONED" as never, abandonedAt: new Date(), payloadPurgedAt: new Date() }, "LIFECYCLE_INVALID"],
    ["ABANDONED payload missing but not marked purged", { state: "ABANDONED" as never, abandonedAt: new Date(), resultJson: null }, "LIFECYCLE_INVALID"],
  ])("flags %s as corrupt", (_n, over, code) => { expect(validateCheckpointRow(validRow(over))).toEqual({ kind: "CORRUPT", code }); });
  it("detects a tampered payload through the recomputed result hash", () => {
    const row = validRow(); (row.resultJson as { recommendations: { summary: string }[] }).recommendations[0]!.summary = "tampered";
    expect(validateCheckpointRow(row)).toEqual({ kind: "CORRUPT", code: "RESULT_HASH_MISMATCH" });
    expect(validateCheckpointRow(validRow({ actualCreditsUsed: 8 }))).toEqual({ kind: "CORRUPT", code: "RESULT_HASH_MISMATCH" });
    expect(validateCheckpointRow(validRow({ usageMetadataJson: { ...USAGE, outputTokens: 1 } as never }))).toEqual({ kind: "CORRUPT", code: "RESULT_HASH_MISMATCH" });
  });
  it("accepts PUBLISHED (cleared payload) and ABANDONED (retained or purged) as terminal and never as publishable", () => {
    const pub = validateCheckpointRow(validRow({ state: "PUBLISHED" as never, resultJson: null, publishedAt: new Date() }));
    expect(pub).toMatchObject({ kind: "VALID_TERMINAL", state: "PUBLISHED", payloadPresent: false });
    const kept = validateCheckpointRow(validRow({ state: "ABANDONED" as never, abandonedAt: new Date() }));
    expect(kept).toMatchObject({ kind: "VALID_TERMINAL", state: "ABANDONED", payloadPresent: true });
    const purged = validateCheckpointRow(validRow({ state: "ABANDONED" as never, abandonedAt: new Date(), resultJson: null, payloadPurgedAt: new Date() }));
    expect(purged).toMatchObject({ kind: "VALID_TERMINAL", state: "ABANDONED", payloadPresent: false });
  });
  it("loadValidated... is read-only: it never mutates the stored row or its counters", async () => {
    const f = makeFake({ checkpoints: [validRow({ publishAttempts: 3, lastErrorCode: "SOME_CODE" })] });
    const before = JSON.stringify(f.row());
    const out = await (f.db as never as { $transaction: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> }).$transaction((tx) => loadValidatedBriefAnalysisCheckpoint(tx, "job-1"));
    expect(out).toMatchObject({ kind: "VALID_PENDING" });
    expect(JSON.stringify(f.row())).toBe(before);
    expect(f.log).toEqual(["cp.find"]);
  });
  it("loadValidated... reports NOT_FOUND, CORRUPT and UNSUPPORTED distinctly", async () => {
    const run = async (rows: Row[]) => {
      const f = makeFake({ checkpoints: rows });
      return (f.db as never as { $transaction: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> }).$transaction((tx) => loadValidatedBriefAnalysisCheckpoint(tx, "job-1"));
    };
    expect(await run([])).toEqual({ kind: "NOT_FOUND" });
    expect(await run([validRow({ schemaVersion: 9 })])).toEqual({ kind: "UNSUPPORTED_SCHEMA_VERSION" });
    expect(await run([validRow({ resultSha256: "0".repeat(64) })])).toEqual({ kind: "CORRUPT", code: "RESULT_HASH_MISMATCH" });
  });
});

describe("checkpoint creation: ownership fence and protocol order", () => {
  it("creates a checkpoint for a valid owned RUNNING brief_analysis job, locking the job row FIRST and never the Course", async () => {
    const f = makeFake();
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "CREATED", resolution: "NONE" });
    expect(f.log).toEqual(["set_config", "job.lock", "cp.find", "cp.create"]);
    expect(f.forbidden).toEqual([]);
    expect(f.txOptions).toEqual([CHECKPOINT_TRANSACTION_OPTIONS]);
    const row = f.row()!;
    expect(row).toMatchObject({ state: "PENDING_PUBLICATION", schemaVersion: CHECKPOINT_SCHEMA_VERSION, actualCreditsUsed: 7, publishAttempts: 0 });
    expect(row.inputSnapshotSha256).toBe(computeInputSnapshotSha256(SNAPSHOT));
    expect(row.resultJson).toEqual(OUTPUT);
    expect(row.usageMetadataJson).toEqual(USAGE);
  });
  it("stores SQL-NULL usage when the provider returned none (never zero, never JSON null)", async () => {
    const f = makeFake();
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: undefined }));
    expect(out.kind).toBe("CREATED");
    expect(f.row()!.usageMetadataJson).toBeNull();
  });
  it.each([
    ["missing job", [], "OWNERSHIP_LOST", "JOB_NOT_FOUND"],
    ["non-RUNNING (QUEUED)", [{ ...JOB, status: "QUEUED" }], "OWNERSHIP_LOST", "JOB_NOT_RUNNING"],
    ["terminal SUCCEEDED", [{ ...JOB, status: "SUCCEEDED" }], "OWNERSHIP_LOST", "JOB_NOT_RUNNING"],
    ["terminal FAILED", [{ ...JOB, status: "FAILED" }], "OWNERSHIP_LOST", "JOB_NOT_RUNNING"],
    ["terminal CANCELLED", [{ ...JOB, status: "CANCELLED" }], "OWNERSHIP_LOST", "JOB_NOT_RUNNING"],
    ["wrong ownership identity", [{ ...JOB, lockedBy: "worker-B:ep9" }], "OWNERSHIP_LOST", "OWNER_MISMATCH"],
    ["same identity, different claim epoch", [{ ...JOB, claimedAt: new Date(CLAIMED_AT.getTime() + 1) }], "OWNERSHIP_LOST", "EPOCH_MISMATCH"],
    ["null claim epoch", [{ ...JOB, claimedAt: null }], "OWNERSHIP_LOST", "EPOCH_MISMATCH"],
  ])("%s: no checkpoint is created", async (_n, jobs, kind, reason) => {
    const f = makeFake({ jobs: jobs as Job[] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind, reason });
    expect(f.rows()).toHaveLength(0);
    expect(f.log).not.toContain("cp.find");
    expect(f.log).not.toContain("cp.create");
  });
  it("rejects a wrong stage before touching the checkpoint table", async () => {
    const f = makeFake({ jobs: [{ ...JOB, stage: "research" }] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toEqual({ kind: "WRONG_STAGE" });
    expect(f.rows()).toHaveLength(0);
  });
  it("a stale owner (previous claim episode) cannot create a checkpoint after a takeover", async () => {
    const f = makeFake({ jobs: [{ ...JOB, lockedBy: "worker-A:ep2", claimedAt: new Date(CLAIMED_AT.getTime() + 120_000) }] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toMatchObject({ kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" });
    expect(f.rows()).toHaveLength(0);
  });
  it("a stale owner cannot replace an existing checkpoint either", async () => {
    const f = makeFake({ jobs: [{ ...JOB, lockedBy: "worker-A:ep2" }], checkpoints: [validRow()] });
    const before = JSON.stringify(f.row());
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toMatchObject({ kind: "OWNERSHIP_LOST" });
    expect(JSON.stringify(f.row())).toBe(before);
  });
  it("verifies the ACTUAL immutable job input snapshot (a missing / invalid snapshot is rejected)", async () => {
    for (const snap of [null, undefined, [1], "x"]) {
      const f = makeFake({ jobs: [{ ...JOB, inputSnapshot: snap }] });
      expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toEqual({ kind: "INVALID_INPUT", code: "INPUT_SNAPSHOT_INVALID" });
      expect(f.rows()).toHaveLength(0);
    }
  });
  it.each([
    ["invalid output", { output: { recommendations: 1 } }, "RESULT_SCHEMA_INVALID"],
    ["unknown output field", { output: { ...OUTPUT, extra: 1 } }, "RESULT_HAS_UNKNOWN_FIELDS"],
    ["missing credits", { actualCreditsUsed: undefined }, "CREDITS_MISSING"],
    ["NaN credits", { actualCreditsUsed: NaN }, "CREDITS_INVALID"],
    ["negative credits", { actualCreditsUsed: -2 }, "CREDITS_INVALID"],
    ["invalid token (empty owner)", { token: { ...TOKEN, lockedBy: "" } }, "TOKEN_INVALID"],
    ["invalid token (bad date)", { token: { ...TOKEN, claimedAt: new Date("nope") } }, "TOKEN_INVALID"],
    ["invalid token (string epoch)", { token: { ...TOKEN, claimedAt: "2026-01-01" as never } }, "TOKEN_INVALID"],
  ])("rejects %s before any database access", async (_n, over, code) => {
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT(over as Partial<BriefAnalysisCheckpointInput>))).toEqual({ kind: "INVALID_INPUT", code });
    expect(f.txOptions).toHaveLength(0);
  });
});

describe("checkpoint idempotency, conflict and existing-row handling", () => {
  it("equivalent replay returns EXISTING_EQUIVALENT and writes nothing", async () => {
    const f = makeFake();
    await persistBriefAnalysisCheckpoint(f.db, INPUT());
    const before = JSON.stringify(f.row());
    f.log.length = 0;
    const again = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(again).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "NONE" });
    expect(f.log).not.toContain("cp.create");
    expect(JSON.stringify(f.row())).toBe(before);
    expect(f.rows()).toHaveLength(1);
  });
  it("replay with reordered object keys is still equivalent", async () => {
    const f = makeFake();
    await persistBriefAnalysisCheckpoint(f.db, INPUT());
    const reordered = { clarificationQuestions: clone(OUTPUT).clarificationQuestions, recommendations: [{ suggestedValueJson: { b: [1, 2, { c: null }], a: 1 }, summary: SECRET, kind: "missing_information", key: "r1" }] };
    expect((await persistBriefAnalysisCheckpoint(f.db, INPUT({ output: reordered }))).kind).toBe("EXISTING_EQUIVALENT");
  });
  it.each([
    ["different result", { output: { recommendations: [], clarificationQuestions: [] } }],
    ["different credits", { actualCreditsUsed: 9 }],
    ["different usage", { usageMetadata: { ...USAGE, outputTokens: 999 } }],
    ["absent usage", { usageMetadata: undefined }],
  ])("rejects a conflicting checkpoint (%s) without overwriting", async (_n, over) => {
    const f = makeFake({ checkpoints: [validRow()] });
    const before = JSON.stringify(f.row());
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT(over as Partial<BriefAnalysisCheckpointInput>));
    expect(out.kind).toBe("CONFLICT");
    expect(JSON.stringify(f.row())).toBe(before);
    expect(f.log).not.toContain("cp.create");
  });
  it("an equal hash is NOT sufficient when the existing row is corrupt", async () => {
    const row = validRow({ publishedAt: new Date() }); // lifecycle-invalid PENDING, hash still equal
    const f = makeFake({ checkpoints: [row] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toEqual({ kind: "CORRUPT_EXISTING", code: "LIFECYCLE_INVALID" });
  });
  it("tampered existing payload is reported corrupt, not equivalent", async () => {
    const row = validRow(); (row.resultJson as { clarificationQuestions: { question: string }[] }).clarificationQuestions[0]!.question = "changed";
    const f = makeFake({ checkpoints: [row] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toEqual({ kind: "CORRUPT_EXISTING", code: "RESULT_HASH_MISMATCH" });
  });
  it("an unsupported existing schema version fails closed", async () => {
    const f = makeFake({ checkpoints: [validRow({ schemaVersion: 7 })] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toEqual({ kind: "UNSUPPORTED_SCHEMA_VERSION" });
  });
  it("an existing PUBLISHED or ABANDONED checkpoint is terminal: never recreated, never permission to publish again", async () => {
    for (const row of [
      validRow({ state: "PUBLISHED" as never, resultJson: null, publishedAt: new Date() }),
      validRow({ state: "ABANDONED" as never, abandonedAt: new Date() }),
      validRow({ state: "ABANDONED" as never, abandonedAt: new Date(), resultJson: null, payloadPurgedAt: new Date() }),
    ]) {
      const f = makeFake({ checkpoints: [row] });
      const before = JSON.stringify(f.row());
      const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
      expect(out).toEqual({ kind: "EXISTING_TERMINAL", state: row.state });
      expect(classifyCheckpointOutcome(out).category).toBe("TERMINAL");
      expect(JSON.stringify(f.row())).toBe(before);
    }
  });
  it("an existing checkpoint bound to a different input snapshot is a provenance mismatch", async () => {
    const f = makeFake({ checkpoints: [validRow({ inputSnapshotSha256: computeInputSnapshotSha256({ other: true }) })] });
    // the stored row must itself be integrity-valid for this branch: recompute its result hash for the foreign input hash
    const foreign = computeInputSnapshotSha256({ other: true });
    const row = validRow({ inputSnapshotSha256: foreign, resultSha256: computeResultSha256({ jobId: "job-1", inputSnapshotSha256: foreign, result: OUTPUT as never, actualCreditsUsed: 7, usageMetadata: USAGE }) });
    const g = makeFake({ checkpoints: [row] });
    expect(await persistBriefAnalysisCheckpoint(g.db, INPUT())).toEqual({ kind: "INPUT_PROVENANCE_MISMATCH" });
    expect((await persistBriefAnalysisCheckpoint(f.db, INPUT())).kind).toBe("CORRUPT_EXISTING");
  });
  it("a fake unique-constraint collision cannot silently overwrite (create is only reached when the locked read found nothing)", async () => {
    const f = makeFake();
    await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(f.rows()).toHaveLength(1);
    expect(f.log.filter((l) => l === "cp.create")).toHaveLength(1);
  });
});

describe("ambiguous commit handling (F2)", () => {
  it("commit succeeds but the acknowledgement is lost -> the idempotent re-observation confirms the committed checkpoint", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" });
    expect(f.rows()).toHaveLength(1);
    expect(f.log.filter((l) => l === "cp.create")).toHaveLength(1);
    expect(f.log.filter((l) => l === "job.lock")).toHaveLength(2); // the re-observation takes the job row lock FIRST
  });
  it("absence confirmed under the job lock + ownership intact -> bounded local retry persists the SAME immutable result", async () => {
    const f = makeFake({ behaviors: ["rollbackThenThrow"] });
    const input = INPUT();
    const out = await persistBriefAnalysisCheckpoint(f.db, input);
    expect(out).toMatchObject({ kind: "CREATED", resolution: "ABSENCE_CONFIRMED_THEN_PERSISTED" });
    expect(f.rows()).toHaveLength(1);
    expect(f.row()!.resultSha256).toBe(computeResultSha256({ jobId: "job-1", inputSnapshotSha256: computeInputSnapshotSha256(SNAPSHOT), result: OUTPUT as never, actualCreditsUsed: 7, usageMetadata: USAGE }));
  });
  it("ownership changes before the retry -> OWNERSHIP_LOST, nothing is written", async () => {
    const f = makeFake({
      behaviors: ["rollbackThenThrow"],
      beforeTx: (n, jobs) => { if (n === 1) jobs.set("job-1", { ...JOB, lockedBy: "worker-Z:ep3", claimedAt: new Date(CLAIMED_AT.getTime() + 500_000) }); },
    });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" });
    expect(f.rows()).toHaveLength(0);
  });
  it("a conflicting checkpoint discovered during resolution is reported as CONFLICT and never overwritten", async () => {
    const other = validRow({ actualCreditsUsed: 50 });
    other.resultSha256 = computeResultSha256({ jobId: "job-1", inputSnapshotSha256: other.inputSnapshotSha256, result: OUTPUT as never, actualCreditsUsed: 50, usageMetadata: USAGE });
    const f = makeFake({ behaviors: ["commitThenThrow"], checkpoints: [other] });
    // first attempt already sees the conflicting row and returns CONFLICT deterministically (no ambiguity needed); the stored row is untouched
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out.kind).toBe("CONFLICT");
    expect(f.row()!.actualCreditsUsed).toBe(50);
  });
  it("a still-ambiguous outcome after the bound is explicitly UNRESOLVED (not a failure, not terminal)", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow", "commitThenThrow", "commitThenThrow", "commitThenThrow"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "UNRESOLVED_COMMIT_OUTCOME", resolutionAttempts: MAX_RESOLUTION_ATTEMPTS });
    expect(classifyCheckpointOutcome(out)).toEqual({ category: "UNRESOLVED", permanentValidationFailure: false, retryable: true, confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true });
    expect(f.rows()).toHaveLength(1); // the possible checkpoint is NOT deleted
  });
  it("database unavailable after an ambiguous first attempt -> UNRESOLVED, nothing deleted or overwritten", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow", "unreachable", "unreachable", "unreachable"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out.kind).toBe("UNRESOLVED_COMMIT_OUTCOME");
    expect(f.rows()).toHaveLength(1);
  });
  it("an ambiguous attempt is resolved even if a later re-observation itself is ambiguous", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow", "commitThenThrow", "ok"] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" });
  });
  it("never triggers terminal settlement or any other table access while resolving", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow", "unreachable"] });
    await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(f.forbidden).toEqual([]);
    expect(f.jobs.get("job-1")!.status).toBe("RUNNING");
  });
});

describe("pre-commit database failures are classified, not conflated", () => {
  it("55P03 lock timeout -> TRANSIENT_DB_FAILURE (confirmed not committed, retryable)", async () => {
    const f = makeFake({ behaviors: ["lockTimeoutInside"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "TRANSIENT_DB_FAILURE", errorCode: "SQLSTATE_55P03" });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ category: "TRANSIENT", retryable: true, permanentValidationFailure: false, confirmedNotPersistedByThisCall: true });
    expect(f.rows()).toHaveLength(0);
  });
  it("an unrecognized database error -> UNEXPECTED_FAILURE (not transient, not permanent, not proof the content is bad)", async () => {
    const f = makeFake({ behaviors: ["unknownInside"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out.kind).toBe("UNEXPECTED_FAILURE");
    expect(classifyCheckpointOutcome(out).permanentValidationFailure).toBe(false);
  });
  it("outcome policy table: only confirmed content-based failures are 'permanent'; transient / unresolved / unexpected never are", () => {
    const permanent = (o: CheckpointOutcome) => classifyCheckpointOutcome(o).permanentValidationFailure;
    expect(permanent({ kind: "INVALID_INPUT", code: "RESULT_SCHEMA_INVALID" })).toBe(true);
    expect(permanent({ kind: "CORRUPT_EXISTING", code: "RESULT_HASH_MISMATCH" })).toBe(true);
    expect(permanent({ kind: "UNSUPPORTED_SCHEMA_VERSION" })).toBe(true);
    expect(permanent({ kind: "INPUT_PROVENANCE_MISMATCH" })).toBe(true);
    for (const o of [
      { kind: "TRANSIENT_DB_FAILURE", errorCode: "X" }, { kind: "UNEXPECTED_FAILURE", errorCode: "X" }, { kind: "UNRESOLVED_COMMIT_OUTCOME", resolutionAttempts: 3, lastErrorCode: "X" },
      { kind: "OWNERSHIP_LOST", reason: "JOB_NOT_RUNNING" }, { kind: "CONFLICT", existingResultSha256: "a", attemptedResultSha256: "b" }, { kind: "CREATED", resolution: "NONE", resultSha256: "a", usageEvidence: "COMPLETE", publicationEligible: true },
    ] as CheckpointOutcome[]) expect(permanent(o)).toBe(false);
  });
});

describe("side effects, security and diagnostics", () => {
  it("never accesses any transaction member other than the job-lock query and the checkpoint table (no provider / credit / Brief / job-status path)", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow"] });
    await persistBriefAnalysisCheckpoint(f.db, INPUT());
    await persistBriefAnalysisCheckpoint(f.db, INPUT()); // idempotent replay
    expect(f.forbidden).toEqual([]);
    expect(f.jobs.get("job-1")).toMatchObject({ status: "RUNNING", lockedBy: "worker-A:ep1" });
    expect(f.jobs.get("job-1")!.claimedAt!.getTime()).toBe(CLAIMED_AT.getTime());
  });
  it("sanitized diagnostics never contain payload, hashes, snapshot content or driver message text", async () => {
    const outcomes: CheckpointOutcome[] = [];
    outcomes.push(await persistBriefAnalysisCheckpoint(makeFake().db, INPUT()));
    outcomes.push(await persistBriefAnalysisCheckpoint(makeFake({ checkpoints: [validRow()] }).db, INPUT({ actualCreditsUsed: 9 })));
    outcomes.push(await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["lockTimeoutInside"] }).db, INPUT()));
    outcomes.push(await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["commitThenThrow", "unreachable", "unreachable", "unreachable"] }).db, INPUT()));
    outcomes.push(await persistBriefAnalysisCheckpoint(makeFake({ checkpoints: [validRow({ schemaVersion: 5 })] }).db, INPUT()));
    for (const o of outcomes) {
      const text = JSON.stringify(toSanitizedCheckpointDiagnostic("job-1", o));
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("Who is the audience");
      expect(text).not.toMatch(/[0-9a-f]{64}/);
      expect(text).not.toContain("basis-1");
      expect(text).toContain("job-1");
    }
  });
  it("the module source is inert: no worker / billing / provider / stage-handler imports and no financial or job-status writes", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisCheckpoint.ts"), "utf8");
    const imports = [...src.matchAll(/^import[^;]*from\s+"([^"]+)"/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["@ai-course-builder/shared", "@prisma/client", "node:crypto"].sort());
    for (const forbidden of ["reserveCredits", "reconcileJobSuccess", "releaseFullReservation", "generationJob.update", "generationJob.updateMany", "creditLedgerEntry", "provider.generate", "canonicalBriefVersion", "applyCanonicalBriefSupersessionCascade"]) {
      expect(src.includes(forbidden), `module must not reference ${forbidden}`).toBe(false);
    }
    expect(src).not.toMatch(/\$(queryRawUnsafe|executeRawUnsafe)/);
  });
  // P2.2 / F37: the P2.1 prohibition ("no production file imports the module") is obsolete. It is replaced by integration protection.
  it("checkpoint integration happens ONLY through the managed execution path (no route, service or other module imports the checkpoint module)", () => {
    const srcRoot = join(__dirname, "..", "src");
    const importers = (readdirSync(srcRoot, { recursive: true }) as string[])
      .map((f) => String(f).replace(/\\/g, "/"))
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /from\s+["'][^"']*briefAnalysisCheckpoint["']/.test(readFileSync(join(srcRoot, f), "utf8")))
      .sort();
    expect(importers).toEqual([
      "modules/generation/briefAnalysisDurable.ts",
      "modules/generation/briefAnalysisExecution.ts",
      "modules/generation/briefAnalysisOwnership.ts",
      "modules/generation/briefAnalysisPublication.ts",
      "modules/generation/briefAnalysisRecovery.ts",
      "modules/generation/generation.worker.ts", // stage constant only; execution goes through runCheckpointManagedBriefAnalysis
    ]);
    const worker = readFileSync(join(srcRoot, "modules/generation/generation.worker.ts"), "utf8");
    expect(worker).toMatch(/import \{ BRIEF_ANALYSIS_STAGE \} from "\.\/briefAnalysisCheckpoint";/);
    expect(worker).toMatch(/import \{ runCheckpointManagedBriefAnalysis \} from "\.\/briefAnalysisExecution";/);
  });
  it("the production execution gate defaults to false and has no environment-variable switch", () => {
    const gate = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisGate.ts"), "utf8");
    expect(gate).toMatch(/export const BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY = false;/);
    expect(gate).not.toMatch(/process\.env\.(?!NODE_ENV)/);
  });
  it("a managed job cannot fall back to legacy provider execution: the managed dispatch and the checkpoint guard both precede the legacy path, whatever the gate says", () => {
    const worker = readFileSync(join(__dirname, "..", "src", "modules", "generation", "generation.worker.ts"), "utf8");
    const dispatch = worker.indexOf("job.stage === BRIEF_ANALYSIS_STAGE && isEpisodeOwner(job.lockedBy)) {\n    const managed");
    const guard = worker.indexOf("briefAnalysisResultCheckpoint.count({ where: { jobId: job.id } })");
    const legacy = worker.indexOf("const quote = await prisma.generationQuote.findUniqueOrThrow({ where: { id: job.quoteId } });");
    expect(dispatch).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(dispatch);
    expect(legacy).toBeGreaterThan(guard);
    // the managed execution module never consults the gate (an already-managed job is not re-decided by it)
    const execution = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisExecution.ts"), "utf8");
    expect(execution).not.toMatch(/isBriefAnalysisCheckpointExecutionReady/);
  });
  it("the stage constant is brief_analysis only", () => { expect(BRIEF_ANALYSIS_STAGE).toBe("brief_analysis"); });
  it("kinds helper stays in sync (guards an accidental outcome rename)", async () => {
    expect(kinds(await persistBriefAnalysisCheckpoint(makeFake().db, INPUT()))).toBe("CREATED");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A.4A.P2.1-Fix1 additions
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
function rowWithUsage(usage: Record<string, unknown> | undefined, credits = 7, over: Partial<Row> = {}): Row {
  const inputSha = computeInputSnapshotSha256(SNAPSHOT);
  return validRow({
    actualCreditsUsed: credits,
    usageMetadataJson: (usage === undefined ? null : clone(usage)) as never,
    resultSha256: computeResultSha256({ jobId: "job-1", inputSnapshotSha256: inputSha, result: OUTPUT as never, actualCreditsUsed: credits, usageMetadata: usage }),
    ...over,
  });
}
function pendingOf(row: Row) {
  const v = validateCheckpointRow(row);
  if (v.kind !== "VALID_PENDING") throw new Error(`expected a valid pending checkpoint, got ${JSON.stringify(v)}`);
  return v.checkpoint;
}
const ZERO_USAGE = { model: "claude-test", inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };

describe("P2-D1 / V1-D1: provider-compatible strict usage evidence assessment (pure; no pricing, no recomputation)", () => {
  it("complete and valid evidence is eligible", () => {
    expect(assessUsageEvidence(7, USAGE)).toEqual({ status: "COMPLETE", reason: "OK", publicationEligible: true });
  });
  it("verified legitimate zero (explicit zero counts AND zero credits) is eligible", () => {
    expect(assessUsageEvidence(0, ZERO_USAGE)).toEqual({ status: "VERIFIED_ZERO", reason: "OK", publicationEligible: true });
  });
  it("missing usage is not eligible (and is never read as zero usage)", () => {
    expect(assessUsageEvidence(0, undefined)).toEqual({ status: "MISSING", reason: "NO_USAGE_METADATA", publicationEligible: false });
    expect(assessUsageEvidence(9, undefined).publicationEligible).toBe(false);
  });
  it.each([
    ["zero credits with an empty usage object", 0, {}, "MODEL_MISSING"],
    ["zero credits with null token counts", 0, { model: "m", inputTokens: null, outputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null }, "TOKEN_COUNT_MISSING"],
    ["a missing input count", 5, { model: "m", outputTokens: 1 }, "TOKEN_COUNT_MISSING"],
    ["a null input count", 5, { model: "m", inputTokens: null, outputTokens: 1 }, "TOKEN_COUNT_MISSING"],
    ["a missing output count", 5, { model: "m", inputTokens: 1 }, "TOKEN_COUNT_MISSING"],
    ["a null output count", 5, { model: "m", inputTokens: 1, outputTokens: null, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, "TOKEN_COUNT_MISSING"],
    ["zero credits with a missing input count (zero input must be EXPLICIT)", 0, { model: "m", outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, "TOKEN_COUNT_MISSING"],
    ["zero credits with a missing output count", 0, { model: "m", inputTokens: 0 }, "TOKEN_COUNT_MISSING"],
    ["a missing model", 5, { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, "MODEL_MISSING"],
    ["a null model", 5, { model: null, inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, "MODEL_MISSING"],
  ])("INCOMPLETE and not eligible: %s", (_n, credits, usage, reason) => {
    expect(assessUsageEvidence(credits as number, usage)).toEqual({ status: "INCOMPLETE", reason, publicationEligible: false });
  });
  it.each([
    ["negative count", { ...USAGE, inputTokens: -1 }, "TOKEN_COUNT_INVALID"],
    ["fractional count", { ...USAGE, outputTokens: 1.5 }, "TOKEN_COUNT_INVALID"],
    ["NaN count", { ...USAGE, inputTokens: NaN }, "TOKEN_COUNT_INVALID"],
    ["Infinity count", { ...USAGE, outputTokens: Infinity }, "TOKEN_COUNT_INVALID"],
    ["string count", { ...USAGE, inputTokens: "120" }, "TOKEN_COUNT_INVALID"],
    ["unsafe-integer count", { ...USAGE, inputTokens: Number.MAX_SAFE_INTEGER + 2 }, "TOKEN_COUNT_INVALID"],
    ["non-string model", { ...USAGE, model: 7 }, "MODEL_INVALID"],
    ["blank model", { ...USAGE, model: "   " }, "MODEL_INVALID"],
  ])("MALFORMED and not eligible: %s", (_n, usage, reason) => {
    expect(assessUsageEvidence(7, usage)).toEqual({ status: "MALFORMED", reason, publicationEligible: false });
  });
  it("MALFORMED wins over INCOMPLETE when both apply", () => {
    expect(assessUsageEvidence(7, { model: "m", inputTokens: -1, outputTokens: null })).toMatchObject({ status: "MALFORMED" });
  });
  it("zero credits alone is NOT proof of zero cost: zero credits with non-zero counts is contradictory evidence", () => {
    expect(assessUsageEvidence(0, USAGE)).toEqual({ status: "MALFORMED", reason: "CREDITS_CONTRADICT_USAGE", publicationEligible: false });
    expect(assessUsageEvidence(0, { ...ZERO_USAGE, cacheReadInputTokens: 1 })).toMatchObject({ status: "MALFORMED", reason: "CREDITS_CONTRADICT_USAGE" });
  });
  it("positive credits with all-zero counts is contradictory evidence", () => {
    expect(assessUsageEvidence(3, ZERO_USAGE)).toEqual({ status: "MALFORMED", reason: "CREDITS_CONTRADICT_USAGE", publicationEligible: false });
  });
  it("a non-object / unstorable usage value is MALFORMED", () => {
    expect(assessUsageEvidence(7, [1])).toMatchObject({ status: "MALFORMED", reason: "USAGE_NOT_STORABLE" });
    expect(assessUsageEvidence(7, null)).toMatchObject({ status: "MALFORMED" });
    expect(assessUsageEvidence(7, unstorableUsageSentinel())).toEqual({ status: "MALFORMED", reason: "USAGE_NOT_STORABLE", publicationEligible: false });
  });
  it("extra diagnostic keys do not change the verdict", () => {
    expect(assessUsageEvidence(7, { ...USAGE, diagnostics: { x: 1 } }).status).toBe("COMPLETE");
  });
});

describe("P2-D1: creation preserves the valid result whatever the usage evidence, and reports eligibility", () => {
  it("complete evidence: CREATED and publication-eligible", async () => {
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toMatchObject({ kind: "CREATED", usageEvidence: "COMPLETE", publicationEligible: true });
  });
  it("verified zero: CREATED and publication-eligible", async () => {
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ actualCreditsUsed: 0, usageMetadata: clone(ZERO_USAGE) }))).toMatchObject({ kind: "CREATED", usageEvidence: "VERIFIED_ZERO", publicationEligible: true });
  });
  it("missing usage: the valid result is preserved (SQL NULL usage) but NOT publication-eligible", async () => {
    const f = makeFake();
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: undefined }));
    expect(out).toMatchObject({ kind: "CREATED", usageEvidence: "MISSING", publicationEligible: false });
    expect(f.row()!.resultJson).toEqual(OUTPUT);
    expect(f.row()!.usageMetadataJson).toBeNull();
    expect(f.row()!.state).toBe("PENDING_PUBLICATION");
  });
  it("zero credits with insufficient evidence is preserved but not eligible", async () => {
    for (const usage of [undefined, {}, { model: "m", inputTokens: null, outputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null }]) {
      const f = makeFake();
      const out = await persistBriefAnalysisCheckpoint(f.db, INPUT({ actualCreditsUsed: 0, usageMetadata: usage }));
      expect(out).toMatchObject({ kind: "CREATED", publicationEligible: false });
      expect(f.row()!.resultJson).toEqual(OUTPUT);
    }
  });
  it("incomplete usage is stored verbatim, preserved, and not eligible", async () => {
    const usage = { model: "m", inputTokens: 5, outputTokens: null, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage }))).toMatchObject({ kind: "CREATED", usageEvidence: "INCOMPLETE", publicationEligible: false });
    expect(f.row()!.usageMetadataJson).toEqual(usage);
  });
  it("storable-but-malformed usage (negative count) is kept as immutable evidence and is not eligible", async () => {
    const usage = { ...USAGE, inputTokens: -5 };
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage }))).toMatchObject({ kind: "CREATED", usageEvidence: "MALFORMED", publicationEligible: false });
    expect(f.row()!.usageMetadataJson).toEqual(usage);
  });
  it.each([
    ["JSON null", null],
    ["an array", [1, 2]],
    ["a scalar", 5],
    ["an object containing NaN", { model: "m", inputTokens: NaN }],
    ["an oversize object", { model: "m", blob: "x".repeat(USAGE_MAX_CANONICAL_BYTES + 1) }],
  ])("UNSTORABLE usage (%s): the valid result is still preserved, the sanitized sentinel (not SQL NULL) is stored and hashed, and it is not eligible", async (_n, usage) => {
    const f = makeFake();
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage }));
    expect(out).toMatchObject({ kind: "CREATED", usageEvidence: "MALFORMED", publicationEligible: false });
    expect(f.row()!.resultJson).toEqual(OUTPUT);
    expect(f.row()!.usageMetadataJson).toEqual({ unstorable: "USAGE_EVIDENCE_NOT_STORABLE" });
    expect(f.row()!.lastErrorCode).toBeNull(); // the classification no longer depends on the mutable bookkeeping column
    expect(f.row()!.resultSha256).toBe(computeResultSha256({ jobId: "job-1", inputSnapshotSha256: computeInputSnapshotSha256(SNAPSHOT), result: OUTPUT as never, actualCreditsUsed: 7, usageMetadata: unstorableUsageSentinel() }));
    // replay is idempotent and keeps the verdict
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage }))).toMatchObject({ kind: "EXISTING_EQUIVALENT", usageEvidence: "MALFORMED", publicationEligible: false });
  });
  it("malformed usage never bypasses result validation: an invalid result is still rejected whatever the usage", async () => {
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ output: { recommendations: 1 }, usageMetadata: null }))).toEqual({ kind: "INVALID_INPUT", code: "RESULT_SCHEMA_INVALID" });
    expect(f.rows()).toHaveLength(0);
  });
  it("an invalid / missing credit figure still cannot be checkpointed (the column is NOT NULL integer >= 0) - documented limitation", async () => {
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ actualCreditsUsed: undefined }))).toEqual({ kind: "INVALID_INPUT", code: "CREDITS_MISSING" });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ actualCreditsUsed: -1 }))).toEqual({ kind: "INVALID_INPUT", code: "CREDITS_INVALID" });
  });
  it("the stored credit value and usage are never recomputed or altered", async () => {
    const f = makeFake();
    await persistBriefAnalysisCheckpoint(f.db, INPUT({ actualCreditsUsed: 41 }));
    expect(f.row()!.actualCreditsUsed).toBe(41);
  });
});

describe("P2-D1: eligibility is applied on validated READ as well as on creation (fail closed)", () => {
  it("eligible rows pass the gate", () => {
    expect(requirePublicationEligibility(pendingOf(rowWithUsage(USAGE)))).toEqual({ eligible: true, status: "COMPLETE" });
    expect(requirePublicationEligibility(pendingOf(rowWithUsage(ZERO_USAGE, 0)))).toEqual({ eligible: true, status: "VERIFIED_ZERO" });
  });
  it.each([
    ["missing", undefined, 7, "MISSING", "NO_USAGE_METADATA"],
    ["zero credits, missing usage", undefined, 0, "MISSING", "NO_USAGE_METADATA"],
    ["incomplete (output count null)", { model: "m", inputTokens: 1, outputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: 0 }, 7, "INCOMPLETE", "TOKEN_COUNT_MISSING"],
    ["zero credits, incomplete usage", { model: "m" }, 0, "INCOMPLETE", "TOKEN_COUNT_MISSING"],
    ["malformed", { ...USAGE, outputTokens: -2 }, 7, "MALFORMED", "TOKEN_COUNT_INVALID"],
    ["zero credits with non-zero usage", USAGE, 0, "MALFORMED", "CREDITS_CONTRADICT_USAGE"],
  ])("a valid, intact checkpoint with %s usage evidence is durable but NOT publication-eligible", (_n, usage, credits, status, reason) => {
    const c = pendingOf(rowWithUsage(usage as Record<string, unknown> | undefined, credits as number));
    expect(c.result).toEqual(OUTPUT); // the result is preserved
    expect(requirePublicationEligibility(c)).toEqual({ eligible: false, status, reason });
  });
  it("the sentinel survives a round trip through the row and is MALFORMED regardless of lastErrorCode", () => {
    for (const lastErrorCode of [null, "SQLSTATE_55P03", USAGE_NOT_STORABLE_CODE]) {
      expect(pendingOf(rowWithUsage(unstorableUsageSentinel(), 7, { lastErrorCode })).usageEvidence).toMatchObject({ status: "MALFORMED", reason: "USAGE_NOT_STORABLE" });
    }
  });
  it("the gate fails closed on an inconsistent assessment object", () => {
    expect(requirePublicationEligibility({ usageEvidence: { status: "COMPLETE", reason: "OK", publicationEligible: false } })).toMatchObject({ eligible: false });
    expect(requirePublicationEligibility({ usageEvidence: { status: "MISSING", reason: "NO_USAGE_METADATA", publicationEligible: true } })).toMatchObject({ eligible: false });
  });
  it("loadValidated... exposes the evidence and does not mutate the row", async () => {
    const f = makeFake({ checkpoints: [rowWithUsage(undefined)] });
    const before = JSON.stringify(f.row());
    const out = await (f.db as never as { $transaction: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> }).$transaction((tx) => loadValidatedBriefAnalysisCheckpoint(tx, "job-1"));
    expect(out).toMatchObject({ kind: "VALID_PENDING", checkpoint: { usageEvidence: { status: "MISSING", publicationEligible: false } } });
    expect(JSON.stringify(f.row())).toBe(before);
  });
  it("evidence does not change the immutable hash semantics (same inputs, same hash)", () => {
    expect(rowWithUsage(USAGE).resultSha256).toBe(validRow().resultSha256);
  });
});

describe("P2-D3 / F10: checkpoint-resolution budget and unresolved-commit semantics", () => {
  const allCommitThenThrow = (n: number) => Array.from({ length: n }, () => "commitThenThrow" as Behavior);
  it("the budget is one initial attempt plus at most three resolution attempts", () => { expect(MAX_RESOLUTION_ATTEMPTS).toBe(3); });
  it("initial commit succeeds but the acknowledgement is lost -> the first resolution attempt confirms it", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow"] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" });
    expect(f.txOptions).toHaveLength(2);
  });
  it("a resolution transaction that fails BEFORE its callback completes does not establish that the original rolled back; a later reliable observation does", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow", "unreachable", "ok"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" });
    expect(f.txOptions).toHaveLength(3);
    expect(f.log.filter((l) => l === "cp.create")).toHaveLength(1); // never re-created: the original had committed
  });
  it("a pre-callback failure after an ambiguous ROLLED-BACK original is never read as 'absent': nothing is re-inserted until a reliable observation", async () => {
    const f = makeFake({ behaviors: ["rollbackThenThrow", "lockTimeoutInside", "connectionInside", "ok"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "CREATED", resolution: "ABSENCE_CONFIRMED_THEN_PERSISTED" });
    expect(f.txOptions).toHaveLength(4);
    expect(f.rows()).toHaveLength(1);
    expect(f.log.filter((l) => l === "cp.create")).toHaveLength(2); // the first (rolled-back) attempt's insert + exactly ONE insert after reliable evidence (4th transaction)
  });
  it.each([
    ["lock timeouts", ["commitThenThrow", "lockTimeoutInside", "lockTimeoutInside", "lockTimeoutInside"]],
    ["connection failures", ["commitThenThrow", "unreachable", "connectionInside", "unreachable"]],
    ["mixed errors including an unknown one", ["commitThenThrow", "lockTimeoutInside", "unknownInside", "unreachable"]],
    ["ambiguous resolution attempts", allCommitThenThrow(4)],
    ["a deterministic constraint error in a resolution attempt", ["rollbackThenThrow", "constraintResult", "constraintResult", "constraintResult"]],
  ])("multiple subsequent failures (%s) keep the ORIGINAL commit UNRESOLVED - never a confirmed failure", async (_n, behaviors) => {
    const f = makeFake({ behaviors: behaviors as Behavior[] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out.kind).toBe("UNRESOLVED_COMMIT_OUTCOME");
    expect(out).toMatchObject({ resolutionAttempts: MAX_RESOLUTION_ATTEMPTS });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ category: "UNRESOLVED", permanentValidationFailure: false, confirmedNotPersistedByThisCall: false });
    expect(f.jobs.get("job-1")!.status).toBe("RUNNING");
    expect(f.forbidden).toEqual([]);
  });
  it("resolution budget exhaustion: exactly 4 transactions in total, and NO fourth resolution attempt", async () => {
    const f = makeFake({ behaviors: allCommitThenThrow(10) });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out.kind).toBe("UNRESOLVED_COMMIT_OUTCOME");
    expect(f.txOptions).toHaveLength(1 + MAX_RESOLUTION_ATTEMPTS);
    expect(f.rows()).toHaveLength(1); // the possibly-committed checkpoint is neither deleted nor overwritten
  });
  it("reliable observation establishes a matching checkpoint, or absence, and each path is labelled", async () => {
    expect(await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["commitThenThrow"] }).db, INPUT())).toMatchObject({ resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" });
    expect(await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["rollbackThenThrow"] }).db, INPUT())).toMatchObject({ resolution: "ABSENCE_CONFIRMED_THEN_PERSISTED" });
  });
  it("ownership loss during resolution is reported as OWNERSHIP_LOST (never a confirmed failure of the checkpoint) and writes nothing", async () => {
    const f = makeFake({ behaviors: ["rollbackThenThrow", "unreachable"], beforeTx: (n, jobs) => { if (n === 1) jobs.set("job-1", { ...JOB, lockedBy: "worker-Z:ep3" }); } });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toMatchObject({ kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" });
    expect(f.rows()).toHaveLength(0);
  });
  it("a conflicting or corrupt checkpoint found during resolution is rejected without overwriting", async () => {
    const other = rowWithUsage(USAGE, 50);
    const f = makeFake({ behaviors: ["commitThenThrow", "unreachable"], checkpoints: [other] });
    const before = JSON.stringify(f.row());
    expect((await persistBriefAnalysisCheckpoint(f.db, INPUT())).kind).toBe("CONFLICT");
    expect(JSON.stringify(f.row())).toBe(before);
    const corrupt = makeFake({ behaviors: ["commitThenThrow", "unreachable"], checkpoints: [validRow({ resultSha256: "0".repeat(64) })] });
    expect(await persistBriefAnalysisCheckpoint(corrupt.db, INPUT())).toEqual({ kind: "CORRUPT_EXISTING", code: "RESULT_HASH_MISMATCH", afterAmbiguity: true });
  });
  it("resolution attempts never mutate publishAttempts (or any bookkeeping) of an existing checkpoint", async () => {
    const existing = validRow({ publishAttempts: 3, nextPublishAt: new Date("2026-12-10T00:00:00.000Z"), lastErrorCode: "SQLSTATE_55P03" });
    const f = makeFake({ behaviors: ["commitThenThrow", "lockTimeoutInside", "ok"], checkpoints: [existing] });
    const before = JSON.stringify(f.row());
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toMatchObject({ kind: "EXISTING_EQUIVALENT" });
    expect(JSON.stringify(f.row())).toBe(before);
    expect(f.row()!.publishAttempts).toBe(3);
  });
  it("a freshly created checkpoint keeps publishAttempts at 0 even after a full resolution budget", async () => {
    const f = makeFake({ behaviors: ["rollbackThenThrow", "unreachable", "lockTimeoutInside", "ok"] });
    await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(f.row()!.publishAttempts).toBe(0);
  });
  it("the module source never writes publishAttempts", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisCheckpoint.ts"), "utf8");
    const createCall = src.slice(src.indexOf("briefAnalysisResultCheckpoint.create"), src.indexOf("briefAnalysisResultCheckpoint.create") + 900);
    expect(createCall).not.toContain("publishAttempts");
    expect(src).not.toMatch(/publishAttempts\s*(\+\+|\+=|:\s*\{)/);
    expect(src).not.toMatch(/briefAnalysisResultCheckpoint\.(update|updateMany|delete|deleteMany|upsert)/);
  });
  it("an ambiguous first attempt that actually returned a deterministic non-persisting outcome keeps that outcome, now tagged afterAmbiguity (never rewritten, never confirmed absence)", async () => {
    const f = makeFake({ jobs: [{ ...JOB, status: "FAILED" }], behaviors: ["commitThenThrow"] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toEqual({ kind: "OWNERSHIP_LOST", reason: "JOB_NOT_RUNNING", afterAmbiguity: true });
  });
});

describe("P2-D4 / F9: payload size limits (two independent limits in two representations)", () => {
  const bytes = (v: unknown) => Buffer.byteLength(canonicalSerialize(v), "utf8");
  /** A result whose canonical text is EXACTLY n bytes: `build` shapes the structure around a `summary` string padded with ASCII 'x'. */
  function fitted(n: number, build: (summary: string) => unknown): unknown {
    const base = bytes(build(""));
    const pad = n - base;
    if (pad < 1) throw new Error(`structure alone exceeds ${n} bytes`);
    const v = build("x".repeat(pad));
    expect(bytes(v)).toBe(n); // self-check of the fixture
    return v;
  }
  const rec = (summary: string, suggestedValueJson?: unknown) => ({ recommendations: [{ key: "k", kind: "recommendation", summary, ...(suggestedValueJson === undefined ? {} : { suggestedValueJson }) }], clarificationQuestions: [] });
  const structures: Array<[string, (summary: string) => unknown]> = [
    ["plain ASCII", (s) => rec(s)],
    ["dense array of short elements", (s) => rec(s, { a: Array.from({ length: 20_000 }, () => 0) })],
    ["array of tiny objects", (s) => rec(s, { a: Array.from({ length: 5_000 }, () => ({ k: 1 })) })],
    ["nested objects", (s) => { let v: unknown = { leaf: 1 }; for (let i = 0; i < 20; i++) v = { n: v }; return rec(s, { a: v }); }],
    ["escape-heavy text (quotes, newlines, control characters)", (s) => rec(`${'"'.repeat(2_000)}${"\n".repeat(2_000)}${"\u0001".repeat(500)}${s}`)],
    ["multibyte text (2-, 3- and 4-byte UTF-8)", (s) => rec(`${"é".repeat(3_000)}${"€".repeat(3_000)}${"😀".repeat(3_000)}${s}`)],
  ];
  it("the two limits are independent constants, not a ratio (documented values)", () => {
    expect([RESULT_MAX_CANONICAL_BYTES, DB_RESULT_MAX_BYTES, USAGE_MAX_CANONICAL_BYTES, DB_USAGE_MAX_BYTES]).toEqual([524_288, 1_048_576, 8_192, 16_384]);
  });
  it.each(structures)("result boundary, %s: exactly the runtime maximum is accepted, one byte more is rejected", (_n, build) => {
    expect(validateBriefAnalysisResult(fitted(RESULT_MAX_CANONICAL_BYTES, build)).ok).toBe(true);
    expect(validateBriefAnalysisResult(fitted(RESULT_MAX_CANONICAL_BYTES + 1, build))).toEqual({ ok: false, code: "RESULT_TOO_LARGE" });
  });
  it("one byte below the maximum is accepted", () => {
    expect(validateBriefAnalysisResult(fitted(RESULT_MAX_CANONICAL_BYTES - 1, (s) => rec(s))).ok).toBe(true);
  });
  it("usage boundary: exactly the runtime maximum is accepted, one byte more is rejected", () => {
    const u = (n: number) => { const base = bytes({ model: "m", blob: "" }); return { model: "m", blob: "x".repeat(n - base) }; };
    expect(bytes(u(USAGE_MAX_CANONICAL_BYTES))).toBe(USAGE_MAX_CANONICAL_BYTES);
    expect(validateUsageMetadata(u(USAGE_MAX_CANONICAL_BYTES)).ok).toBe(true);
    expect(validateUsageMetadata(u(USAGE_MAX_CANONICAL_BYTES + 1))).toEqual({ ok: false, code: "USAGE_TOO_LARGE" });
  });
  it("the runtime limit counts UTF-8 BYTES of the escaped canonical text, not characters", () => {
    const chars = Math.floor(RESULT_MAX_CANONICAL_BYTES / 3) + 100; // fewer characters than the byte limit, more bytes than it
    expect(chars).toBeLessThan(RESULT_MAX_CANONICAL_BYTES);
    expect(validateBriefAnalysisResult(rec("€".repeat(chars)))).toEqual({ ok: false, code: "RESULT_TOO_LARGE" });
    const quotes = Math.floor(RESULT_MAX_CANONICAL_BYTES / 2) + 100; // each '"' escapes to 2 bytes
    expect(validateBriefAnalysisResult(rec('"'.repeat(quotes)))).toEqual({ ok: false, code: "RESULT_TOO_LARGE" });
  });
  it("an oversize result is rejected as INVALID_INPUT and is never truncated or stored", async () => {
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ output: rec("x".repeat(RESULT_MAX_CANONICAL_BYTES)) }))).toEqual({ kind: "INVALID_INPUT", code: "RESULT_TOO_LARGE" });
    expect(f.rows()).toHaveLength(0);
  });
  it("the canonical text is NOT the database representation: a number such as 1e300 is 6 bytes canonically but is rendered in full by jsonb (so no fixed ratio can be claimed)", () => {
    expect(canonicalSerialize(1e300)).toBe("1e+300");
    expect(canonicalSerialize(1e300).length).toBe(6);
  });
});

describe("P2-D4 / F9: a database payload-size constraint violation is confirmed, non-retryable, and never mistaken for contention", () => {
  it("result payload constraint -> CHECKPOINT_CONSTRAINT_VIOLATION (permanent for this payload, not retryable)", async () => {
    const f = makeFake({ behaviors: ["constraintResult"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "CHECKPOINT_CONSTRAINT_VIOLATION", constraint: "RESULT_PAYLOAD", errorCode: "SQLSTATE_23514" });
    expect(classifyCheckpointOutcome(out)).toEqual({ category: "CONSTRAINT", permanentValidationFailure: true, retryable: false, confirmedNotPersistedByThisCall: true, originalCommitAmbiguous: false });
    expect(f.rows()).toHaveLength(0);
    expect(f.txOptions).toHaveLength(1); // no retry loop
  });
  it("usage payload constraint -> CHECKPOINT_CONSTRAINT_VIOLATION", async () => {
    const f = makeFake({ behaviors: ["constraintUsage"] });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT())).toMatchObject({ kind: "CHECKPOINT_CONSTRAINT_VIOLATION", constraint: "USAGE_PAYLOAD" });
  });
  it("a 23514 that does not name a checkpoint constraint is NOT assumed to be a payload failure", async () => {
    const f = makeFake({ behaviors: ["constraintForeign"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "UNEXPECTED_FAILURE", errorCode: "SQLSTATE_23514" });
    expect(classifyCheckpointOutcome(out).permanentValidationFailure).toBe(false);
  });
  it("sanitized diagnostics name the constraint kind and code only", async () => {
    const out = await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["constraintResult"] }).db, INPUT());
    const text = JSON.stringify(toSanitizedCheckpointDiagnostic("job-1", out));
    expect(text).toContain("RESULT_PAYLOAD");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("check constraint");
  });
});

describe("P2-D4 / F11: application recovery limits versus the database integrity ceiling", () => {
  it("1000 is only the database ceiling; the approved application limits are exported separately", () => {
    expect(DB_PUBLISH_ATTEMPTS_CEILING).toBe(1000);
    expect(APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS).toBe(20);
    expect(APPLICATION_MAX_PUBLISH_ATTEMPTS_PER_EPISODE).toBe(3);
    expect(RECOVERY_LEASE_SECONDS).toBe(120);
    expect(RECOVERY_MAX_BACKOFF_MINUTES).toBe(30);
    expect(RECOVERY_DEADLINE_HOURS).toBe(24);
    expect(APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS).toBeLessThan(DB_PUBLISH_ATTEMPTS_CEILING);
  });
  it("checkpoint-resolution attempts are a separate budget from publication attempts", () => {
    expect(MAX_RESOLUTION_ATTEMPTS).not.toBe(APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS);
    expect(MAX_RESOLUTION_ATTEMPTS).toBe(3);
  });
  it("read validation enforces only the database ceiling (the 20-attempt policy belongs to the P2.2 recovery code)", () => {
    expect(validateCheckpointRow(validRow({ publishAttempts: 1000 })).kind).toBe("VALID_PENDING");
    expect(validateCheckpointRow(validRow({ publishAttempts: 1001 }))).toEqual({ kind: "CORRUPT", code: "BOOKKEEPING_INVALID" });
  });
});

describe("P2-D4 / F12: Prisma / PostgreSQL error classification (supported shapes only)", () => {
  it.each([
    ["55P03", "SQLSTATE_55P03"],
    ["40P01", "SQLSTATE_40P01"],
    ["40001", "SQLSTATE_40001"],
  ])("direct SQLSTATE %s in Prisma meta.code (raw-query shape, code P2010) -> TRANSIENT", (st, code) => {
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2010", st))).toEqual({ cls: "TRANSIENT", code });
  });
  it("SQLSTATE carried only in the message ('Code: `XXXXX`') -> TRANSIENT, with no meta", () => {
    expect(classifyDbError(messageErr("40001"))).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_40001" });
    expect(classifyDbError(messageErr("55P03", "PrismaClientKnownRequestError"))).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_55P03" });
  });
  it("the nested SQLSTATE wins over the generic Prisma code (P2010 is not collapsed to PRISMA_P2010)", () => {
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2010", "40P01")).code).toBe("SQLSTATE_40P01");
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2010", "22021"))).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_22021" });
  });
  it.each(["P2028", "P2034"])("Prisma %s -> TRANSIENT", (c) => {
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", c))).toEqual({ cls: "TRANSIENT", code: `PRISMA_${c}` });
  });
  it.each(["P1001", "P1002", "P1008", "P1017", "P2024"])("Prisma known-request code %s -> CONNECTION (retryable, not result loss)", (c) => {
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", c))).toEqual({ cls: "CONNECTION", code: `PRISMA_${c}` });
  });
  it("PrismaClientInitializationError carries its code in `errorCode` -> CONNECTION", () => {
    expect(classifyDbError(initErr("P1001"))).toEqual({ cls: "CONNECTION", code: "PRISMA_P1001" });
    expect(classifyDbError(initErr("P1017"))).toEqual({ cls: "CONNECTION", code: "PRISMA_P1017" });
  });
  it("connection-class SQLSTATEs (08xxx, 57P01-3) -> CONNECTION", () => {
    for (const st of ["08006", "08001", "57P01", "57P02", "57P03"]) expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2010", st))).toEqual({ cls: "CONNECTION", code: `SQLSTATE_${st}` });
  });
  it("a check violation naming a checkpoint constraint -> CONSTRAINT (kind from the constraint name)", () => {
    expect(classifyDbError(messageErr("23514", "PrismaClientUnknownRequestError", "BriefAnalysisResultCheckpoint_result_payload"))).toEqual({ cls: "CONSTRAINT", code: "SQLSTATE_23514", constraint: "RESULT_PAYLOAD" });
    expect(classifyDbError(messageErr("23514", "PrismaClientUnknownRequestError", "BriefAnalysisResultCheckpoint_usage_payload"))).toMatchObject({ constraint: "USAGE_PAYLOAD" });
    expect(classifyDbError(messageErr("23514", "PrismaClientUnknownRequestError", "BriefAnalysisResultCheckpoint_hash_format"))).toMatchObject({ cls: "CONSTRAINT", constraint: "OTHER_CHECKPOINT_CHECK" });
    const nested = Object.assign(new Error("raw"), { name: "PrismaClientKnownRequestError", code: "P2010", meta: { code: "23514", message: 'violates check constraint "BriefAnalysisResultCheckpoint_result_payload"' } });
    expect(classifyDbError(nested)).toMatchObject({ cls: "CONSTRAINT", constraint: "RESULT_PAYLOAD" });
  });
  it("known NON-retryable / non-transient conditions are not transient: foreign check, unique, FK, generic Prisma codes", () => {
    expect(classifyDbError(messageErr("23514", "PrismaClientUnknownRequestError", "SomeOtherTable_check")).cls).toBe("UNKNOWN");
    expect(classifyDbError(messageErr("23514", "PrismaClientUnknownRequestError", "BriefAnalysisResultCheckpoint_not_a_real_one")).cls).toBe("UNKNOWN");
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2010", "23505"))).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_23505" });
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2010", "23503"))).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_23503" });
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2002"))).toEqual({ cls: "UNKNOWN", code: "PRISMA_P2002" });
  });
  it("unknown errors are never classified as confirmed permanent failures or as retryable", () => {
    for (const e of [dbErr("PrismaClientUnknownRequestError", "P9999"), new TypeError("boom"), { weird: true }, "boom", null, undefined, 42]) {
      expect(["UNKNOWN"]).toContain(classifyDbError(e).cls);
    }
    expect(classifyDbError("boom")).toEqual({ cls: "UNKNOWN", code: "NON_ERROR_THROWN" });
  });
  it("classification never echoes message text, SQL, constraint text or metadata", () => {
    const errs = [dbErr("PrismaClientKnownRequestError", "P2010", "55P03"), messageErr("23514", "PrismaClientUnknownRequestError", "BriefAnalysisResultCheckpoint_result_payload"), initErr("P1001"), dbErr("X", "P9")];
    for (const e of errs) {
      const text = JSON.stringify(classifyDbError(e));
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("check constraint");
    }
  });
  it("initial-attempt mapping: transient and connection errors -> TRANSIENT_DB_FAILURE (retryable, not result loss); unknown -> UNEXPECTED_FAILURE (not permanent)", async () => {
    expect(await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["lockTimeoutInside"] }).db, INPUT())).toEqual({ kind: "TRANSIENT_DB_FAILURE", errorCode: "SQLSTATE_55P03" });
    expect(await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["unreachable"] }).db, INPUT())).toEqual({ kind: "TRANSIENT_DB_FAILURE", errorCode: "PRISMA_P1001" });
    expect(await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["connectionInside"] }).db, INPUT())).toEqual({ kind: "TRANSIENT_DB_FAILURE", errorCode: "PRISMA_P1017" });
    const unknown = await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["unknownInside"] }).db, INPUT());
    expect(unknown.kind).toBe("UNEXPECTED_FAILURE");
    expect(classifyCheckpointOutcome(unknown).permanentValidationFailure).toBe(false);
  });
  it("errors during unresolved-commit resolution never become confirmed failures of any class", async () => {
    for (const second of ["lockTimeoutInside", "unreachable", "connectionInside", "unknownInside"] as Behavior[]) {
      const f = makeFake({ behaviors: ["commitThenThrow", second, second, second] });
      expect((await persistBriefAnalysisCheckpoint(f.db, INPUT())).kind).toBe("UNRESOLVED_COMMIT_OUTCOME");
    }
  });
});


// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A.4A.P2.1-Fix2 additions
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
const SENTINEL = { unstorable: "USAGE_EVIDENCE_NOT_STORABLE" };
const base = (over: Record<string, unknown> = {}) => ({ model: "claude-test", inputTokens: 120, outputTokens: 45, ...over });

describe("V1-D1: optional cache counts are provider-compatible (absent / null = zero for assessment only)", () => {
  it("valid usage with both cache counts ABSENT is COMPLETE", () => {
    expect(assessUsageEvidence(7, base())).toEqual({ status: "COMPLETE", reason: "OK", publicationEligible: true });
  });
  it("valid usage with both cache counts NULL is COMPLETE (the shape claudeProvider.ts produces for a response without cache fields)", () => {
    expect(assessUsageEvidence(7, base({ cacheCreationInputTokens: null, cacheReadInputTokens: null }))).toMatchObject({ status: "COMPLETE", publicationEligible: true });
  });
  it.each([
    ["absent creation, null read", { cacheReadInputTokens: null }],
    ["null creation, absent read", { cacheCreationInputTokens: null }],
    ["absent creation, explicit zero read", { cacheReadInputTokens: 0 }],
    ["null creation, explicit zero read", { cacheCreationInputTokens: null, cacheReadInputTokens: 0 }],
    ["explicit zero creation, null read", { cacheCreationInputTokens: 0, cacheReadInputTokens: null }],
  ])("mixed absent / null / explicit-zero cache counts (%s) are COMPLETE", (_n, extra) => {
    expect(assessUsageEvidence(7, base(extra))).toMatchObject({ status: "COMPLETE", publicationEligible: true });
  });
  it("explicit valid positive cache-read usage is COMPLETE (and cache creation absent)", () => {
    expect(assessUsageEvidence(7, base({ cacheReadInputTokens: 10 }))).toMatchObject({ status: "COMPLETE", publicationEligible: true });
    expect(assessUsageEvidence(7, base({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 10 }))).toMatchObject({ status: "COMPLETE" });
  });
  it("a missing input count, a missing output count and entirely missing usage are never publishable", () => {
    expect(assessUsageEvidence(7, { model: "m", outputTokens: 1 })).toMatchObject({ status: "INCOMPLETE", reason: "TOKEN_COUNT_MISSING", publicationEligible: false });
    expect(assessUsageEvidence(7, { model: "m", inputTokens: 1 })).toMatchObject({ status: "INCOMPLETE", reason: "TOKEN_COUNT_MISSING", publicationEligible: false });
    expect(assessUsageEvidence(7, undefined)).toMatchObject({ status: "MISSING", publicationEligible: false });
  });
  it.each([
    ["negative creation", { cacheCreationInputTokens: -1 }],
    ["negative read", { cacheReadInputTokens: -1 }],
    ["fractional read", { cacheReadInputTokens: 1.5 }],
    ["NaN creation", { cacheCreationInputTokens: NaN }],
    ["Infinity read", { cacheReadInputTokens: Infinity }],
    ["unsafe-integer read", { cacheReadInputTokens: Number.MAX_SAFE_INTEGER + 2 }],
    ["string creation (never coerced)", { cacheCreationInputTokens: "0" }],
    ["string read", { cacheReadInputTokens: "5" }],
    ["boolean read", { cacheReadInputTokens: false }],
    ["object read", { cacheReadInputTokens: {} }],
  ])("a PRESENT invalid cache count (%s) is MALFORMED, and wins over an INCOMPLETE input count", (_n, extra) => {
    expect(assessUsageEvidence(7, base(extra))).toEqual({ status: "MALFORMED", reason: "TOKEN_COUNT_INVALID", publicationEligible: false });
    expect(assessUsageEvidence(7, { model: "m", outputTokens: 1, ...extra })).toMatchObject({ status: "MALFORMED" });
  });
  it("strings are never coerced into numbers for the mandatory counts either", () => {
    expect(assessUsageEvidence(7, base({ inputTokens: "120" }))).toMatchObject({ status: "MALFORMED", reason: "TOKEN_COUNT_INVALID" });
    expect(assessUsageEvidence(7, base({ outputTokens: "45" }))).toMatchObject({ status: "MALFORMED", reason: "TOKEN_COUNT_INVALID" });
  });
  it.each([
    ["cache counts absent", {}],
    ["cache counts null", { cacheCreationInputTokens: null, cacheReadInputTokens: null }],
    ["mixed absent / null", { cacheReadInputTokens: null }],
    ["explicit zero cache counts", { cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }],
  ])("VERIFIED_ZERO with explicit zero input / output and %s", (_n, extra) => {
    expect(assessUsageEvidence(0, { model: "m", inputTokens: 0, outputTokens: 0, ...extra })).toEqual({ status: "VERIFIED_ZERO", reason: "OK", publicationEligible: true });
  });
  it("zero credits with missing mandatory evidence never qualifies as VERIFIED_ZERO", () => {
    for (const usage of [undefined, {}, { model: "m" }, { model: "m", inputTokens: 0 }, { model: "m", outputTokens: 0 }, { model: "m", inputTokens: null, outputTokens: 0 }, { inputTokens: 0, outputTokens: 0 }]) {
      expect(assessUsageEvidence(0, usage).publicationEligible).toBe(false);
    }
  });
  it("both credit contradiction cases remain MALFORMED with cache counts absent or null", () => {
    expect(assessUsageEvidence(0, base())).toEqual({ status: "MALFORMED", reason: "CREDITS_CONTRADICT_USAGE", publicationEligible: false });
    expect(assessUsageEvidence(0, { model: "m", inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 3 })).toMatchObject({ status: "MALFORMED", reason: "CREDITS_CONTRADICT_USAGE" });
    expect(assessUsageEvidence(2, { model: "m", inputTokens: 0, outputTokens: 0 })).toMatchObject({ status: "MALFORMED", reason: "CREDITS_CONTRADICT_USAGE" });
    expect(assessUsageEvidence(2, { model: "m", inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: null, cacheReadInputTokens: null })).toMatchObject({ status: "MALFORMED", reason: "CREDITS_CONTRADICT_USAGE" });
  });
  it("the module documents that the contradiction rule rests on the currently configured positive pricing rates", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisCheckpoint.ts"), "utf8");
    expect(src).toMatch(/CURRENTLY CONFIGURED/);
    expect(src).toMatch(/zero-rate/);
  });
  it("the original null / absent cache representation is preserved verbatim in the stored row and in the hash (never rewritten to zero)", async () => {
    for (const usage of [base(), base({ cacheCreationInputTokens: null, cacheReadInputTokens: null }), base({ cacheReadInputTokens: null }), base({ cacheCreationInputTokens: 0, cacheReadInputTokens: 4 })]) {
      const f = makeFake();
      expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage }))).toMatchObject({ kind: "CREATED", usageEvidence: "COMPLETE", publicationEligible: true });
      expect(f.row()!.usageMetadataJson).toStrictEqual(usage);
      expect(f.row()!.resultSha256).toBe(computeResultSha256({ jobId: "job-1", inputSnapshotSha256: computeInputSnapshotSha256(SNAPSHOT), result: OUTPUT as never, actualCreditsUsed: 7, usageMetadata: usage }));
    }
    // different cache representations are different immutable evidence
    expect(computeResultSha256({ jobId: "j", inputSnapshotSha256: "a".repeat(64), result: OUTPUT as never, actualCreditsUsed: 7, usageMetadata: base() }))
      .not.toBe(computeResultSha256({ jobId: "j", inputSnapshotSha256: "a".repeat(64), result: OUTPUT as never, actualCreditsUsed: 7, usageMetadata: base({ cacheReadInputTokens: 0 }) }));
  });
  it.each([
    ["absent cache counts", base(), 7, "COMPLETE"],
    ["null cache counts", base({ cacheCreationInputTokens: null, cacheReadInputTokens: null }), 7, "COMPLETE"],
    ["explicit positive cache read", base({ cacheReadInputTokens: 9 }), 7, "COMPLETE"],
    ["verified zero with absent cache counts", { model: "m", inputTokens: 0, outputTokens: 0 }, 0, "VERIFIED_ZERO"],
    ["missing output", { model: "m", inputTokens: 3 }, 7, "INCOMPLETE"],
    ["invalid present cache count", base({ cacheReadInputTokens: -1 }), 7, "MALFORMED"],
  ])("creation, equivalent replay and validated read report the SAME verdict (%s)", async (_n, usage, credits, status) => {
    const f = makeFake();
    const eligible = status === "COMPLETE" || status === "VERIFIED_ZERO";
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage, actualCreditsUsed: credits }))).toMatchObject({ kind: "CREATED", usageEvidence: status, publicationEligible: eligible });
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage, actualCreditsUsed: credits }))).toMatchObject({ kind: "EXISTING_EQUIVALENT", usageEvidence: status, publicationEligible: eligible });
    const v = validateCheckpointRow(f.row()!);
    expect(v.kind).toBe("VALID_PENDING");
    if (v.kind === "VALID_PENDING") {
      expect(v.checkpoint.usageEvidence.status).toBe(status);
      expect(requirePublicationEligibility(v.checkpoint).eligible).toBe(eligible);
    }
  });
});

describe("V1-D2: immutable sanitized malformed-usage sentinel", () => {
  const UNSTORABLE: Array<[string, unknown]> = [
    ["JSON null", null],
    ["an array", [1, 2]],
    ["a scalar", 5],
    ["an object containing NaN", { model: "m", inputTokens: NaN }],
    ["an oversize object", { model: "m", blob: "x".repeat(USAGE_MAX_CANONICAL_BYTES + 1) }],
    ["a reserved-key object with a different value", { unstorable: "something else" }],
    ["valid usage carrying the reserved key", { ...USAGE, unstorable: "x" }],
    ["the sentinel plus extra keys", { unstorable: USAGE_NOT_STORABLE_CODE, extra: 1 }],
  ];
  it("the sentinel constants and helpers are exact", () => {
    expect(UNSTORABLE_USAGE_KEY).toBe("unstorable");
    expect(USAGE_NOT_STORABLE_CODE).toBe("USAGE_EVIDENCE_NOT_STORABLE");
    expect(unstorableUsageSentinel()).toEqual(SENTINEL);
    expect(unstorableUsageSentinel()).not.toBe(unstorableUsageSentinel()); // a fresh object each time
    expect(isUnstorableUsageSentinel(SENTINEL)).toBe(true);
    for (const v of [{ unstorable: "x" }, { ...SENTINEL, extra: 1 }, {}, null, undefined, [], "unstorable", { unstorable: USAGE_NOT_STORABLE_CODE.toLowerCase() }]) expect(isUnstorableUsageSentinel(v)).toBe(false);
  });
  it.each(UNSTORABLE)("unstorable usage (%s) produces the sentinel and the original is not retained", async (_n, usage) => {
    const f = makeFake();
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage }))).toMatchObject({ kind: "CREATED", usageEvidence: "MALFORMED", publicationEligible: false });
    expect(f.row()!.usageMetadataJson).toStrictEqual(SENTINEL);
    expect(JSON.stringify(f.row())).not.toContain("something else");
    expect(JSON.stringify(f.row()!.usageMetadataJson).length).toBeLessThan(80);
  });
  it("original invalid or oversized usage content (including a secret) is never retained anywhere in the row", async () => {
    const f = makeFake();
    await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: { model: "m", leaked: "LEAK-MARKER-123", blob: "x".repeat(USAGE_MAX_CANONICAL_BYTES + 1) } }));
    const row = JSON.stringify(f.row());
    expect(row).not.toContain("LEAK-MARKER-123");
    expect(f.row()!.usageMetadataJson).toStrictEqual(SENTINEL);
    expect(f.row()!.lastErrorCode).toBeNull();
  });
  it("the sentinel is classified MALFORMED and stays ineligible", () => {
    expect(assessUsageEvidence(7, SENTINEL)).toEqual({ status: "MALFORMED", reason: "USAGE_NOT_STORABLE", publicationEligible: false });
    expect(assessUsageEvidence(0, SENTINEL).publicationEligible).toBe(false);
    const c = pendingOf(rowWithUsage(SENTINEL, 7));
    expect(requirePublicationEligibility(c)).toEqual({ eligible: false, status: "MALFORMED", reason: "USAGE_NOT_STORABLE" });
  });
  it("the sentinel survives persistence and validated reading (row, load path and gate)", async () => {
    const f = makeFake();
    await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: null }));
    const v = validateCheckpointRow(f.row()!);
    expect(v.kind).toBe("VALID_PENDING");
    if (v.kind === "VALID_PENDING") {
      expect(v.checkpoint.usageMetadata).toEqual(SENTINEL);
      expect(v.checkpoint.usageEvidence).toEqual({ status: "MALFORMED", reason: "USAGE_NOT_STORABLE", publicationEligible: false });
    }
    const out = await (f.db as never as { $transaction: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> }).$transaction((tx) => loadValidatedBriefAnalysisCheckpoint(tx, "job-1"));
    expect(out).toMatchObject({ kind: "VALID_PENDING", checkpoint: { usageEvidence: { status: "MALFORMED" } } });
  });
  it("overwriting lastErrorCode (mutable recovery bookkeeping) never erases the MALFORMED classification", async () => {
    const f = makeFake();
    await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: [1] }));
    for (const code of ["SQLSTATE_55P03", "PRISMA_P2034", "RECOVERY_RETRY", null]) {
      const row = { ...f.row()!, lastErrorCode: code } as Row;
      const v = validateCheckpointRow(row);
      expect(v.kind).toBe("VALID_PENDING");
      if (v.kind === "VALID_PENDING") expect(v.checkpoint.usageEvidence).toMatchObject({ status: "MALFORMED", publicationEligible: false });
    }
  });
  it("missing usage (SQL NULL) and the sentinel are different immutable representations with different hashes", async () => {
    const args = { jobId: "job-1", inputSnapshotSha256: computeInputSnapshotSha256(SNAPSHOT), result: OUTPUT as never, actualCreditsUsed: 7 };
    expect(computeResultSha256({ ...args, usageMetadata: undefined })).not.toBe(computeResultSha256({ ...args, usageMetadata: SENTINEL }));
    const a = makeFake();
    const b = makeFake();
    await persistBriefAnalysisCheckpoint(a.db, INPUT({ usageMetadata: undefined }));
    await persistBriefAnalysisCheckpoint(b.db, INPUT({ usageMetadata: null }));
    expect(a.row()!.resultSha256).not.toBe(b.row()!.resultSha256);
    expect(a.row()!.usageMetadataJson).toBeNull();
    expect(b.row()!.usageMetadataJson).toStrictEqual(SENTINEL);
  });
  it("equivalent sentinel replay is idempotent: different unstorable inputs share the one sanitized representation (documented)", async () => {
    const f = makeFake();
    await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: null }));
    const before = JSON.stringify(f.row());
    for (const usage of [[1, 2], 5, { unstorable: "x" }, SENTINEL]) {
      expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: usage }))).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "NONE", usageEvidence: "MALFORMED", publicationEligible: false });
    }
    expect(JSON.stringify(f.row())).toBe(before);
    expect(f.rows()).toHaveLength(1);
  });
  it("missing-versus-sentinel replay is NOT treated as equivalent (CONFLICT, no overwrite) in either direction", async () => {
    const a = makeFake();
    await persistBriefAnalysisCheckpoint(a.db, INPUT({ usageMetadata: null })); // sentinel first
    const beforeA = JSON.stringify(a.row());
    expect(await persistBriefAnalysisCheckpoint(a.db, INPUT({ usageMetadata: undefined }))).toMatchObject({ kind: "CONFLICT" });
    expect(JSON.stringify(a.row())).toBe(beforeA);
    const b = makeFake();
    await persistBriefAnalysisCheckpoint(b.db, INPUT({ usageMetadata: undefined })); // missing first
    const beforeB = JSON.stringify(b.row());
    expect(await persistBriefAnalysisCheckpoint(b.db, INPUT({ usageMetadata: null }))).toMatchObject({ kind: "CONFLICT" });
    expect(JSON.stringify(b.row())).toBe(beforeB);
  });
  it("tampered sentinel / hash combinations fail validation", () => {
    // sentinel stored, hash computed for NO usage
    expect(validateCheckpointRow(validRow({ usageMetadataJson: SENTINEL as never, resultSha256: rowWithUsage(undefined).resultSha256 }))).toEqual({ kind: "CORRUPT", code: "RESULT_HASH_MISMATCH" });
    // SQL NULL stored, hash computed for the sentinel
    expect(validateCheckpointRow(validRow({ usageMetadataJson: null as never, resultSha256: rowWithUsage(SENTINEL).resultSha256 }))).toEqual({ kind: "CORRUPT", code: "RESULT_HASH_MISMATCH" });
    // complete usage hash, sentinel stored
    expect(validateCheckpointRow(validRow({ usageMetadataJson: SENTINEL as never }))).toEqual({ kind: "CORRUPT", code: "RESULT_HASH_MISMATCH" });
    // reserved key in any non-exact shape is corruption, even with a consistent hash
    for (const bad of [{ unstorable: "other" }, { ...SENTINEL, extra: 1 }, { ...USAGE, unstorable: "x" }]) {
      expect(validateCheckpointRow(rowWithUsage(bad)).kind).toBe("CORRUPT");
      expect(validateCheckpointRow(rowWithUsage(bad))).toEqual({ kind: "CORRUPT", code: "USAGE_INVALID" });
    }
    // an intact sentinel row validates
    expect(validateCheckpointRow(rowWithUsage(SENTINEL)).kind).toBe("VALID_PENDING");
  });
  it("reserved sentinel-shaped external input cannot bypass validation or reach publication eligibility", async () => {
    expect(validateUsageMetadata({ unstorable: "x" })).toEqual({ ok: false, code: "USAGE_RESERVED_KEY" });
    expect(validateUsageMetadata({ ...USAGE, unstorable: USAGE_NOT_STORABLE_CODE })).toEqual({ ok: false, code: "USAGE_RESERVED_KEY" });
    expect(validateUsageMetadata(SENTINEL)).toEqual({ ok: true, value: SENTINEL });
    const f = makeFake();
    // complete provider usage cannot smuggle the key to stay COMPLETE
    expect(await persistBriefAnalysisCheckpoint(f.db, INPUT({ usageMetadata: { ...USAGE, unstorable: "anything" } }))).toMatchObject({ kind: "CREATED", usageEvidence: "MALFORMED", publicationEligible: false });
    expect(f.row()!.usageMetadataJson).toStrictEqual(SENTINEL);
    // the exact sentinel supplied externally is just the same ineligible sentinel
    const g = makeFake();
    expect(await persistBriefAnalysisCheckpoint(g.db, INPUT({ usageMetadata: SENTINEL }))).toMatchObject({ kind: "CREATED", usageEvidence: "MALFORMED", publicationEligible: false });
  });
  it("the module no longer writes lastErrorCode and still never writes publishAttempts", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisCheckpoint.ts"), "utf8");
    const createCall = src.slice(src.indexOf("briefAnalysisResultCheckpoint.create"), src.indexOf("briefAnalysisResultCheckpoint.create") + 900);
    expect(createCall).not.toContain("lastErrorCode");
    expect(createCall).not.toContain("publishAttempts");
  });
});

describe("V1-D3: ambiguous checkpoint outcomes keep the original ambiguity", () => {
  const deterministic: Array<[string, CheckpointOutcome]> = [
    ["OWNERSHIP_LOST", { kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" }],
    ["WRONG_STAGE", { kind: "WRONG_STAGE" }],
    ["INPUT_PROVENANCE_MISMATCH", { kind: "INPUT_PROVENANCE_MISMATCH" }],
    ["CONFLICT", { kind: "CONFLICT", existingResultSha256: "a", attemptedResultSha256: "b" }],
    ["CORRUPT_EXISTING", { kind: "CORRUPT_EXISTING", code: "RESULT_HASH_MISMATCH" }],
    ["UNSUPPORTED_SCHEMA_VERSION", { kind: "UNSUPPORTED_SCHEMA_VERSION" }],
    ["EXISTING_TERMINAL", { kind: "EXISTING_TERMINAL", state: "PUBLISHED" }],
    ["INVALID_INPUT", { kind: "INVALID_INPUT", code: "INPUT_SNAPSHOT_INVALID" }],
  ];
  it.each(deterministic)("policy: %s is confirmed absence only when the original attempt was NOT ambiguous", (_k, o) => {
    expect(classifyCheckpointOutcome(o)).toMatchObject({ confirmedNotPersistedByThisCall: true, originalCommitAmbiguous: false });
    const tagged = { ...o, afterAmbiguity: true } as CheckpointOutcome;
    expect(classifyCheckpointOutcome(tagged)).toMatchObject({ confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true, retryable: false });
  });
  it("policy: persisted outcomes are never 'confirmed not persisted'; the resolution path is reported as ambiguous", () => {
    for (const resolution of ["NONE", "COMMIT_CONFIRMED_AFTER_AMBIGUITY", "ABSENCE_CONFIRMED_THEN_PERSISTED"] as const) {
      const p = classifyCheckpointOutcome({ kind: "CREATED", resolution, resultSha256: "a", usageEvidence: "COMPLETE", publicationEligible: true });
      expect(p).toMatchObject({ category: "CONFIRMED_PERSISTED", confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: resolution !== "NONE" });
    }
  });
  it("initial confirmed ownership loss: no ambiguity marker, confirmed absence", async () => {
    const f = makeFake({ jobs: [{ ...JOB, status: "FAILED" }] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "OWNERSHIP_LOST", reason: "JOB_NOT_RUNNING" });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ confirmedNotPersistedByThisCall: true, originalCommitAmbiguous: false });
    expect(f.txOptions).toHaveLength(1);
  });
  it("initial confirmed constraint failure: confirmed absence, not ambiguous, no retry", async () => {
    const f = makeFake({ behaviors: ["constraintResult"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "CHECKPOINT_CONSTRAINT_VIOLATION" });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ confirmedNotPersistedByThisCall: true, originalCommitAmbiguous: false });
    expect(f.txOptions).toHaveLength(1);
  });
  it("initial commit succeeds but the acknowledgement is lost: confirmed PERSISTENCE (not absence) with the resolution path", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ category: "CONFIRMED_PERSISTED", confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true });
  });
  it("ownership loss during resolution AFTER the original actually committed: the row exists, and the outcome is tagged, never confirmed absence", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow"], beforeTx: (n, jobs) => { if (n === 1) jobs.set("job-1", { ...JOB, lockedBy: "worker-Z:ep3" }); } });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH", afterAmbiguity: true });
    expect(f.rows()).toHaveLength(1); // the possibly-committed checkpoint really is there: "not persisted" would have been false
    expect(classifyCheckpointOutcome(out)).toMatchObject({ category: "OWNERSHIP_LOST", confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true, permanentValidationFailure: false });
  });
  it("conflict during resolution is tagged and never overwrites", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow"], checkpoints: [rowWithUsage(USAGE, 50)] });
    const before = JSON.stringify(f.row());
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "CONFLICT", afterAmbiguity: true });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true });
    expect(JSON.stringify(f.row())).toBe(before);
  });
  it("a corrupt existing checkpoint during resolution is tagged and never repaired", async () => {
    const corrupt = validRow({ resultSha256: "0".repeat(64) });
    const f = makeFake({ behaviors: ["commitThenThrow"], checkpoints: [corrupt] });
    const before = JSON.stringify(f.row());
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "CORRUPT_EXISTING", code: "RESULT_HASH_MISMATCH", afterAmbiguity: true });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true, permanentValidationFailure: true });
    expect(JSON.stringify(f.row())).toBe(before);
  });
  it("an existing terminal checkpoint during resolution is tagged and unchanged", async () => {
    const terminal = validRow({ state: "PUBLISHED" as never, resultJson: null, publishedAt: new Date() });
    const f = makeFake({ behaviors: ["commitThenThrow"], checkpoints: [terminal] });
    const before = JSON.stringify(f.row());
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "EXISTING_TERMINAL", state: "PUBLISHED", afterAmbiguity: true });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true });
    expect(JSON.stringify(f.row())).toBe(before);
  });
  it("an equivalent committed checkpoint discovered during resolution is idempotent success with the resolution path", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow", "unreachable", "ok"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" });
    expect(f.rows()).toHaveLength(1);
  });
  it("absence reliably established under synchronization: the same immutable result is persisted and reported with ABSENCE_CONFIRMED_THEN_PERSISTED", async () => {
    const f = makeFake({ behaviors: ["rollbackThenThrow"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toMatchObject({ kind: "CREATED", resolution: "ABSENCE_CONFIRMED_THEN_PERSISTED" });
    expect(f.rows()).toHaveLength(1);
    expect(f.log.indexOf("job.lock")).toBeLessThan(f.log.indexOf("cp.find")); // job-first locking preserved
  });
  it("a resolution transaction failure while the original outcome is ambiguous stays UNRESOLVED (ownership untouched, nothing deleted)", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow", "unreachable", "lockTimeoutInside", "connectionInside"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "UNRESOLVED_COMMIT_OUTCOME", resolutionAttempts: MAX_RESOLUTION_ATTEMPTS, lastErrorCode: "PRISMA_P1017" });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ category: "UNRESOLVED", confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true });
    expect(f.rows()).toHaveLength(1);
    expect(f.jobs.get("job-1")!.status).toBe("RUNNING");
  });
  it("resolution budget exhaustion and no fourth resolution attempt; publishAttempts is never mutated", async () => {
    const existing = validRow({ publishAttempts: 2 });
    const f = makeFake({ behaviors: ["commitThenThrow", "commitThenThrow", "commitThenThrow", "commitThenThrow", "commitThenThrow", "commitThenThrow"], checkpoints: [existing] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out.kind).toBe("UNRESOLVED_COMMIT_OUTCOME"); // every acknowledgement is lost, so even an existing equivalent row never confirms anything
    expect(f.txOptions).toHaveLength(1 + MAX_RESOLUTION_ATTEMPTS);
    const g = makeFake({ behaviors: ["rollbackThenThrow", "unreachable", "unreachable", "unreachable", "unreachable", "unreachable"] });
    const out2 = await persistBriefAnalysisCheckpoint(g.db, INPUT());
    expect(out2.kind).toBe("UNRESOLVED_COMMIT_OUTCOME");
    expect(g.txOptions).toHaveLength(1 + MAX_RESOLUTION_ATTEMPTS);
    expect(f.row()!.publishAttempts).toBe(2);
    expect(g.rows()).toHaveLength(0);
  });
  it("no outcome that was reached after an ambiguous original ever claims confirmedNotPersistedByThisCall = true", async () => {
    const scenarios: Array<() => Promise<CheckpointOutcome>> = [
      async () => persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["commitThenThrow"], beforeTx: (n, jobs) => { if (n === 1) jobs.set("job-1", { ...JOB, status: "FAILED" }); } }).db, INPUT()),
      async () => persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["commitThenThrow"], checkpoints: [rowWithUsage(USAGE, 50)] }).db, INPUT()),
      async () => persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["commitThenThrow"], checkpoints: [validRow({ schemaVersion: 9 })] }).db, INPUT()),
      async () => persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["commitThenThrow", "unreachable", "unreachable", "unreachable"] }).db, INPUT()),
      async () => persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["commitThenThrow"] }).db, INPUT()),
      async () => persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["rollbackThenThrow"] }).db, INPUT()),
    ];
    for (const run of scenarios) {
      const policy = classifyCheckpointOutcome(await run());
      expect(policy.originalCommitAmbiguous).toBe(true);
      expect(policy.confirmedNotPersistedByThisCall).toBe(false);
    }
  });
  it("sanitized diagnostics expose the ambiguity marker without payloads", async () => {
    const f = makeFake({ behaviors: ["commitThenThrow"], beforeTx: (n, jobs) => { if (n === 1) jobs.set("job-1", { ...JOB, lockedBy: "other" }); } });
    const d = toSanitizedCheckpointDiagnostic("job-1", await persistBriefAnalysisCheckpoint(f.db, INPUT()));
    expect(d).toMatchObject({ kind: "OWNERSHIP_LOST", afterAmbiguity: "true" });
    expect(JSON.stringify(d)).not.toContain(SECRET);
  });
  it("the module documents the P2.2 caller obligations for ambiguous outcomes", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisCheckpoint.ts"), "utf8");
    const flat = src.replace(/\n\s*\*\s*/g, " ");
    expect(flat).toMatch(/afterAmbiguity: true/);
    expect(flat).toMatch(/NOT proof that the ambiguity was resolved/);
    expect(flat).toMatch(/fenced validated read/);
  });
});

describe("V1-D4: Prisma error classification - message fallback is limited to recognized Prisma error shapes", () => {
  const plainWith = (text: string) => new Error(`${SECRET} Code: ${BT}${text}${BT}`);
  it.each(["PrismaClientKnownRequestError", "PrismaClientUnknownRequestError"])("message fallback applies to a recognized %s", (name) => {
    expect(classifyDbError(messageErr("55P03", name))).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_55P03" });
    expect(classifyDbError(messageErr("08006", name))).toEqual({ cls: "CONNECTION", code: "SQLSTATE_08006" });
  });
  it("an arbitrary Error whose message contains SQLSTATE-like text does NOT qualify as a database error", () => {
    for (const st of ["55P03", "40P01", "40001", "08006", "57P01", "23514"]) {
      const c = classifyDbError(plainWith(st));
      expect(c.cls).toBe("UNKNOWN");
      expect(c.code).not.toContain(st);
    }
  });
  it("other named errors (including PrismaClientValidationError / InitializationError) do not qualify through message text either", () => {
    for (const name of ["PrismaClientValidationError", "PrismaClientInitializationError", "TypeError", "DatabaseError", "Error"]) {
      expect(classifyDbError(messageErr("55P03", name)).cls).toBe("UNKNOWN");
    }
    expect(classifyDbError({ message: `Code: ${BT}55P03${BT}` }).cls).toBe("UNKNOWN");
    expect(classifyDbError({ name: "PrismaClientKnownRequestError" }).cls).toBe("UNKNOWN");
  });
  it("structured SQLSTATE evidence (meta.code) is honored WITHOUT any Prisma-specific name", () => {
    expect(classifyDbError({ meta: { code: "55P03" } })).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_55P03" });
    expect(classifyDbError(Object.assign(new Error("driver"), { name: "SomethingElse", meta: { code: "40P01" } }))).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_40P01" });
    expect(classifyDbError({ meta: { code: "08006" } })).toEqual({ cls: "CONNECTION", code: "SQLSTATE_08006" });
    expect(classifyDbError({ meta: { code: "not-a-sqlstate" } }).cls).toBe("UNKNOWN");
  });
  it("structured metadata takes precedence over message text", () => {
    const e = Object.assign(new Error(`first ${BT}x${BT}. Code: ${BT}57P01${BT}`), { name: "PrismaClientKnownRequestError", code: "P2010", meta: { code: "55P03" } });
    expect(classifyDbError(e)).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_55P03" });
  });
  it("the FIRST 'Code: `XXXXX`' in a recognized Prisma message wins (later quoted text, e.g. a failing-row echo, cannot change it)", () => {
    const e = Object.assign(new Error(`Raw query failed. Code: ${BT}55P03${BT}. Message: ${BT}detail Code: ${BT}23514${BT}${BT}`), { name: "PrismaClientUnknownRequestError" });
    expect(classifyDbError(e)).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_55P03" });
  });
  it("existing nested meta.code handling and initialization errorCode handling are preserved", () => {
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2010", "40001"))).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_40001" });
    expect(classifyDbError(initErr("P1001"))).toEqual({ cls: "CONNECTION", code: "PRISMA_P1001" });
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2034"))).toEqual({ cls: "TRANSIENT", code: "PRISMA_P2034" });
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2024"))).toEqual({ cls: "CONNECTION", code: "PRISMA_P2024" });
  });
  it("checkpoint constraint-name matching is exact (all ten names), quoted and not a substring match", () => {
    const names = ["schema_version", "credits_nonnegative", "attempts_range", "error_code_shape", "hash_format", "result_payload", "usage_payload", "pending_shape", "published_shape", "abandoned_shape"];
    for (const n of names) {
      const c = classifyDbError(messageErr("23514", "PrismaClientUnknownRequestError", `BriefAnalysisResultCheckpoint_${n}`));
      expect(c).toMatchObject({ cls: "CONSTRAINT", code: "SQLSTATE_23514", constraint: n === "result_payload" ? "RESULT_PAYLOAD" : n === "usage_payload" ? "USAGE_PAYLOAD" : "OTHER_CHECKPOINT_CHECK" });
    }
    for (const bad of ["XBriefAnalysisResultCheckpoint_result_payload", "BriefAnalysisResultCheckpoint_result_payload_extra", "BriefAnalysisResultCheckpoint_result", "briefanalysisresultcheckpoint_result_payload", "BriefAnalysisResultCheckpoint_pkey", "BriefAnalysisResultCheckpoint_jobId_fkey", "OtherTable_result_payload"]) {
      expect(classifyDbError(messageErr("23514", "PrismaClientUnknownRequestError", bad)).cls).toBe("UNKNOWN");
    }
    // the constraint text only counts as `check constraint "<name>"`
    const loose = Object.assign(new Error(`Code: ${BT}23514${BT} BriefAnalysisResultCheckpoint_result_payload`), { name: "PrismaClientUnknownRequestError" });
    expect(classifyDbError(loose).cls).toBe("UNKNOWN");
  });
  it("the first matching constraint wins; a later echoed constraint name cannot change the kind", () => {
    const e = Object.assign(new Error(`Code: ${BT}23514${BT} violates check constraint "BriefAnalysisResultCheckpoint_hash_format". Failing row: check constraint "BriefAnalysisResultCheckpoint_result_payload"`), { name: "PrismaClientUnknownRequestError" });
    expect(classifyDbError(e)).toMatchObject({ cls: "CONSTRAINT", constraint: "OTHER_CHECKPOINT_CHECK" });
  });
  it("an arbitrary non-Prisma error naming a checkpoint constraint is not a CONSTRAINT violation", () => {
    const e = new Error(`${SECRET} Code: ${BT}23514${BT} violates check constraint "BriefAnalysisResultCheckpoint_result_payload"`);
    expect(classifyDbError(e).cls).toBe("UNKNOWN");
  });
  it("structured meta carrying code 23514 and a checkpoint constraint message is a CONSTRAINT even without a Prisma name", () => {
    expect(classifyDbError({ meta: { code: "23514", message: 'violates check constraint "BriefAnalysisResultCheckpoint_usage_payload"' } })).toEqual({ cls: "CONSTRAINT", code: "SQLSTATE_23514", constraint: "USAGE_PAYLOAD" });
  });
  it("unknown and unrelated errors stay UNKNOWN and never echo message text", () => {
    for (const e of [new TypeError("boom"), { weird: true }, "boom", null, undefined, 42, plainWith("55P03"), dbErr("PrismaClientUnknownRequestError", "P9999")]) {
      const c = classifyDbError(e);
      expect(c.cls).toBe("UNKNOWN");
      expect(JSON.stringify(c)).not.toContain(SECRET);
    }
  });
  it("an initial arbitrary-message error is an UNEXPECTED_FAILURE (not transient, not permanent, not a constraint violation)", async () => {
    const out = await persistBriefAnalysisCheckpoint(makeFake({ behaviors: ["arbitraryMessageInside"] }).db, INPUT());
    expect(out.kind).toBe("UNEXPECTED_FAILURE");
    expect(classifyCheckpointOutcome(out)).toMatchObject({ permanentValidationFailure: false, originalCommitAmbiguous: false });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
  it("errors during unresolved commit resolution (including arbitrary-message errors) never become confirmed failures", async () => {
    for (const second of ["arbitraryMessageInside", "lockTimeoutInside", "unreachable", "connectionInside", "unknownInside", "constraintResult"] as Behavior[]) {
      // a deterministic constraint error needs a missing row to reach create(), so the original is rolled back (ambiguous) in that case
      const first: Behavior = second === "constraintResult" ? "rollbackThenThrow" : "commitThenThrow";
      const f = makeFake({ behaviors: [first, second, second, second] });
      const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
      expect(out.kind).toBe("UNRESOLVED_COMMIT_OUTCOME");
      expect(classifyCheckpointOutcome(out)).toMatchObject({ confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true });
      expect(JSON.stringify(out)).not.toContain(SECRET);
    }
  });
});


describe("Fix3: runtime-confirmed Prisma 5.22.0 create() CHECK-violation shape", () => {
  const Q = String.fromCharCode(92) + '"';
  const NAMES = ["schema_version", "credits_nonnegative", "attempts_range", "error_code_shape", "hash_format", "result_payload", "usage_payload", "pending_shape", "published_shape", "abandoned_shape"];
  const kindOf = (n: string) => (n === "result_payload" ? "RESULT_PAYLOAD" : n === "usage_payload" ? "USAGE_PAYLOAD" : "OTHER_CHECKPOINT_CHECK");

  it("the confirmed shape (Unknown request error, no code, no meta, escaped constraint quotes) classifies as a checkpoint CONSTRAINT violation", () => {
    const e = engineErr("23514", "BriefAnalysisResultCheckpoint_result_payload");
    expect((e as unknown as { code?: unknown }).code).toBeUndefined();
    expect((e as unknown as { meta?: unknown }).meta).toBeUndefined();
    expect(e.message).toContain(`check constraint ${Q}BriefAnalysisResultCheckpoint_result_payload${Q}`);
    expect(classifyDbError(e)).toEqual({ cls: "CONSTRAINT", code: "SQLSTATE_23514", constraint: "RESULT_PAYLOAD" });
  });
  it.each(NAMES)("every exact checkpoint constraint name (%s) is matched in the confirmed shape", (n) => {
    expect(classifyDbError(engineErr("23514", `BriefAnalysisResultCheckpoint_${n}`))).toEqual({ cls: "CONSTRAINT", code: "SQLSTATE_23514", constraint: kindOf(n) });
  });
  it("both PrismaClientUnknownRequestError and PrismaClientKnownRequestError (no meta) are recognized; the unescaped quote form is accepted too", () => {
    expect(classifyDbError(engineErr("23514", "BriefAnalysisResultCheckpoint_usage_payload", { name: "PrismaClientKnownRequestError" }))).toMatchObject({ cls: "CONSTRAINT", constraint: "USAGE_PAYLOAD" });
    const plain = Object.assign(new Error(`Error occurred during query execution: PostgresError { code: "23514", message: "violates check constraint "BriefAnalysisResultCheckpoint_hash_format"" }`), { name: "PrismaClientUnknownRequestError" });
    expect(classifyDbError(plain)).toMatchObject({ cls: "CONSTRAINT", constraint: "OTHER_CHECKPOINT_CHECK" });
  });
  it("exact names only: prefix, suffix, case, key and foreign-table lookalikes in the confirmed shape are not checkpoint constraints", () => {
    for (const bad of ["XBriefAnalysisResultCheckpoint_result_payload", "BriefAnalysisResultCheckpoint_result_payload_extra", "BriefAnalysisResultCheckpoint_result", "briefanalysisresultcheckpoint_result_payload", "BriefAnalysisResultCheckpoint_pkey", "BriefAnalysisResultCheckpoint_jobId_fkey", "OtherTable_result_payload", "Other_BriefAnalysisResultCheckpoint_result_payload"]) {
      const c = classifyDbError(engineErr("23514", bad));
      expect(c).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_23514" });
    }
  });
  it("the failing-row echo cannot influence classification: not the constraint, not the SQLSTATE", () => {
    const echoConstraint = `check constraint ${Q}BriefAnalysisResultCheckpoint_usage_payload${Q}`;
    // real constraint is hash_format; the echo claims usage_payload
    expect(classifyDbError(engineErr("23514", "BriefAnalysisResultCheckpoint_hash_format", { rowEcho: echoConstraint }))).toMatchObject({ cls: "CONSTRAINT", constraint: "OTHER_CHECKPOINT_CHECK" });
    // real constraint is foreign; the echo claims a checkpoint payload constraint
    expect(classifyDbError(engineErr("23514", "SomeOtherTable_check", { rowEcho: `${echoConstraint} ${BT}x${BT}` }))).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_23514" });
    // real SQLSTATE is a unique violation; the echo claims a transient lock timeout
    expect(classifyDbError(engineErr("23505", null, { rowEcho: `code: "55P03" Code: ${BT}40001${BT}` }))).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_23505" });
    // the echo claims the engine marker and a connection error
    expect(classifyDbError(engineErr("23505", null, { rowEcho: `Error occurred during query execution: code: "08006"` }))).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_23505" });
  });
  it("the echoed source snippet at the head of the message cannot influence classification either", () => {
    const head = `  12 const x = { code: "55P03", message: "check constraint ${Q}BriefAnalysisResultCheckpoint_usage_payload${Q}" }`;
    expect(classifyDbError(engineErr("23514", "BriefAnalysisResultCheckpoint_result_payload", { head }))).toMatchObject({ cls: "CONSTRAINT", constraint: "RESULT_PAYLOAD" });
  });
  it("confirmed-shape SQLSTATEs map to the same classes as the structured forms (transient / connection / unknown)", () => {
    expect(classifyDbError(engineErr("40001", null))).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_40001" });
    expect(classifyDbError(engineErr("55P03", null))).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_55P03" });
    expect(classifyDbError(engineErr("08006", null))).toEqual({ cls: "CONNECTION", code: "SQLSTATE_08006" });
    expect(classifyDbError(engineErr("22021", null))).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_22021" });
    expect(classifyDbError(engineErr("23514", null))).toEqual({ cls: "UNKNOWN", code: "SQLSTATE_23514" }); // a check violation that names no checkpoint constraint
  });
  it("the same text on an arbitrary Error or on other error names does NOT qualify as a database error", () => {
    for (const name of ["Error", "TypeError", "PrismaClientValidationError", "PrismaClientInitializationError", "DatabaseError"]) {
      const c = classifyDbError(engineErr("23514", "BriefAnalysisResultCheckpoint_result_payload", { name }));
      expect(c.cls).toBe("UNKNOWN");
      expect(c.code).not.toContain("23514");
    }
    expect(classifyDbError({ message: engineErr("23514", "BriefAnalysisResultCheckpoint_result_payload").message }).cls).toBe("UNKNOWN");
  });
  it("structured evidence keeps precedence over the confirmed-shape message", () => {
    const e = Object.assign(engineErr("23514", "BriefAnalysisResultCheckpoint_result_payload"), { meta: { code: "55P03" } });
    expect(classifyDbError(e)).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_55P03" });
  });
  it("existing raw-query forms still work (backtick Code, meta.code, Prisma codes)", () => {
    expect(classifyDbError(messageErr("23514", "PrismaClientUnknownRequestError", "BriefAnalysisResultCheckpoint_result_payload"))).toMatchObject({ cls: "CONSTRAINT", constraint: "RESULT_PAYLOAD" });
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2010", "55P03"))).toEqual({ cls: "TRANSIENT", code: "SQLSTATE_55P03" });
    expect(classifyDbError(dbErr("PrismaClientKnownRequestError", "P2034"))).toEqual({ cls: "TRANSIENT", code: "PRISMA_P2034" });
    expect(classifyDbError(initErr("P1001"))).toEqual({ cls: "CONNECTION", code: "PRISMA_P1001" });
  });
  it("classification output never contains message text, SQL, constraint text or failing-row content", () => {
    for (const e of [engineErr("23514", "BriefAnalysisResultCheckpoint_result_payload", { rowEcho: "ROW-ECHO-123" }), engineErr("23505", null), engineErr("40001", null)]) {
      const text = JSON.stringify(classifyDbError(e));
      for (const leak of [SECRET, "ROW-ECHO-123", "Failing row", "check constraint", "PostgresError", "Invalid"]) expect(text).not.toContain(leak);
    }
  });
  it("initial persistence with the confirmed shape: CHECKPOINT_CONSTRAINT_VIOLATION, confirmed absence, no retry, nothing stored or exposed", async () => {
    const f = makeFake({ behaviors: ["engineConstraintResult"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "CHECKPOINT_CONSTRAINT_VIOLATION", constraint: "RESULT_PAYLOAD", errorCode: "SQLSTATE_23514" });
    expect(classifyCheckpointOutcome(out)).toEqual({ category: "CONSTRAINT", permanentValidationFailure: true, retryable: false, confirmedNotPersistedByThisCall: true, originalCommitAmbiguous: false });
    expect(f.rows()).toHaveLength(0);
    expect(f.txOptions).toHaveLength(1);
    const diag = JSON.stringify(toSanitizedCheckpointDiagnostic("job-1", out));
    expect(diag).not.toContain(SECRET);
    expect(diag).not.toContain("Failing row");
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
  it("a confirmed-shape constraint error during ambiguous-commit resolution never becomes a confirmed failure (stays UNRESOLVED, budget respected)", async () => {
    const f = makeFake({ behaviors: ["rollbackThenThrow", "engineConstraintResult", "engineConstraintResult", "engineConstraintResult", "engineConstraintResult"] });
    const out = await persistBriefAnalysisCheckpoint(f.db, INPUT());
    expect(out).toEqual({ kind: "UNRESOLVED_COMMIT_OUTCOME", resolutionAttempts: MAX_RESOLUTION_ATTEMPTS, lastErrorCode: "SQLSTATE_23514" });
    expect(classifyCheckpointOutcome(out)).toMatchObject({ category: "UNRESOLVED", confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true });
    expect(f.txOptions).toHaveLength(1 + MAX_RESOLUTION_ATTEMPTS);
    expect(f.rows()).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
  it("the module reads only the pre-detail part of the message and documents the runtime-confirmed shape", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisCheckpoint.ts"), "utf8");
    expect(src).toContain('const DETAIL_MARKER = "detail: Some(";');
    const flat = src.replace(/\n\s*\*\s*/g, " ");
    expect(flat).toMatch(/RUNTIME-CONFIRMED create\(\) shape/);
    expect(flat).toMatch(/FAILING-ROW SAFETY/);
  });
});
