-- UX-3C.5A.4A.P2.1: durable Brief-analysis result checkpoint foundation. PURELY ADDITIVE.
--
-- Creates ONE enum, ONE table, its primary key, a UNIQUE index on "jobId", two secondary indexes, ONE foreign key to "GenerationJob" and
-- table-local CHECK constraints. It contains no DROP, TRUNCATE, DELETE, data UPDATE or backfill, alters no existing table, column, enum, index,
-- constraint, trigger or function, and touches no financial table. The existing 21 migrations are not edited. Nothing in the application reads or
-- writes the new table yet (P2.2 / A.4A.2 integrate it), so the migration changes no runtime behavior by itself.
--
-- Prisma cannot express CHECK constraints, so they are hand-written here; schema.prisma documents them and the runtime validator
-- (modules/generation/briefAnalysisCheckpoint.ts) enforces the same rules before any insert.
--
-- NULL SAFETY: a CHECK passes when its expression is TRUE *or UNKNOWN*. Every constraint below is written so that no operand of a comparison can be NULL:
-- nullable columns are only ever tested with IS NULL / IS NOT NULL (never compared with = or ~ unguarded), and every comparison on a nullable column sits
-- behind an "IS NULL OR (...)" guard, so UNKNOWN cannot silently admit an invalid row. JSON null (jsonb 'null') is distinct from SQL NULL and is rejected
-- by jsonb_typeof(...) = 'object'.
--
-- FOREIGN KEY LOCKING (static analysis, not verified against a database): ALTER TABLE ... ADD FOREIGN KEY on the NEW, EMPTY table takes SHARE ROW EXCLUSIVE
-- on the referenced "GenerationJob" table for the duration of the statement (blocking concurrent writes to GenerationJob, not reads) and validates zero
-- rows, so the lock is held only momentarily. The whole file is one transaction. After deployment, every INSERT into the new table takes FOR KEY SHARE on the
-- referenced job row, which conflicts with FOR UPDATE / non-key-preserving updates of that job row - the same behavior as the existing ProviderExecutionAttempt FK.
--
-- ON DELETE RESTRICT: a checkpoint (potentially an unpublished PAID result) can never be orphaned or cascade-deleted. GenerationJob is already referenced
-- with default RESTRICT by Course/User/GenerationQuote/ProviderExecutionAttempt, and the only delete path in the application (deleteCourse) already fails closed.
--
-- Size ceilings: TWO INDEPENDENT limits measured in DIFFERENT representations (there is no guaranteed conversion ratio between them).
--   Database (this file): octet_length of the jsonb::text rendering - result <= 1048576 bytes (1 MiB), usage metadata <= 16384 bytes (16 KiB).
--   Runtime (briefAnalysisCheckpoint.ts): UTF-8 byte length of the canonical JSON text - result <= 524288 (512 KiB), usage metadata <= 8192 (8 KiB).
-- jsonb text is PostgreSQL's own rendering (spaces after ':' and ',', normalized numbers such as 1e+300 rendered in full, re-escaped strings), so a payload that
-- passes the runtime limit can in principle exceed the database limit; the insert then fails with SQLSTATE 23514 on the *_payload constraint and the application
-- classifies it as a confirmed, non-retryable constraint violation. Nothing is truncated and no limit is raised by this migration.
-- brief_analysis output is requested with max_tokens = DEFAULT_MAX_TOKENS = 4096 (claudeProvider.ts), far below either limit for ordinary content.
--
-- Transition rules (PENDING_PUBLICATION -> PUBLISHED | ABANDONED, hash and abandonedAt immutability) are NOT enforced here (no triggers are authorized);
-- they must be enforced by state-guarded updateMany inside the job-row-locked transaction of the integrating stage.

BEGIN;

-- CreateEnum
CREATE TYPE "BriefAnalysisCheckpointState" AS ENUM ('PENDING_PUBLICATION', 'PUBLISHED', 'ABANDONED');

-- CreateTable
CREATE TABLE "BriefAnalysisResultCheckpoint" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "state" "BriefAnalysisCheckpointState" NOT NULL DEFAULT 'PENDING_PUBLICATION',
    "resultJson" JSONB,
    "actualCreditsUsed" INTEGER NOT NULL,
    "usageMetadataJson" JSONB,
    "inputSnapshotSha256" TEXT NOT NULL,
    "resultSha256" TEXT NOT NULL,
    "publishAttempts" INTEGER NOT NULL DEFAULT 0,
    "nextPublishAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "abandonedAt" TIMESTAMP(3),
    "payloadPurgedAt" TIMESTAMP(3),

    CONSTRAINT "BriefAnalysisResultCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BriefAnalysisResultCheckpoint_jobId_key" ON "BriefAnalysisResultCheckpoint"("jobId");

-- CreateIndex
CREATE INDEX "BriefAnalysisResultCheckpoint_state_nextPublishAt_idx" ON "BriefAnalysisResultCheckpoint"("state", "nextPublishAt");

-- CreateIndex
CREATE INDEX "BriefAnalysisResultCheckpoint_state_abandonedAt_idx" ON "BriefAnalysisResultCheckpoint"("state", "abandonedAt");

-- AddForeignKey
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "GenerationJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Checkpoint payload contract version: only version 1 exists. An unknown version must never be inserted.
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_schema_version" CHECK (
    "schemaVersion" = 1
);

-- The exact provider-reported whole-credit value; never negative. (Zero is a valid provider value; a MISSING value cannot exist: the column is NOT NULL.)
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_credits_nonnegative" CHECK (
    "actualCreditsUsed" >= 0
);

-- Recovery bookkeeping. publishAttempts 0..1000 is ONLY a database integrity ceiling, NOT the recovery limit: the approved application limits (20 total publication
-- attempts, 3 per episode, never a 21st) are enforced by the P2.2 recovery code under the job-row ownership fence. Plus a sanitized error-code shape.
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_attempts_range" CHECK (
    "publishAttempts" >= 0 AND "publishAttempts" <= 1000
);
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_error_code_shape" CHECK (
    "lastErrorCode" IS NULL OR "lastErrorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'
);

-- SHA-256: exactly 64 lowercase hexadecimal characters (both NOT NULL, so the comparison is never UNKNOWN).
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_hash_format" CHECK (
    "inputSnapshotSha256" ~ '^[0-9a-f]{64}$' AND "resultSha256" ~ '^[0-9a-f]{64}$'
);

-- Payload shape and size. A non-NULL result/usage must be a JSON OBJECT (jsonb 'null', arrays and scalars are rejected) within the size ceiling.
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_result_payload" CHECK (
    "resultJson" IS NULL OR (jsonb_typeof("resultJson") = 'object' AND octet_length("resultJson"::text) <= 1048576)
);
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_usage_payload" CHECK (
    "usageMetadataJson" IS NULL OR (jsonb_typeof("usageMetadataJson") = 'object' AND octet_length("usageMetadataJson"::text) <= 16384)
);

-- PENDING_PUBLICATION: payload required, no terminal timestamps.
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_pending_shape" CHECK (
    "state" <> 'PENDING_PUBLICATION' OR (
        "resultJson" IS NOT NULL AND "publishedAt" IS NULL AND "abandonedAt" IS NULL AND "payloadPurgedAt" IS NULL
    )
);

-- PUBLISHED: duplicate payload cleared, publication timestamp set, nothing left to schedule.
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_published_shape" CHECK (
    "state" <> 'PUBLISHED' OR (
        "resultJson" IS NULL AND "publishedAt" IS NOT NULL AND "abandonedAt" IS NULL AND "payloadPurgedAt" IS NULL AND "nextPublishAt" IS NULL
    )
);

-- ABANDONED: abandonment timestamp set (the retention clock), nothing scheduled, never published; the payload is present exactly until payloadPurgedAt is set.
ALTER TABLE "BriefAnalysisResultCheckpoint" ADD CONSTRAINT "BriefAnalysisResultCheckpoint_abandoned_shape" CHECK (
    "state" <> 'ABANDONED' OR (
        "abandonedAt" IS NOT NULL AND "publishedAt" IS NULL AND "nextPublishAt" IS NULL
        AND (("resultJson" IS NULL) = ("payloadPurgedAt" IS NOT NULL))
    )
);

COMMIT;
