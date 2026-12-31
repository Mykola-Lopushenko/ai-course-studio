-- UX-3C.5C/5D (D-N5, D-N6): additive draft-lifecycle columns on "CanonicalBriefVersion". PURELY ADDITIVE: three columns, no enum change, no index change.
--
-- Hand-written (same convention as the earlier additive migrations). It edits no historical migration and contains no DROP, TRUNCATE, DELETE or data UPDATE.
--
--   revision            INTEGER NOT NULL DEFAULT 1   monotonic draft revision (ABA-safe concurrency token). Every existing row reads as revision 1.
--   seedProvenanceJson  JSONB NULL                   validated seed provenance. NULL means "no provenance was ever recorded"; nothing is backfilled.
--   discardedAt         TIMESTAMP(3) NULL            set only by an explicit draft discard. NULL for every existing row.
--
-- The constant DEFAULT 1 is a metadata-only change on PostgreSQL 11 or later (no table rewrite). The nullable columns have no default, so existing rows are untouched.
-- No existing partial unique index, query or constraint is affected.
--
-- FAILURE / ROLLBACK. Each statement is individually atomic. If this migration fails, Prisma leaves a _prisma_migrations row with finished_at NULL and refuses further migrations
-- until an operator verifies that none of the three columns exists (information_schema.columns), then runs
-- prisma migrate resolve --rolled-back 20261216000000_ux3c5cd_canonical_brief_revision_provenance. An application rollback is safe at any time: older code ignores the columns.

ALTER TABLE "CanonicalBriefVersion" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "CanonicalBriefVersion" ADD COLUMN "seedProvenanceJson" JSONB;

ALTER TABLE "CanonicalBriefVersion" ADD COLUMN "discardedAt" TIMESTAMP(3);
