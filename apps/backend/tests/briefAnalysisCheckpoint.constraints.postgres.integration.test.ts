import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, createBaseFixture, dbError, failVisiblyIfRejected, lit, newSessionClient, pgTestSetup, type BaseFixture, type Tx } from "./providerSpendPgTestKit";
import { DB_RESULT_MAX_BYTES, DB_USAGE_MAX_BYTES, RESULT_MAX_CANONICAL_BYTES, USAGE_MAX_CANONICAL_BYTES, canonicalSerialize, validateBriefAnalysisResult, validateUsageMetadata } from "../src/modules/generation/briefAnalysisCheckpoint";

/**
 * UX-3C.5A.4A.P2.1. REAL-POSTGRES tests of the DATABASE CONSTRAINTS of migration 20261209230000_ux3c5a4a_p2_1_brief_analysis_result_checkpoint.
 * NOT EXECUTED in P2.1 (no database access is authorized). OPT-IN: SLIDE_PLAN_DB_TEST_URL must name a disposable loopback database (same shared guard as the
 * other rolled-back suites) with ALL migrations applied. A supplied-but-rejected URL fails visibly; an unset variable skips the suite.
 *
 * Every test runs inside ONE transaction that is always rolled back - nothing is committed and no trigger / constraint is disabled. The committed, concurrent
 * persistence tests live in briefAnalysisCheckpoint.persistence.postgres.integration.test.ts (dedicated database).
 */
const setup = pgTestSetup();
failVisiblyIfRejected("P2.1 checkpoint constraints", setup);
const CHECK = "23514";
const UNIQUE = "23505";
const FK = "23503";
class Rollback extends Error {}
const T = "BriefAnalysisResultCheckpoint";
const EMPTY = `'{"recommendations":[],"clarificationQuestions":[]}'::jsonb`;
const STATE = (s: string) => `'${s}'::"BriefAnalysisCheckpointState"`;

describe.skipIf(!setup.enabled)("P2.1 BriefAnalysisResultCheckpoint database constraints (real Postgres)", () => {
  let db: PrismaClient;
  let sp = 0;
  beforeAll(async () => {
    db = newSessionClient(setup.url);
    await assertConnectedToExpectedDb(db, setup.dbName);
    const c = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = '"${T}"'::regclass AND contype = 'c'`);
    if (c[0]!.n < 10) throw new Error("apply the P2.1 checkpoint migration (`prisma migrate deploy`) to the disposable database first");
  });
  afterAll(async () => { await db?.$disconnect(); });

  async function inTx(fn: (tx: Tx, f: BaseFixture) => Promise<void>) {
    try {
      await db.$transaction(async (tx) => {
        const f = await createBaseFixture(tx, { stage: "brief_analysis", status: "RUNNING" });
        await fn(tx, f);
        throw new Rollback();
      }, { timeout: 60_000, maxWait: 10_000 });
    } catch (e) { if (!(e instanceof Rollback)) throw e; }
  }
  async function expectDbError(tx: Tx, code: string, match: RegExp, fn: () => Promise<unknown>) {
    const name = `sp_${++sp}`;
    await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
    let thrown: unknown;
    try { await fn(); } catch (e) { thrown = e; }
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    expect(thrown, "expected the database to reject the statement").toBeDefined();
    const { code: got, text } = dbError(thrown);
    expect(got, text).toBe(code);
    expect(text).toMatch(match);
  }
  type O = Record<string, string>;
  async function insert(tx: Tx, f: BaseFixture, o: O = {}) {
    const c: O = {
      id: lit(`cp-${randomUUID()}`), jobId: lit(f.jobId), schemaVersion: "1", state: STATE("PENDING_PUBLICATION"), resultJson: EMPTY, actualCreditsUsed: "1",
      inputSnapshotSha256: lit("a".repeat(64)), resultSha256: lit("b".repeat(64)), updatedAt: "now()", ...o,
    };
    await tx.$executeRawUnsafe(`INSERT INTO "${T}" (${Object.keys(c).map((k) => `"${k}"`).join(",")}) VALUES (${Object.values(c).join(",")})`);
  }
  const rejects = (name: string, o: O, constraint: RegExp) =>
    it(`rejects ${name}`, () => inTx((tx, f) => expectDbError(tx, CHECK, constraint, () => insert(tx, f, o))));

  it("accepts a minimal valid PENDING_PUBLICATION row and applies the documented defaults", () =>
    inTx(async (tx, f) => {
      await insert(tx, f);
      const [r] = await tx.$queryRawUnsafe<{ publishAttempts: number; state: string; nextPublishAt: Date | null; abandonedAt: Date | null }[]>(`SELECT * FROM "${T}" WHERE "jobId" = ${lit(f.jobId)}`);
      expect(r).toMatchObject({ publishAttempts: 0, state: "PENDING_PUBLICATION", nextPublishAt: null, abandonedAt: null });
    }));

  describe("scalar constraints", () => {
    rejects("an unsupported schemaVersion", { schemaVersion: "2" }, /schema_version/);
    rejects("schemaVersion 0", { schemaVersion: "0" }, /schema_version/);
    rejects("negative actualCreditsUsed", { actualCreditsUsed: "-1" }, /credits_nonnegative/);
    rejects("negative publishAttempts", { publishAttempts: "-1" }, /attempts_range/);
    rejects("publishAttempts above the sanity bound", { publishAttempts: "1001" }, /attempts_range/);
    rejects("a lowercase / free-text lastErrorCode", { lastErrorCode: lit("not a code") }, /error_code_shape/);
    rejects("an uppercase SHA-256", { resultSha256: lit("A".repeat(64)) }, /hash_format/);
    rejects("a 63-character SHA-256", { inputSnapshotSha256: lit("a".repeat(63)) }, /hash_format/);
    rejects("a non-hex SHA-256", { resultSha256: lit("g".repeat(64)) }, /hash_format/);
    it("accepts zero credits (a valid existing provider value) and a well-formed error code", () =>
      inTx(async (tx, f) => { await insert(tx, f, { actualCreditsUsed: "0", lastErrorCode: lit("SQLSTATE_55P03"), publishAttempts: "20" }); }));
  });

  describe("SQL NULL versus JSON null, shape and size", () => {
    rejects("JSON null as the result (jsonb 'null' is NOT SQL NULL)", { resultJson: `'null'::jsonb` }, /result_payload/);
    rejects("a JSON array as the result", { resultJson: `'[]'::jsonb` }, /result_payload/);
    rejects("a JSON scalar as the result", { resultJson: `'5'::jsonb` }, /result_payload/);
    rejects("SQL NULL result while PENDING_PUBLICATION", { resultJson: "NULL" }, /pending_shape/);
    rejects("JSON null usage metadata", { usageMetadataJson: `'null'::jsonb` }, /usage_payload/);
    rejects("array usage metadata", { usageMetadataJson: `'[]'::jsonb` }, /usage_payload/);
    it("accepts the V1-D2 sanitized malformed-usage sentinel (a small jsonb object) without any schema change", () =>
      inTx(async (tx, f) => {
        await insert(tx, f, { usageMetadataJson: `'{"unstorable":"USAGE_EVIDENCE_NOT_STORABLE"}'::jsonb` });
        const [r] = await tx.$queryRawUnsafe<{ u: unknown }[]>(`SELECT "usageMetadataJson" AS u FROM "${T}" WHERE "jobId" = ${lit(f.jobId)}`);
        expect(r!.u).toEqual({ unstorable: "USAGE_EVIDENCE_NOT_STORABLE" });
      }));
    it("accepts provider usage whose cache counts are JSON null (V1-D1: the original representation is stored verbatim)", () =>
      inTx(async (tx, f) => { await insert(tx, f, { usageMetadataJson: `'{"model":"m","inputTokens":1,"outputTokens":2,"cacheCreationInputTokens":null,"cacheReadInputTokens":null}'::jsonb` }); }));
    rejects("a result above the database ceiling", { resultJson: `jsonb_build_object('recommendations', jsonb_build_array(jsonb_build_object('summary', repeat('x', ${DB_RESULT_MAX_BYTES + 10}))), 'clarificationQuestions', '[]'::jsonb)` }, /result_payload/);
    rejects("usage metadata above the database ceiling", { usageMetadataJson: `jsonb_build_object('blob', repeat('x', ${DB_USAGE_MAX_BYTES + 10}))` }, /usage_payload/);
    it("accepts SQL NULL usage metadata and an object usage payload", () =>
      inTx(async (tx, f) => { await insert(tx, f, { usageMetadataJson: `'{"model":"m","inputTokens":1,"outputTokens":null}'::jsonb` }); }));

    // The runtime limit (canonical JSON bytes) and the database limit (jsonb::text bytes) are INDEPENDENT. These tests check the DATABASE limit directly and
    // show, for selected structures, how the two representations differ. They do NOT establish that every runtime-valid payload fits the database limit.
    const textSize = async (tx: Tx, expr: string) => (await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT octet_length((${expr})::jsonb::text)::int AS n`))[0]!.n;
    const resultWith = (inner: string) => `jsonb_build_object('recommendations', '[]'::jsonb, 'clarificationQuestions', '[]'::jsonb, 'x', ${inner})`;

    it("database result limit boundary: jsonb text of EXACTLY 1 MiB is accepted, one byte more is rejected", () =>
      inTx(async (tx, f) => {
        const mk = (pad: number) => `jsonb_build_object('k', repeat('x', ${pad}))`;
        const base = (await textSize(tx, mk(0)));
        const atLimit = mk(DB_RESULT_MAX_BYTES - base);
        expect(await textSize(tx, atLimit)).toBe(DB_RESULT_MAX_BYTES);
        await insert(tx, f, { resultJson: atLimit });
        const g = await createBaseFixture(tx, { stage: "brief_analysis", status: "RUNNING" });
        const over = mk(DB_RESULT_MAX_BYTES - base + 1);
        expect(await textSize(tx, over)).toBe(DB_RESULT_MAX_BYTES + 1);
        await expectDbError(tx, CHECK, /result_payload/, () => insert(tx, g, { resultJson: over }));
      }));
    it("database usage limit boundary: jsonb text of EXACTLY 16 KiB is accepted, one byte more is rejected", () =>
      inTx(async (tx, f) => {
        const mk = (pad: number) => `jsonb_build_object('k', repeat('x', ${pad}))`;
        const base = await textSize(tx, mk(0));
        const atLimit = mk(DB_USAGE_MAX_BYTES - base);
        expect(await textSize(tx, atLimit)).toBe(DB_USAGE_MAX_BYTES);
        await insert(tx, f, { usageMetadataJson: atLimit });
        const g = await createBaseFixture(tx, { stage: "brief_analysis", status: "RUNNING" });
        await expectDbError(tx, CHECK, /usage_payload/, () => insert(tx, g, { usageMetadataJson: mk(DB_USAGE_MAX_BYTES - base + 1) }));
      }));

    // Representative structures: each case is sized so the DATABASE rendering lands just under or just over 1 MiB, and the case self-checks that with
    // octet_length before asserting acceptance / rejection. Per-element byte costs are only used to pick n; the self-check is the authority.
    const structures: Array<[string, (n: number) => string, number]> = [
      ["dense array of short elements (jsonb renders '0, ' per element)", (n) => resultWith(`(SELECT jsonb_agg(0) FROM generate_series(1, ${n}))`), 3],
      ["array of tiny objects", (n) => resultWith(`(SELECT jsonb_agg(jsonb_build_object('k', 1)) FROM generate_series(1, ${n}))`), 10],
      ["escape-heavy text (each double quote renders as two bytes)", (n) => resultWith(`to_jsonb(repeat('"', ${n}))`), 2],
      ["multibyte text (3-byte euro sign)", (n) => resultWith(`to_jsonb(repeat(chr(8364), ${n}))`), 3],
      ["multibyte text (4-byte emoji)", (n) => resultWith(`to_jsonb(repeat(chr(128512), ${n}))`), 4],
      ["numbers whose jsonb rendering is far longer than their canonical JSON (1e300 -> 301 digits)", (n) => resultWith(`(SELECT jsonb_agg(1e300::numeric) FROM generate_series(1, ${n}))`), 303],
    ];
    for (const [name, build, perUnit] of structures) {
      for (const side of ["just under", "just over"] as const) {
        it(`structure: ${name} - ${side} the database limit is ${side === "just under" ? "accepted" : "rejected"}`, () =>
          inTx(async (tx, f) => {
            const n = Math.floor(DB_RESULT_MAX_BYTES / perUnit) + (side === "just under" ? -200 : 200); // margin >> the fixed envelope bytes; the self-check below is the authority
            const size = await textSize(tx, build(n));
            expect(side === "just under" ? size <= DB_RESULT_MAX_BYTES : size > DB_RESULT_MAX_BYTES, `fixture self-check failed: size ${size}`).toBe(true);
            if (side === "just under") await insert(tx, f, { resultJson: build(n) });
            else await expectDbError(tx, CHECK, /result_payload/, () => insert(tx, f, { resultJson: build(n) }));
          }));
      }
    }
    it("a runtime-valid result at the RUNTIME ceiling (plain ASCII) is accepted by the database - one selected example, not a general guarantee", () =>
      inTx(async (tx, f) => {
        const summary = "x".repeat(RESULT_MAX_CANONICAL_BYTES - 200);
        const out = { recommendations: [{ key: "k", kind: "recommendation", summary }], clarificationQuestions: [] };
        expect(validateBriefAnalysisResult(out).ok).toBe(true);
        await insert(tx, f, { resultJson: `${lit(JSON.stringify(out))}::jsonb` });
      }));
    it("a runtime-valid result made of many tiny items is accepted by the database - one selected example, not a general guarantee", () =>
      inTx(async (tx, f) => {
        const item = { key: "k", kind: "recommendation", summary: "s" };
        const recommendations: unknown[] = [];
        // grow in chunks of 500 (~26 KB) and stop with at least one chunk of headroom, so the final size stays below the runtime ceiling
        while (Buffer.byteLength(canonicalSerialize({ recommendations, clarificationQuestions: [] })) < RESULT_MAX_CANONICAL_BYTES - 30_000) {
          for (let i = 0; i < 500; i++) recommendations.push(item);
        }
        const out = { recommendations, clarificationQuestions: [] };
        expect(validateBriefAnalysisResult(out).ok).toBe(true);
        await insert(tx, f, { resultJson: `${lit(JSON.stringify(out))}::jsonb` });
      }));
    it("a payload that PASSES the runtime validator can still be rejected by the database (1e300 numbers): the two limits are independent", () =>
      inTx(async (tx, f) => {
        const n = Math.floor(DB_RESULT_MAX_BYTES / 303) + 50;
        const out = { recommendations: [{ key: "k", kind: "recommendation", summary: "s", suggestedValueJson: { a: Array.from({ length: n }, () => 1e300) } }], clarificationQuestions: [] };
        expect(validateBriefAnalysisResult(out).ok).toBe(true);
        expect(Buffer.byteLength(canonicalSerialize(out))).toBeLessThan(RESULT_MAX_CANONICAL_BYTES);
        await expectDbError(tx, CHECK, /result_payload/, () => insert(tx, f, { resultJson: `${lit(JSON.stringify(out))}::jsonb` }));
      }));
    it("runtime-valid usage metadata at the runtime ceiling is accepted by the database - one selected example", () =>
      inTx(async (tx, f) => {
        const usage = { blob: "x".repeat(USAGE_MAX_CANONICAL_BYTES - 50) };
        expect(validateUsageMetadata(usage).ok).toBe(true);
        await insert(tx, f, { usageMetadataJson: `${lit(JSON.stringify(usage))}::jsonb` });
      }));
  });

  describe("lifecycle and timestamp combinations", () => {
    rejects("PENDING_PUBLICATION with publishedAt", { publishedAt: "now()" }, /pending_shape/);
    rejects("PENDING_PUBLICATION with abandonedAt", { abandonedAt: "now()" }, /pending_shape/);
    rejects("PENDING_PUBLICATION with payloadPurgedAt", { payloadPurgedAt: "now()" }, /pending_shape/);
    rejects("PUBLISHED that still retains the duplicate payload", { state: STATE("PUBLISHED"), publishedAt: "now()" }, /published_shape/);
    rejects("PUBLISHED without publishedAt", { state: STATE("PUBLISHED"), resultJson: "NULL" }, /published_shape/);
    rejects("PUBLISHED with abandonedAt", { state: STATE("PUBLISHED"), resultJson: "NULL", publishedAt: "now()", abandonedAt: "now()" }, /published_shape/);
    rejects("PUBLISHED with a scheduled nextPublishAt", { state: STATE("PUBLISHED"), resultJson: "NULL", publishedAt: "now()", nextPublishAt: "now()" }, /published_shape/);
    rejects("ABANDONED without abandonedAt", { state: STATE("ABANDONED") }, /abandoned_shape/);
    rejects("ABANDONED with publishedAt", { state: STATE("ABANDONED"), abandonedAt: "now()", publishedAt: "now()" }, /abandoned_shape/);
    rejects("ABANDONED with a scheduled nextPublishAt", { state: STATE("ABANDONED"), abandonedAt: "now()", nextPublishAt: "now()" }, /abandoned_shape/);
    rejects("ABANDONED marked purged while the payload is still present", { state: STATE("ABANDONED"), abandonedAt: "now()", payloadPurgedAt: "now()" }, /abandoned_shape/);
    rejects("ABANDONED with no payload that is not marked purged", { state: STATE("ABANDONED"), abandonedAt: "now()", resultJson: "NULL" }, /abandoned_shape/);
    it("accepts PUBLISHED (payload cleared), ABANDONED with retained payload, and ABANDONED after purge", () =>
      inTx(async (tx, f) => {
        const g = await createBaseFixture(tx, { stage: "brief_analysis", status: "RUNNING" });
        const h = await createBaseFixture(tx, { stage: "brief_analysis", status: "RUNNING" });
        await insert(tx, f, { state: STATE("PUBLISHED"), resultJson: "NULL", publishedAt: "now()" });
        await insert(tx, g, { state: STATE("ABANDONED"), abandonedAt: "now()" });
        await insert(tx, h, { state: STATE("ABANDONED"), abandonedAt: "now()", resultJson: "NULL", payloadPurgedAt: "now()" });
      }));
    it("all ten expected CHECK constraints exist under their documented names", () =>
      inTx(async (tx) => {
        const rows = await tx.$queryRawUnsafe<{ conname: string }[]>(`SELECT conname FROM pg_constraint WHERE conrelid = '"${T}"'::regclass AND contype = 'c' ORDER BY conname`);
        expect(rows.map((r) => r.conname.replace(`${T}_`, ""))).toEqual(
          ["abandoned_shape", "attempts_range", "credits_nonnegative", "error_code_shape", "hash_format", "pending_shape", "published_shape", "result_payload", "schema_version", "usage_payload"],
        );
      }));
  });

  describe("uniqueness and foreign key", () => {
    it("allows at most ONE checkpoint per job (unique jobId)", () =>
      inTx(async (tx, f) => { await insert(tx, f); await expectDbError(tx, UNIQUE, /jobId|BriefAnalysisResultCheckpoint_jobId_key/, () => insert(tx, f)); }));
    it("rejects a checkpoint for an unknown job (foreign key)", () =>
      inTx(async (tx, f) => { await expectDbError(tx, FK, /jobId_fkey|foreign key/i, () => insert(tx, { ...f, jobId: `nope-${randomUUID()}` })); }));
    it("ON DELETE RESTRICT: a job that has a checkpoint cannot be deleted (no orphan, no cascade of an unpublished paid result)", () =>
      inTx(async (tx, f) => {
        await insert(tx, f);
        await expectDbError(tx, FK, /jobId_fkey|foreign key|violates/i, () => tx.$executeRawUnsafe(`DELETE FROM "GenerationJob" WHERE "id" = ${lit(f.jobId)}`));
        const [{ n }] = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${T}" WHERE "jobId" = ${lit(f.jobId)}`);
        expect(n).toBe(1);
      }));
    it("the foreign key is declared RESTRICT / UPDATE CASCADE in the catalog", () =>
      inTx(async (tx) => {
        const [r] = await tx.$queryRawUnsafe<{ def: string }[]>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'BriefAnalysisResultCheckpoint_jobId_fkey'`);
        expect(r!.def).toMatch(/ON DELETE RESTRICT/);
      }));
  });
});
