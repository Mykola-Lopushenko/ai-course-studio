-- A4-R3-4C.1: provider spend and execution foundation. PURELY ADDITIVE. DATABASE FOUNDATION ONLY.
--
-- Hand-written (the Prisma schema engine is not available in the authoring sandbox); the DDL mirrors what Prisma
-- generates for the models in schema.prisma, plus the CHECK constraints and triggers Prisma cannot express.
--
-- It creates 3 enums and 3 tables (ProviderExecutionAttempt, ProviderSpendCounter, ProviderSendGate) and adds NO
-- column to any existing table, alters no existing enum, backfills nothing and creates no historical attempt or spend
-- row. It contains no DROP, TRUNCATE, DELETE or data UPDATE against existing objects. Existing generation jobs and
-- every existing stage are unaffected. Nothing in the application reads or writes these tables yet.
--
-- Provider spend (platform exposure, integer micro-USD) is a SEPARATE system from customer credits: no object here
-- references the credit ledger or any credit amount.
--
-- Every foreign key is ON DELETE RESTRICT, and a trigger forbids deleting an attempt: financial history is never
-- removed by a cascade or by accident (same convention as CreditLedgerEntry and the Slide Plan tables).

-- CreateEnum
CREATE TYPE "ProviderExecutionAttemptState" AS ENUM ('SEND_AUTHORIZED', 'COMPLETED_KNOWN_COST', 'FAILED_KNOWN_COST', 'UNKNOWN_COST', 'PROVEN_NOT_SENT');
CREATE TYPE "ProviderCostReconciliationSource" AS ENUM ('TRUSTED_LATE_RESPONSE', 'MANUAL_ADMIN');
CREATE TYPE "ProviderSpendCounterScope" AS ENUM ('GLOBAL_DAILY_SPEND', 'USER_DAILY_SPEND', 'USER_MONTHLY_SPEND', 'GLOBAL_DAILY_FAILED_COST');

-- CreateTable
CREATE TABLE "ProviderExecutionAttempt" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "executionMode" TEXT NOT NULL,
    "state" "ProviderExecutionAttemptState" NOT NULL DEFAULT 'SEND_AUTHORIZED',
    "sendAuthorizedAt" TIMESTAMP(3) NOT NULL,
    "inFlightUntil" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "authorizationFingerprint" TEXT NOT NULL,
    "pricingSnapshotJson" JSONB NOT NULL,
    "estimatedCeilingMicroUsd" BIGINT NOT NULL,
    "limitConfigFingerprint" TEXT NOT NULL,
    "limitConfigJson" JSONB NOT NULL,
    "globalDayKey" TEXT NOT NULL,
    "userDayKey" TEXT NOT NULL,
    "userMonthKey" TEXT NOT NULL,
    "actualProviderCostMicroUsd" BIGINT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cacheCreationInputTokens" INTEGER,
    "cacheReadInputTokens" INTEGER,
    "providerRequestId" TEXT,
    "errorCategory" TEXT,
    "httpStatus" INTEGER,
    "unknownRecordedAt" TIMESTAMP(3),
    "reconciliationSource" "ProviderCostReconciliationSource",
    "reconciledAt" TIMESTAMP(3),
    "reconciledBy" TEXT,
    "reconciliationReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderExecutionAttempt_pkey" PRIMARY KEY ("id"),

    -- Identity text is non-blank and bounded.
    CONSTRAINT "ProviderExecutionAttempt_text_bounds" CHECK (
        length(btrim("stage")) > 0 AND length("stage") <= 64
        AND length(btrim("provider")) > 0 AND length("provider") <= 64
        AND length(btrim("model")) > 0 AND length("model") <= 128
        AND length(btrim("executionMode")) > 0 AND length("executionMode") <= 64
    ),
    -- Exposure bound is strictly positive. Cost has NO upper bound: an overrun above the ceiling is a financial anomaly
    -- to record and investigate, never a value the database discards.
    CONSTRAINT "ProviderExecutionAttempt_ceiling_positive" CHECK ("estimatedCeilingMicroUsd" > 0),
    CONSTRAINT "ProviderExecutionAttempt_cost_nonnegative" CHECK (
        "actualProviderCostMicroUsd" IS NULL OR "actualProviderCostMicroUsd" >= 0
    ),
    -- NULL cost = UNKNOWN. A known cost (0 included) exists exactly in the three known-cost states.
    CONSTRAINT "ProviderExecutionAttempt_state_matches_cost" CHECK (
        ("actualProviderCostMicroUsd" IS NOT NULL)
        = ("state" IN ('COMPLETED_KNOWN_COST', 'FAILED_KNOWN_COST', 'PROVEN_NOT_SENT'))
    ),
    CONSTRAINT "ProviderExecutionAttempt_state_matches_finished" CHECK (
        ("finishedAt" IS NOT NULL)
        = ("state" IN ('COMPLETED_KNOWN_COST', 'FAILED_KNOWN_COST', 'PROVEN_NOT_SENT'))
    ),
    -- Token usage: all four counts or none, never negative, and only alongside a known cost.
    CONSTRAINT "ProviderExecutionAttempt_usage_all_or_none" CHECK (
        ("inputTokens" IS NULL AND "outputTokens" IS NULL AND "cacheCreationInputTokens" IS NULL AND "cacheReadInputTokens" IS NULL)
        OR (
            "inputTokens" IS NOT NULL AND "outputTokens" IS NOT NULL
            AND "cacheCreationInputTokens" IS NOT NULL AND "cacheReadInputTokens" IS NOT NULL
            AND "inputTokens" >= 0 AND "outputTokens" >= 0
            AND "cacheCreationInputTokens" >= 0 AND "cacheReadInputTokens" >= 0
        )
    ),
    CONSTRAINT "ProviderExecutionAttempt_usage_needs_known_cost" CHECK (
        "inputTokens" IS NULL OR "actualProviderCostMicroUsd" IS NOT NULL
    ),
    -- Proven not sent: known ZERO cost, no usage, no provider request id.
    CONSTRAINT "ProviderExecutionAttempt_not_sent_is_zero" CHECK (
        "state" <> 'PROVEN_NOT_SENT'
        OR ("actualProviderCostMicroUsd" = 0 AND "inputTokens" IS NULL AND "providerRequestId" IS NULL)
    ),
    -- UNKNOWN_COST records when it became unknown.
    CONSTRAINT "ProviderExecutionAttempt_unknown_has_marker" CHECK (
        "state" <> 'UNKNOWN_COST' OR "unknownRecordedAt" IS NOT NULL
    ),
    -- Reconciliation (trusted late response or manual admin) only ever resolves a previously UNKNOWN attempt.
    CONSTRAINT "ProviderExecutionAttempt_reconciliation_consistent" CHECK (
        (
            "reconciliationSource" IS NULL AND "reconciledAt" IS NULL
            AND "reconciledBy" IS NULL AND "reconciliationReason" IS NULL
        )
        OR (
            "reconciliationSource" IS NOT NULL AND "reconciledAt" IS NOT NULL
            AND "unknownRecordedAt" IS NOT NULL
            AND "state" NOT IN ('SEND_AUTHORIZED', 'UNKNOWN_COST')
            AND (
                "reconciliationSource" <> 'MANUAL_ADMIN'
                OR ("reconciledBy" IS NOT NULL AND "reconciliationReason" IS NOT NULL)
            )
        )
    ),
    CONSTRAINT "ProviderExecutionAttempt_reconciliation_text" CHECK (
        ("reconciledBy" IS NULL OR (length(btrim("reconciledBy")) > 0 AND length("reconciledBy") <= 128))
        AND ("reconciliationReason" IS NULL OR (length(btrim("reconciliationReason")) > 0 AND length("reconciliationReason") <= 500))
    ),
    CONSTRAINT "ProviderExecutionAttempt_fingerprints_hex" CHECK (
        "authorizationFingerprint" ~ '^[0-9a-f]{64}$' AND "limitConfigFingerprint" ~ '^[0-9a-f]{64}$'
    ),
    CONSTRAINT "ProviderExecutionAttempt_json_objects" CHECK (
        jsonb_typeof("pricingSnapshotJson") = 'object' AND jsonb_typeof("limitConfigJson") = 'object'
    ),
    -- UTC accounting-period identities: one UTC day for the global and user daily scopes, and that day's month.
    CONSTRAINT "ProviderExecutionAttempt_period_keys" CHECK (
        "globalDayKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
        AND "userDayKey" = "globalDayKey"
        AND "userMonthKey" = left("globalDayKey", 7)
    ),
    CONSTRAINT "ProviderExecutionAttempt_timestamps_ordered" CHECK (
        "inFlightUntil" > "sendAuthorizedAt"
        AND ("finishedAt" IS NULL OR "finishedAt" >= "sendAuthorizedAt")
    ),
    -- Sanitized diagnostics only: safe-character request id, lowercase category slug, valid HTTP status.
    CONSTRAINT "ProviderExecutionAttempt_request_id_shape" CHECK (
        "providerRequestId" IS NULL OR "providerRequestId" ~ '^[A-Za-z0-9_.-]{1,128}$'
    ),
    CONSTRAINT "ProviderExecutionAttempt_error_category_shape" CHECK (
        "errorCategory" IS NULL OR "errorCategory" ~ '^[a-z][a-z0-9-]{0,39}$'
    ),
    CONSTRAINT "ProviderExecutionAttempt_http_status_range" CHECK (
        "httpStatus" IS NULL OR ("httpStatus" >= 100 AND "httpStatus" <= 599)
    )
);

-- CreateTable
CREATE TABLE "ProviderSpendCounter" (
    "id" TEXT NOT NULL,
    "scope" "ProviderSpendCounterScope" NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "reservedMicroUsd" BIGINT NOT NULL DEFAULT 0,
    "settledMicroUsd" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderSpendCounter_pkey" PRIMARY KEY ("id"),
    -- Budgets are configuration, not columns: nothing here caps settled cost (an overrun may exceed a budget).
    CONSTRAINT "ProviderSpendCounter_nonnegative" CHECK ("reservedMicroUsd" >= 0 AND "settledMicroUsd" >= 0),
    -- 'platform' for the GLOBAL_* scopes; a non-blank id (never 'platform') for the USER_* scopes.
    CONSTRAINT "ProviderSpendCounter_scope_key" CHECK (
        CASE
            WHEN "scope" IN ('GLOBAL_DAILY_SPEND', 'GLOBAL_DAILY_FAILED_COST') THEN "scopeKey" = 'platform'
            ELSE "scopeKey" <> 'platform' AND length(btrim("scopeKey")) > 0 AND length("scopeKey") <= 64
        END
    ),
    -- UTC 'YYYY-MM' for the monthly scope, UTC 'YYYY-MM-DD' for every other scope.
    CONSTRAINT "ProviderSpendCounter_period_key" CHECK (
        CASE
            WHEN "scope" = 'USER_MONTHLY_SPEND' THEN "periodKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
            ELSE "periodKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
        END
    )
);

-- CreateTable
CREATE TABLE "ProviderSendGate" (
    "id" TEXT NOT NULL,
    "gateKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderSendGate_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ProviderSendGate_key_shape" CHECK ("gateKey" ~ '^[a-z][a-z0-9_:.-]{0,63}$')
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderExecutionAttempt_jobId_key" ON "ProviderExecutionAttempt"("jobId");
CREATE INDEX "ProviderExecutionAttempt_state_inFlightUntil_idx" ON "ProviderExecutionAttempt"("state", "inFlightUntil");
CREATE INDEX "ProviderExecutionAttempt_globalDayKey_state_idx" ON "ProviderExecutionAttempt"("globalDayKey", "state");
CREATE INDEX "ProviderExecutionAttempt_userId_userDayKey_idx" ON "ProviderExecutionAttempt"("userId", "userDayKey");
CREATE INDEX "ProviderExecutionAttempt_userId_userMonthKey_idx" ON "ProviderExecutionAttempt"("userId", "userMonthKey");
CREATE INDEX "ProviderExecutionAttempt_workspaceId_idx" ON "ProviderExecutionAttempt"("workspaceId");
CREATE UNIQUE INDEX "ProviderSpendCounter_scope_scopeKey_periodKey_key" ON "ProviderSpendCounter"("scope", "scopeKey", "periodKey");
CREATE INDEX "ProviderSpendCounter_scope_periodKey_idx" ON "ProviderSpendCounter"("scope", "periodKey");
CREATE UNIQUE INDEX "ProviderSendGate_gateKey_key" ON "ProviderSendGate"("gateKey");

-- AddForeignKey
ALTER TABLE "ProviderExecutionAttempt" ADD CONSTRAINT "ProviderExecutionAttempt_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "GenerationJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProviderExecutionAttempt" ADD CONSTRAINT "ProviderExecutionAttempt_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProviderExecutionAttempt" ADD CONSTRAINT "ProviderExecutionAttempt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------
-- Integrity triggers (rules Prisma cannot express). Each raises a descriptive error with ERRCODE 23514.
-- ---------------------------------------------------------------------------------------------------------------

-- INSERT: an attempt is born SEND_AUTHORIZED, and its attribution must match the job (user, stage) and the job's quote
-- (workspace). The at-most-once-per-job rule is the UNIQUE index on "jobId", not this trigger.
CREATE FUNCTION "provider_execution_attempt_before_insert"() RETURNS trigger AS $$
DECLARE
    job_user TEXT;
    job_stage TEXT;
    quote_workspace TEXT;
BEGIN
    SELECT j."userId", j."stage", q."workspaceId" INTO job_user, job_stage, quote_workspace
        FROM "GenerationJob" j JOIN "GenerationQuote" q ON q."id" = j."quoteId"
        WHERE j."id" = NEW."jobId";
    IF job_user IS NULL OR job_user <> NEW."userId" OR job_stage <> NEW."stage" OR quote_workspace <> NEW."workspaceId" THEN
        RAISE EXCEPTION 'ProviderExecutionAttempt: user, stage and workspace must match generation job %', NEW."jobId"
            USING ERRCODE = '23514';
    END IF;
    IF NEW."state" <> 'SEND_AUTHORIZED' THEN
        RAISE EXCEPTION 'ProviderExecutionAttempt: a new attempt must start as SEND_AUTHORIZED'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ProviderExecutionAttempt_before_insert" BEFORE INSERT ON "ProviderExecutionAttempt"
    FOR EACH ROW EXECUTE FUNCTION "provider_execution_attempt_before_insert"();

-- UPDATE: identity, authorization, pricing, limits, ceiling and period keys are immutable. The state only moves along
-- the permitted matrix, a terminal state never changes again (so a known cost can never be re-settled), and every
-- UNKNOWN_COST resolution must be an explicit reconciliation.
--
--   SEND_AUTHORIZED -> COMPLETED_KNOWN_COST | FAILED_KNOWN_COST | UNKNOWN_COST | PROVEN_NOT_SENT   (no reconciliation)
--   UNKNOWN_COST    -> COMPLETED_KNOWN_COST | FAILED_KNOWN_COST | PROVEN_NOT_SENT                  (reconciliation required;
--                                                                                                   PROVEN_NOT_SENT: MANUAL_ADMIN only)
--   COMPLETED_KNOWN_COST, FAILED_KNOWN_COST, PROVEN_NOT_SENT: terminal.
--   Any update that leaves the state unchanged must change nothing except "updatedAt".
CREATE FUNCTION "provider_execution_attempt_before_update"() RETURNS trigger AS $$
BEGIN
    IF NEW."id" IS DISTINCT FROM OLD."id"
        OR NEW."jobId" IS DISTINCT FROM OLD."jobId"
        OR NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId"
        OR NEW."userId" IS DISTINCT FROM OLD."userId"
        OR NEW."stage" IS DISTINCT FROM OLD."stage"
        OR NEW."provider" IS DISTINCT FROM OLD."provider"
        OR NEW."model" IS DISTINCT FROM OLD."model"
        OR NEW."executionMode" IS DISTINCT FROM OLD."executionMode"
        OR NEW."sendAuthorizedAt" IS DISTINCT FROM OLD."sendAuthorizedAt"
        OR NEW."inFlightUntil" IS DISTINCT FROM OLD."inFlightUntil"
        OR NEW."authorizationFingerprint" IS DISTINCT FROM OLD."authorizationFingerprint"
        OR NEW."pricingSnapshotJson" IS DISTINCT FROM OLD."pricingSnapshotJson"
        OR NEW."estimatedCeilingMicroUsd" IS DISTINCT FROM OLD."estimatedCeilingMicroUsd"
        OR NEW."limitConfigFingerprint" IS DISTINCT FROM OLD."limitConfigFingerprint"
        OR NEW."limitConfigJson" IS DISTINCT FROM OLD."limitConfigJson"
        OR NEW."globalDayKey" IS DISTINCT FROM OLD."globalDayKey"
        OR NEW."userDayKey" IS DISTINCT FROM OLD."userDayKey"
        OR NEW."userMonthKey" IS DISTINCT FROM OLD."userMonthKey"
        OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
        RAISE EXCEPTION 'ProviderExecutionAttempt %: identity, authorization, pricing, limits, ceiling and periods are immutable', OLD."id"
            USING ERRCODE = '23514';
    END IF;

    IF NEW."state" = OLD."state" THEN
        IF NEW."finishedAt" IS DISTINCT FROM OLD."finishedAt"
            OR NEW."actualProviderCostMicroUsd" IS DISTINCT FROM OLD."actualProviderCostMicroUsd"
            OR NEW."inputTokens" IS DISTINCT FROM OLD."inputTokens"
            OR NEW."outputTokens" IS DISTINCT FROM OLD."outputTokens"
            OR NEW."cacheCreationInputTokens" IS DISTINCT FROM OLD."cacheCreationInputTokens"
            OR NEW."cacheReadInputTokens" IS DISTINCT FROM OLD."cacheReadInputTokens"
            OR NEW."providerRequestId" IS DISTINCT FROM OLD."providerRequestId"
            OR NEW."errorCategory" IS DISTINCT FROM OLD."errorCategory"
            OR NEW."httpStatus" IS DISTINCT FROM OLD."httpStatus"
            OR NEW."unknownRecordedAt" IS DISTINCT FROM OLD."unknownRecordedAt"
            OR NEW."reconciliationSource" IS DISTINCT FROM OLD."reconciliationSource"
            OR NEW."reconciledAt" IS DISTINCT FROM OLD."reconciledAt"
            OR NEW."reconciledBy" IS DISTINCT FROM OLD."reconciledBy"
            OR NEW."reconciliationReason" IS DISTINCT FROM OLD."reconciliationReason" THEN
            RAISE EXCEPTION 'ProviderExecutionAttempt %: a change must move the state forward (state % is unchanged)', OLD."id", OLD."state"
                USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF OLD."state" = 'SEND_AUTHORIZED' THEN
        IF NEW."reconciliationSource" IS NOT NULL THEN
            RAISE EXCEPTION 'ProviderExecutionAttempt %: only an UNKNOWN_COST attempt can be reconciled', OLD."id"
                USING ERRCODE = '23514';
        END IF;
        -- NEW."state" is any other value here; the CHECK constraints validate the fields each target state requires.
    ELSIF OLD."state" = 'UNKNOWN_COST' THEN
        IF NEW."state" NOT IN ('COMPLETED_KNOWN_COST', 'FAILED_KNOWN_COST', 'PROVEN_NOT_SENT') THEN
            RAISE EXCEPTION 'ProviderExecutionAttempt %: UNKNOWN_COST can only be resolved to a known-cost or proven-not-sent state', OLD."id"
                USING ERRCODE = '23514';
        END IF;
        IF NEW."reconciliationSource" IS NULL THEN
            RAISE EXCEPTION 'ProviderExecutionAttempt %: resolving UNKNOWN_COST requires a reconciliation source', OLD."id"
                USING ERRCODE = '23514';
        END IF;
        IF NEW."state" = 'PROVEN_NOT_SENT' AND NEW."reconciliationSource" <> 'MANUAL_ADMIN' THEN
            RAISE EXCEPTION 'ProviderExecutionAttempt %: only a manual administrative reconciliation can prove a request was not sent', OLD."id"
                USING ERRCODE = '23514';
        END IF;
        IF NEW."unknownRecordedAt" IS DISTINCT FROM OLD."unknownRecordedAt" THEN
            RAISE EXCEPTION 'ProviderExecutionAttempt %: unknownRecordedAt is immutable once set', OLD."id"
                USING ERRCODE = '23514';
        END IF;
    ELSE
        RAISE EXCEPTION 'ProviderExecutionAttempt %: state % is terminal and cannot change', OLD."id", OLD."state"
            USING ERRCODE = '23514';
    END IF;

    -- unknownRecordedAt may be set only by the SEND_AUTHORIZED -> UNKNOWN_COST transition.
    IF NEW."unknownRecordedAt" IS DISTINCT FROM OLD."unknownRecordedAt"
        AND NOT (OLD."state" = 'SEND_AUTHORIZED' AND NEW."state" = 'UNKNOWN_COST') THEN
        RAISE EXCEPTION 'ProviderExecutionAttempt %: unknownRecordedAt can only be set when the attempt becomes UNKNOWN_COST', OLD."id"
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ProviderExecutionAttempt_before_update" BEFORE UPDATE ON "ProviderExecutionAttempt"
    FOR EACH ROW EXECUTE FUNCTION "provider_execution_attempt_before_update"();

-- DELETE: financial execution history is never deleted. (TRUNCATE is a privileged administrative act and is not trapped.)
CREATE FUNCTION "provider_execution_attempt_no_delete"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ProviderExecutionAttempt is retained financial history: DELETE is not allowed' USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ProviderExecutionAttempt_no_delete" BEFORE DELETE ON "ProviderExecutionAttempt"
    FOR EACH ROW EXECUTE FUNCTION "provider_execution_attempt_no_delete"();
