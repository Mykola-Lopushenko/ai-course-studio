import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, createBaseFixture, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient, type BaseFixture } from "./providerSpendPgTestKit";
import {
  persistBriefAnalysisCheckpoint,
  requirePublicationEligibility,
  validateCheckpointRow,
  type BriefAnalysisCheckpointInput,
  type CheckpointDb,
  type CheckpointOutcome,
} from "../src/modules/generation/briefAnalysisCheckpoint";

/**
 * UX-3C.5A.4A.P2.1. REAL-POSTGRES tests of the checkpoint PERSISTENCE contract (job-row locking, ownership fencing, idempotency, conflict, concurrency,
 * rollback, ambiguous acknowledgement, zero financial side effects). NOT EXECUTED in P2.1 (no database access is authorized).
 *
 * OPT-IN: SLIDE_PLAN_DB_TEST_URL must name the DEDICATED disposable database accepted by the shared `dedicatedPgTestSetup` guard (provider_spend_r<N>_test[_suffix],
 * loopback only; working, production and remote targets are rejected before any connection) with ALL migrations applied. These tests COMMIT fixtures, exactly like
 * the other dedicated suites; each test creates its own uniquely named user / workspace / course / quote / job and `afterAll` removes only the checkpoint rows
 * it created (the fixtures themselves follow the existing dedicated-suite convention).
 *
 * Deliberately NOT covered here (P2.2 / A.4A.3): the integrated publication, cancellation and recovery race matrix, and settlement correctness.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("P2.1 checkpoint persistence", setup);

const OUTPUT = {
  recommendations: [{ key: "r1", kind: "missing_information", summary: "Add an audience", suggestedValueJson: { a: 1 } }],
  clarificationQuestions: [{ question: "Who is the audience?", reasonContext: "needed" }],
};
const USAGE = { model: "claude-test", inputTokens: 120, outputTokens: 45, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
const SENTINEL = { unstorable: "USAGE_EVIDENCE_NOT_STORABLE" };
const SNAPSHOT = { stageInput: { basisBriefVersionId: "basis-pg" }, estimatedCredits: 3 };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
class Rollback extends Error {}

describe.skipIf(!setup.enabled)("P2.1 checkpoint persistence (real Postgres)", () => {
  let db: PrismaClient;
  let other: PrismaClient; // a second, independent session
  const createdJobs: string[] = [];

  beforeAll(async () => {
    db = newSessionClient(setup.url);
    other = newSessionClient(setup.url);
    await assertConnectedToExpectedDb(db, setup.dbName);
    await assertConnectedToExpectedDb(other, setup.dbName);
    const t = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 'BriefAnalysisResultCheckpoint'`);
    if (t[0]!.n !== 1) throw new Error("apply the P2.1 checkpoint migration (`prisma migrate deploy`) to the dedicated database first");
  });
  afterAll(async () => {
    if (createdJobs.length) await db?.briefAnalysisResultCheckpoint.deleteMany({ where: { jobId: { in: createdJobs } } });
    await db?.$disconnect();
    await other?.$disconnect();
  });

  async function newJob(over: { stage?: string; status?: "QUEUED" | "RUNNING" } = {}): Promise<{ f: BaseFixture; token: BriefAnalysisCheckpointInput["token"] }> {
    const n = randomUUID().slice(0, 8);
    const f = await createBaseFixture(db, { stage: over.stage ?? "brief_analysis", status: over.status ?? "RUNNING", workerId: `worker-${n}:ep1`, claimedAt: new Date(), snapshot: SNAPSHOT });
    createdJobs.push(f.jobId);
    const job = await db.generationJob.findUniqueOrThrow({ where: { id: f.jobId } });
    return { f, token: { jobId: f.jobId, lockedBy: job.lockedBy ?? "none", claimedAt: job.claimedAt ?? new Date(0) } };
  }
  const input = (token: BriefAnalysisCheckpointInput["token"], over: Partial<BriefAnalysisCheckpointInput> = {}): BriefAnalysisCheckpointInput =>
    ({ token, output: structuredClone(OUTPUT), actualCreditsUsed: 7, usageMetadata: structuredClone(USAGE), ...over });
  const count = (jobId: string) => db.briefAnalysisResultCheckpoint.count({ where: { jobId } });
  const sorted = (...o: CheckpointOutcome[]) => o.map((x) => x.kind).sort();

  it("creates a checkpoint, persists a row that the read-path validator accepts, and leaves the job and the ledger untouched (no financial side effects)", async () => {
    const { f, token } = await newJob();
    const ledgerBefore = await db.creditLedgerEntry.findMany({ where: { workspaceId: f.wsId }, orderBy: { createdAt: "asc" } });
    const jobBefore = await db.generationJob.findUniqueOrThrow({ where: { id: f.jobId } });

    const out = await persistBriefAnalysisCheckpoint(db, input(token));
    expect(out).toMatchObject({ kind: "CREATED", resolution: "NONE" });

    const row = await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } });
    expect(validateCheckpointRow(row).kind).toBe("VALID_PENDING");
    expect(row).toMatchObject({ state: "PENDING_PUBLICATION", actualCreditsUsed: 7, publishAttempts: 0, nextPublishAt: null, lastErrorCode: null });

    const jobAfter = await db.generationJob.findUniqueOrThrow({ where: { id: f.jobId } });
    expect(jobAfter).toEqual(jobBefore); // status, lockedBy, claimedAt, actualCreditsUsed, targetType/Id, usageMetadataJson, timestamps: all unchanged
    expect(await db.creditLedgerEntry.findMany({ where: { workspaceId: f.wsId }, orderBy: { createdAt: "asc" } })).toEqual(ledgerBefore);
    expect(await db.canonicalBriefVersion.count({ where: { courseId: f.courseId } })).toBe(0);
  });

  it("is idempotent for an equivalent replay and rejects a conflicting payload without overwriting", async () => {
    const { f, token } = await newJob();
    expect((await persistBriefAnalysisCheckpoint(db, input(token))).kind).toBe("CREATED");
    const before = await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } });
    expect((await persistBriefAnalysisCheckpoint(db, input(token))).kind).toBe("EXISTING_EQUIVALENT");
    expect(await persistBriefAnalysisCheckpoint(db, input(token, { actualCreditsUsed: 99 }))).toMatchObject({ kind: "CONFLICT" });
    expect(await persistBriefAnalysisCheckpoint(db, input(token, { output: { recommendations: [], clarificationQuestions: [] } }))).toMatchObject({ kind: "CONFLICT" });
    expect(await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } })).toEqual(before);
    expect(await count(f.jobId)).toBe(1);
  });

  it("two concurrent creators with the SAME payload: exactly one CREATED, the other EXISTING_EQUIVALENT, one row", async () => {
    const { f, token } = await newJob();
    const [a, b] = await Promise.all([persistBriefAnalysisCheckpoint(db, input(token)), persistBriefAnalysisCheckpoint(other, input(token))]);
    expect(sorted(a, b)).toEqual(["CREATED", "EXISTING_EQUIVALENT"]);
    expect(await count(f.jobId)).toBe(1);
  });

  it("two concurrent creators with CONFLICTING payloads: exactly one wins, the other is a CONFLICT, the stored row is the winner's and is never overwritten", async () => {
    const { f, token } = await newJob();
    const [a, b] = await Promise.all([persistBriefAnalysisCheckpoint(db, input(token, { actualCreditsUsed: 1 })), persistBriefAnalysisCheckpoint(other, input(token, { actualCreditsUsed: 2 }))]);
    expect(sorted(a, b)).toEqual(["CONFLICT", "CREATED"]);
    const winner = a.kind === "CREATED" ? 1 : 2;
    expect((await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } })).actualCreditsUsed).toBe(winner);
    expect(await count(f.jobId)).toBe(1);
  });

  it("job-row locking: a creator waits for a concurrent holder of the job row lock, and an ownership change committed by the holder is honored (OWNERSHIP_LOST, no row)", async () => {
    const { f, token } = await newJob();
    let locked!: () => void; const lockedP = new Promise<void>((r) => (locked = r));
    let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    const holder = other.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "GenerationJob" WHERE "id" = ${f.jobId} FOR UPDATE`;
      locked();
      await gate;
      await tx.generationJob.update({ where: { id: f.jobId }, data: { lockedBy: `taken-over:${randomUUID()}`, claimedAt: new Date(Date.now() + 1000) } });
    }, { timeout: 30_000, maxWait: 10_000 });
    await lockedP;
    const racer = persistBriefAnalysisCheckpoint(db, input(token));
    const early = await Promise.race([racer.then(() => "settled"), sleep(400).then(() => "waiting")]);
    expect(early, "the creator must block on the job row lock").toBe("waiting");
    release();
    await holder;
    expect(await racer).toMatchObject({ kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" });
    expect(await count(f.jobId)).toBe(0);
  });

  it("a terminal job racing checkpoint creation wins: no checkpoint is created for a job that left RUNNING", async () => {
    const { f, token } = await newJob();
    let locked!: () => void; const lockedP = new Promise<void>((r) => (locked = r));
    let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    const holder = other.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "GenerationJob" WHERE "id" = ${f.jobId} FOR UPDATE`;
      locked();
      await gate;
      await tx.generationJob.update({ where: { id: f.jobId }, data: { status: "FAILED" } });
    }, { timeout: 30_000, maxWait: 10_000 });
    await lockedP;
    const racer = persistBriefAnalysisCheckpoint(db, input(token));
    await sleep(300);
    release();
    await holder;
    expect(await racer).toEqual({ kind: "OWNERSHIP_LOST", reason: "JOB_NOT_RUNNING" });
    expect(await count(f.jobId)).toBe(0);
  });

  it("a stale owner (different claim epoch) cannot create or replace a checkpoint", async () => {
    const { f, token } = await newJob();
    await db.generationJob.update({ where: { id: f.jobId }, data: { claimedAt: new Date(token.claimedAt.getTime() + 5000) } });
    expect(await persistBriefAnalysisCheckpoint(db, input(token))).toMatchObject({ kind: "OWNERSHIP_LOST", reason: "EPOCH_MISMATCH" });
    expect(await count(f.jobId)).toBe(0);
  });

  it("rejects the wrong stage, a QUEUED job and a missing job without writing", async () => {
    const wrong = await newJob({ stage: "research" });
    expect(await persistBriefAnalysisCheckpoint(db, input(wrong.token))).toEqual({ kind: "WRONG_STAGE" });
    const queued = await newJob({ status: "QUEUED" });
    expect((await persistBriefAnalysisCheckpoint(db, input({ jobId: queued.f.jobId, lockedBy: "x", claimedAt: new Date() }))).kind).toBe("OWNERSHIP_LOST");
    expect(await persistBriefAnalysisCheckpoint(db, input({ jobId: `missing-${randomUUID()}`, lockedBy: "x", claimedAt: new Date() }))).toEqual({ kind: "OWNERSHIP_LOST", reason: "JOB_NOT_FOUND" });
    expect(await count(wrong.f.jobId)).toBe(0);
    expect(await count(queued.f.jobId)).toBe(0);
  });

  it("transaction rollback leaves no partial checkpoint", async () => {
    const { f } = await newJob();
    await db.$transaction(async (tx) => {
      await tx.briefAnalysisResultCheckpoint.create({ data: { jobId: f.jobId, schemaVersion: 1, resultJson: OUTPUT, actualCreditsUsed: 1, inputSnapshotSha256: "a".repeat(64), resultSha256: "b".repeat(64) } });
      throw new Rollback();
    }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
    expect(await count(f.jobId)).toBe(0);
  });

  it("ambiguous acknowledgement (commit succeeded, acknowledgement lost): the fenced re-observation confirms the committed checkpoint and creates no duplicate", async () => {
    const { f, token } = await newJob();
    let first = true;
    const lossy = { $transaction: async (fn: never, opts: never) => { const r = await (db.$transaction as (a: never, b: never) => Promise<unknown>)(fn, opts); if (first) { first = false; throw new Error("acknowledgement lost"); } return r; } } as unknown as CheckpointDb;
    const out = await persistBriefAnalysisCheckpoint(lossy, input(token));
    expect(out).toMatchObject({ kind: "EXISTING_EQUIVALENT", resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" });
    expect(await count(f.jobId)).toBe(1);
  });

  it("ambiguous outcome with the transaction actually rolled back: absence is confirmed under the job lock and the SAME result is persisted by the bounded local retry", async () => {
    const { f, token } = await newJob();
    let first = true;
    const lossy = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>, opts: never) => {
        if (!first) return (db.$transaction as (a: unknown, b: unknown) => Promise<unknown>)(fn, opts);
        first = false;
        await (db.$transaction as (a: unknown, b: unknown) => Promise<unknown>)(async (tx: unknown) => { await fn(tx); throw new Rollback(); }, opts).catch((e) => { if (!(e instanceof Rollback)) throw e; });
        throw new Error("outcome unknown");
      },
    } as unknown as CheckpointDb;
    expect(await persistBriefAnalysisCheckpoint(lossy, input(token))).toMatchObject({ kind: "CREATED", resolution: "ABSENCE_CONFIRMED_THEN_PERSISTED" });
    expect(await count(f.jobId)).toBe(1);
  });

  it("an existing PUBLISHED checkpoint is terminal: it is not recreated and not overwritten", async () => {
    const { f, token } = await newJob();
    await persistBriefAnalysisCheckpoint(db, input(token));
    // Prisma cannot write SQL NULL through `undefined`; raw SQL is test setup only, standing in for the future P2.2 publication transaction
    await db.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "state" = 'PUBLISHED', "resultJson" = NULL, "publishedAt" = now(), "nextPublishAt" = NULL WHERE "jobId" = ${f.jobId}`;
    expect(await persistBriefAnalysisCheckpoint(db, input(token))).toEqual({ kind: "EXISTING_TERMINAL", state: "PUBLISHED" });
    const row = await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } });
    expect(row.state).toBe("PUBLISHED");
    expect(row.resultJson).toBeNull();
  });

  it("the stored checkpoint row survives a job-delete attempt (ON DELETE RESTRICT is enforced end to end)", async () => {
    const { f, token } = await newJob();
    await persistBriefAnalysisCheckpoint(db, input(token));
    await expect(db.generationJob.delete({ where: { id: f.jobId } })).rejects.toBeDefined();
    expect(await count(f.jobId)).toBe(1);
  });

  it("P2-D1: complete evidence is stored, validated on read, and publication-eligible", async () => {
    const { f, token } = await newJob();
    expect(await persistBriefAnalysisCheckpoint(db, input(token))).toMatchObject({ kind: "CREATED", usageEvidence: "COMPLETE", publicationEligible: true });
    const v = validateCheckpointRow(await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } }));
    expect(v.kind).toBe("VALID_PENDING");
    if (v.kind === "VALID_PENDING") expect(requirePublicationEligibility(v.checkpoint)).toEqual({ eligible: true, status: "COMPLETE" });
  });

  it("P2-D1: missing usage preserves the valid result durably (SQL NULL usage) but is NOT publication-eligible, on creation and on read", async () => {
    const { f, token } = await newJob();
    expect(await persistBriefAnalysisCheckpoint(db, input(token, { usageMetadata: undefined, actualCreditsUsed: 0 }))).toMatchObject({ kind: "CREATED", usageEvidence: "MISSING", publicationEligible: false });
    const row = await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } });
    expect(row.usageMetadataJson).toBeNull();
    expect(row.resultJson).toEqual(OUTPUT);
    const v = validateCheckpointRow(row);
    expect(v.kind).toBe("VALID_PENDING");
    if (v.kind === "VALID_PENDING") expect(requirePublicationEligibility(v.checkpoint)).toMatchObject({ eligible: false, status: "MISSING" });
  });

  it("V1-D2: unstorable usage preserves the valid result and stores the sanitized sentinel (not SQL NULL); lastErrorCode stays untouched", async () => {
    const { f, token } = await newJob();
    expect(await persistBriefAnalysisCheckpoint(db, input(token, { usageMetadata: [1, 2, 3] }))).toMatchObject({ kind: "CREATED", usageEvidence: "MALFORMED", publicationEligible: false });
    const row = await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } });
    expect(row.lastErrorCode).toBeNull();
    expect(row.usageMetadataJson).toEqual(SENTINEL);
    expect(row.resultJson).toEqual(OUTPUT);
  });

  it("V1-D2: the sentinel passes the database CHECKs, survives a read, and overwriting lastErrorCode does not erase MALFORMED", async () => {
    const { f, token } = await newJob();
    await persistBriefAnalysisCheckpoint(db, input(token, { usageMetadata: null }));
    await db.briefAnalysisResultCheckpoint.update({ where: { jobId: f.jobId }, data: { lastErrorCode: "SQLSTATE_55P03" } }); // mutable recovery bookkeeping
    const v = validateCheckpointRow(await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } }));
    expect(v.kind).toBe("VALID_PENDING");
    if (v.kind === "VALID_PENDING") {
      expect(v.checkpoint.usageEvidence).toMatchObject({ status: "MALFORMED", publicationEligible: false });
      expect(requirePublicationEligibility(v.checkpoint)).toMatchObject({ eligible: false, status: "MALFORMED" });
    }
  });

  it("V1-D2: missing usage versus the sentinel are different immutable representations: replay in either direction is a CONFLICT and never overwrites", async () => {
    const a = await newJob();
    await persistBriefAnalysisCheckpoint(db, input(a.token, { usageMetadata: null }));
    const rowA = await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: a.f.jobId } });
    expect(await persistBriefAnalysisCheckpoint(db, input(a.token, { usageMetadata: undefined }))).toMatchObject({ kind: "CONFLICT" });
    expect(await persistBriefAnalysisCheckpoint(db, input(a.token, { usageMetadata: [9] }))).toMatchObject({ kind: "EXISTING_EQUIVALENT", usageEvidence: "MALFORMED" });
    expect((await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: a.f.jobId } })).resultSha256).toBe(rowA.resultSha256);
    const b = await newJob();
    await persistBriefAnalysisCheckpoint(db, input(b.token, { usageMetadata: undefined }));
    expect(await persistBriefAnalysisCheckpoint(db, input(b.token, { usageMetadata: null }))).toMatchObject({ kind: "CONFLICT" });
    expect((await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: b.f.jobId } })).usageMetadataJson).toBeNull();
    expect(rowA.resultSha256).not.toBe((await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: b.f.jobId } })).resultSha256);
  });

  it("V1-D1: null / absent cache counts persist verbatim (jsonb keeps null), validate on read, and stay publication-eligible", async () => {
    for (const usage of [{ model: "claude-test", inputTokens: 5, outputTokens: 3 }, { model: "claude-test", inputTokens: 5, outputTokens: 3, cacheCreationInputTokens: null, cacheReadInputTokens: null }]) {
      const { f, token } = await newJob();
      expect(await persistBriefAnalysisCheckpoint(db, input(token, { usageMetadata: usage }))).toMatchObject({ kind: "CREATED", usageEvidence: "COMPLETE", publicationEligible: true });
      const row = await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } });
      expect(row.usageMetadataJson).toStrictEqual(usage);
      const v = validateCheckpointRow(row);
      expect(v.kind).toBe("VALID_PENDING");
      if (v.kind === "VALID_PENDING") expect(requirePublicationEligibility(v.checkpoint)).toEqual({ eligible: true, status: "COMPLETE" });
      expect(await persistBriefAnalysisCheckpoint(db, input(token, { usageMetadata: usage }))).toMatchObject({ kind: "EXISTING_EQUIVALENT", usageEvidence: "COMPLETE" });
    }
  });

  it("V1-D1: explicit zero input / output with absent cache counts and zero credits is VERIFIED_ZERO; missing input is not", async () => {
    const a = await newJob();
    expect(await persistBriefAnalysisCheckpoint(db, input(a.token, { actualCreditsUsed: 0, usageMetadata: { model: "claude-test", inputTokens: 0, outputTokens: 0 } }))).toMatchObject({ usageEvidence: "VERIFIED_ZERO", publicationEligible: true });
    const b = await newJob();
    expect(await persistBriefAnalysisCheckpoint(db, input(b.token, { actualCreditsUsed: 0, usageMetadata: { model: "claude-test", outputTokens: 0 } }))).toMatchObject({ usageEvidence: "INCOMPLETE", publicationEligible: false });
  });

  it("V1-D3: an acknowledgement lost AFTER a real commit, followed by ownership loss, reports an ambiguity-tagged outcome while the committed row exists", async () => {
    const { f, token } = await newJob();
    let calls = 0;
    const lossy = {
      $transaction: async (fn: never, opts: never) => {
        calls++;
        const r = await (db.$transaction as (a: never, b: never) => Promise<unknown>)(fn, opts);
        if (calls === 1) {
          await db.generationJob.update({ where: { id: f.jobId }, data: { lockedBy: `taken-over-${randomUUID().slice(0, 8)}` } }); // another episode takes the job
          throw new Error("acknowledgement lost");
        }
        return r;
      },
    } as unknown as CheckpointDb;
    const out = await persistBriefAnalysisCheckpoint(lossy, input(token));
    expect(out).toMatchObject({ kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH", afterAmbiguity: true });
    expect(await count(f.jobId)).toBe(1); // the original DID commit
  });

  it("P2-D4 / F9: a payload that passes the runtime validator but exceeds the DATABASE jsonb limit is a confirmed, non-retryable constraint violation (no row, no retry)", async () => {
    const { f, token } = await newJob();
    const n = Math.floor(1_048_576 / 303) + 50; // each 1e300 is 6 bytes canonically but 301 digits in jsonb text
    const output = { recommendations: [{ key: "k", kind: "recommendation", summary: "s", suggestedValueJson: { a: Array.from({ length: n }, () => 1e300) } }], clarificationQuestions: [] };
    const out = await persistBriefAnalysisCheckpoint(db, input(token, { output }));
    // Runtime verification item: the constraint name and SQLSTATE are read from the Prisma error text; if Prisma's create() error carries neither, this
    // would surface as UNEXPECTED_FAILURE (still not retried, still not permanent) and the classifier needs the observed shape.
    expect(out).toMatchObject({ kind: "CHECKPOINT_CONSTRAINT_VIOLATION", constraint: "RESULT_PAYLOAD" });
    expect(await count(f.jobId)).toBe(0);
  });

  it("P2-D3: ambiguous-acknowledgement resolution never changes publishAttempts or other bookkeeping", async () => {
    const { f, token } = await newJob();
    let first = true;
    const lossy = { $transaction: async (fn: never, opts: never) => { const r = await (db.$transaction as (a: never, b: never) => Promise<unknown>)(fn, opts); if (first) { first = false; throw new Error("acknowledgement lost"); } return r; } } as unknown as CheckpointDb;
    await persistBriefAnalysisCheckpoint(lossy, input(token));
    const row = await db.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId: f.jobId } });
    expect(row).toMatchObject({ publishAttempts: 0, nextPublishAt: null, lastErrorCode: null });
  });
});
