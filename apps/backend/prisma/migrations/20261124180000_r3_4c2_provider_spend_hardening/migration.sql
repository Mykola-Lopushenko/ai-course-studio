-- A4-R3-4C.2: provider spend hardening (audit findings F-1, F-3, calendar validity). PURELY ADDITIVE.
--
-- It creates one immutable SQL function and adds three CHECK constraints. It does NOT edit the applied migration
-- 20261123230000_r3_4c1_provider_spend_foundation, alters no column, changes no enum, backfills nothing and rewrites no
-- row. Prisma does not model CHECK constraints or functions, so schema.prisma is unchanged and `prisma migrate diff`
-- is unaffected.
--
-- If any existing row violates one of these constraints, ALTER TABLE ... ADD CONSTRAINT fails and the migration aborts
-- without changing anything: financial history is never silently rewritten. (No application code wrote to these
-- tables before this release, so a deployment with rows in them is unexpected and must be investigated first.)
--
-- Timestamp semantics (F-6): "sendAuthorizedAt" is TIMESTAMP(3) WITHOUT TIME ZONE and always holds UTC wall-clock time.
-- Every expression below uses only timestamp-without-time-zone arithmetic and integer formatting, so the result does not
-- depend on the session TimeZone, DateStyle or locale.

-- ATOMICITY: the whole file is one explicit transaction (BEGIN ... COMMIT). PostgreSQL DDL is transactional and every
-- statement here (CREATE FUNCTION, ALTER TABLE ... ADD CONSTRAINT) is allowed inside a transaction block, so a failure of
-- any statement rolls back all of them and leaves the database exactly as it was (the migration is then recorded as failed
-- by Prisma and must be investigated; nothing is silently half-applied). This does not rely on how a client batches statements.
BEGIN;

-- A real calendar day key: 'YYYY-MM-DD' with a month in 01-12 and a day that exists in that month, leap years included
-- (divisible by 4, except century years not divisible by 400). CASE guarantees the casts run only after the shape check.
CREATE FUNCTION "provider_spend_is_valid_day_key"(k TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE
        WHEN k !~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' THEN FALSE
        ELSE substr(k, 9, 2)::INT <= CASE substr(k, 6, 2)::INT
            WHEN 2 THEN CASE
                WHEN (substr(k, 1, 4)::INT % 4 = 0 AND (substr(k, 1, 4)::INT % 100 <> 0 OR substr(k, 1, 4)::INT % 400 = 0))
                THEN 29 ELSE 28 END
            WHEN 4 THEN 30 WHEN 6 THEN 30 WHEN 9 THEN 30 WHEN 11 THEN 30
            ELSE 31 END
    END
$$;

-- F-1: the stored accounting day (and therefore, through the existing period_keys CHECK, the user day and month) must be
-- the UTC calendar day of the attempt's own "sendAuthorizedAt". A valid-looking but wrong key is rejected, and because
-- the key is derived from a real timestamp it is necessarily a real calendar date. Settlement and reconciliation never
-- change the key (the 4C.1 update trigger already makes it immutable).
ALTER TABLE "ProviderExecutionAttempt" ADD CONSTRAINT "ProviderExecutionAttempt_period_matches_authorization" CHECK (
    "globalDayKey" = lpad(extract(year FROM "sendAuthorizedAt")::INT::TEXT, 4, '0')
        || '-' || lpad(extract(month FROM "sendAuthorizedAt")::INT::TEXT, 2, '0')
        || '-' || lpad(extract(day FROM "sendAuthorizedAt")::INT::TEXT, 2, '0')
);

-- F-3: a SEND_AUTHORIZED attempt records only that a send was authorised. It can carry no outcome, response metadata,
-- cost, usage, completion or reconciliation fact. (Rows legitimately acquire these only by moving to another state.)
-- The name sorts before the other constraints on purpose: it is the reason reported for an insert that carries outcome data.
ALTER TABLE "ProviderExecutionAttempt" ADD CONSTRAINT "ProviderExecutionAttempt_authorized_no_outcome" CHECK (
    "state" <> 'SEND_AUTHORIZED' OR (
        "unknownRecordedAt" IS NULL AND "providerRequestId" IS NULL AND "errorCategory" IS NULL AND "httpStatus" IS NULL
        AND "finishedAt" IS NULL AND "actualProviderCostMicroUsd" IS NULL
        AND "inputTokens" IS NULL AND "outputTokens" IS NULL
        AND "cacheCreationInputTokens" IS NULL AND "cacheReadInputTokens" IS NULL
        AND "reconciliationSource" IS NULL AND "reconciledAt" IS NULL
        AND "reconciledBy" IS NULL AND "reconciliationReason" IS NULL
    )
);

-- Calendar validity of counter periods: the 4C.1 CHECK validates only the shape, so '2026-02-31' was accepted. The
-- monthly shape (month 01-12) is already exact. The name sorts AFTER the 4C.1 shape constraint so that malformed keys
-- keep reporting that constraint first.
ALTER TABLE "ProviderSpendCounter" ADD CONSTRAINT "ProviderSpendCounter_period_valid_date" CHECK (
    CASE
        WHEN "scope" = 'USER_MONTHLY_SPEND' THEN "periodKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
        ELSE "provider_spend_is_valid_day_key"("periodKey")
    END
);

COMMIT;
