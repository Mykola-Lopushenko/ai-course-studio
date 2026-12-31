-- UX-3C.5A.4B.4 (D1 / D2): at most ONE active brief_analysis generation job per Course. PURELY ADDITIVE: one partial unique index.
--
-- Hand-written because Prisma cannot express partial indexes in schema.prisma (same reason and same convention as the R3-4A migration
-- 20261119230000_r3_4a_active_slide_plan_job_unique). It touches no table, column, enum, constraint or row, and contains no DROP, TRUNCATE, DELETE or data UPDATE.
-- The existing 22 migrations are not edited.
--
-- Scope: only rows with stage = 'brief_analysis' in an ACTIVE status. "Active" = QUEUED, RUNNING, plus CANCEL_REQUESTED and PAUSED_FOR_CREDITS (the same four
-- statuses the slide_plan index uses). SUCCEEDED, FAILED, FAILED_VALIDATION and CANCELLED are terminal and free the Course for a new Brief Analysis job. Every other stage
-- and the Slide Plan per-lesson index are outside the predicate and unaffected. A managed requeue (RUNNING -> QUEUED) stays inside the predicate by construction, so a
-- checkpoint-managed job keeps holding the slot until it reaches a terminal status.
--
-- DUPLICATE PREFLIGHT (read-only; run it BEFORE applying this migration): apps/backend/prisma/preflight/active_brief_analysis_duplicates.sql. If it returns ANY row the
-- migration must NOT be applied: this file does no cancellation, deletion, status correction, reservation release, refund or reconciliation. As a last line of defense,
-- if a duplicate exists when this statement runs, PostgreSQL refuses to build the index (see the failure behavior below).
--
-- TRANSACTION, FAILURE AND LOCKING BEHAVIOR (A.4B.4-Fix1 / F35). What is and is not known:
--   * KNOWN (PostgreSQL): a plain CREATE UNIQUE INDEX (no CONCURRENTLY) is ATOMIC as a statement. It either builds the complete index or fails and leaves NO index behind (an
--     INVALID leftover index is only possible with CONCURRENTLY, which this file does not use). Whether the file as a whole is wrapped in a transaction therefore does not matter:
--     this file contains exactly one statement. If a duplicate exists when the statement runs, PostgreSQL refuses it (SQLSTATE 23505, "could not create unique index") and a
--     uniqueness constraint that is violated by existing rows can never be installed.
--   * NOT ASSUMED: Prisma's documentation does not state whether it wraps a migration file in a transaction, so nothing here relies on that. Plain CREATE INDEX is used because
--     CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
--   * LOCKING (PostgreSQL): the build takes a SHARE lock on "GenerationJob": reads continue, INSERT / UPDATE / DELETE wait until the build ends, so no write can slip a duplicate in
--     WHILE the index is being built. The only window is BETWEEN the preflight and this statement (for example an older application version still creating Brief Analysis jobs); in
--     that case the build fails as described above and the preflight is repeated.
--   * PRISMA HISTORY AFTER A FAILURE: the failed run leaves its row in "_prisma_migrations" with finished_at NULL and the error in "logs"; prisma migrate deploy then refuses to apply
--     any further migration until it is resolved. Nothing automatic resolves it. Recovery (operator, deliberate): (1) confirm the index does not exist (pg_indexes) and that no
--     partial state exists; (2) run the preflight and resolve each duplicate Course through the normal, audited application paths (no automatic cancellation, deletion, status
--     correction, release, refund or reconciliation is part of this change); (3) prisma migrate resolve --rolled-back 20261213200000_ux3c5a4b4_active_brief_analysis_job_unique;
--     (4) prisma migrate deploy. Do not use "resolve --applied": the index would not exist.
-- Recommended order: stop or drain Brief Analysis job creation, run the preflight, apply this migration, then deploy the application version that checks the invariant. The application
-- tolerates both orders: without the index its Course-locked pre-check still enforces the rule between its own requests; with the index but an older application, a conflicting insert
-- fails and rolls back.
CREATE UNIQUE INDEX "GenerationJob_active_brief_analysis_per_course_key"
ON "GenerationJob" ("courseId")
WHERE "stage" = 'brief_analysis'
  AND "status" IN ('QUEUED', 'RUNNING', 'CANCEL_REQUESTED', 'PAUSED_FOR_CREDITS');
