-- UX-3C.5A.4B.5.4-Fix2B (D38): durable protective hold for a generation job whose original accepted evidence is corrupt or unconfirmable. PURELY ADDITIVE: one enum value and one nullable column.
--
-- Hand-written (same convention as the earlier additive migrations). It edits no historical migration, changes no existing partial unique index (the brief_analysis and slide_plan active-job
-- indexes keep their exact predicates: OPERATOR_HOLD is outside both), and contains no DROP, TRUNCATE, DELETE or data UPDATE.
--
-- ENUM SAFETY. PostgreSQL 12 or later allows ALTER TYPE ... ADD VALUE inside a transaction block, but the new label cannot be USED in the same transaction. Nothing in this file references
-- the new label as a value (no default, no index predicate, no DML, no CHECK): it is only ADDED here. Application code uses it only after this migration has committed.
-- The column below is a plain nullable timestamp with no default, so existing rows are untouched (heldAt = NULL means "never held").
--
-- FAILURE / ROLLBACK. Both statements are individually atomic. If this migration fails, Prisma leaves a _prisma_migrations row with finished_at NULL and refuses further migrations until an
-- operator verifies that neither the label nor the column exists (pg_enum / information_schema), then runs prisma migrate resolve --rolled-back 20261214000000_ux3c5a4b5_4_fix2b_operator_hold.
-- PostgreSQL cannot DROP an enum value: after this migration is applied, an application rollback is safe only while no job is in the held status.

ALTER TYPE "GenerationJobStatus" ADD VALUE 'OPERATOR_HOLD';

ALTER TABLE "GenerationJob" ADD COLUMN "heldAt" TIMESTAMP(3);
