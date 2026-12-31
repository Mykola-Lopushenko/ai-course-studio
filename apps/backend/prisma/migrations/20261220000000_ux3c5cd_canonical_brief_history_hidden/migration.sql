-- UX-3C.5CD R5.FIX5.B: persistent logical removal of a historical canonical Brief version from the VISIBLE history. PURELY ADDITIVE: one nullable column.
--
-- Hand-written (same convention as the earlier additive migrations). It edits no historical migration and contains no DROP, TRUNCATE, DELETE or data UPDATE.
--
--   historyHiddenAt  TIMESTAMP(3) NULL   set only by an explicit "Remove from history" of a superseded or discarded version. NULL for every existing row, so every existing
--                                        version stays visible. Nothing is backfilled. The row, its decisions, its questions and every reference to it are retained.
--
-- No index: every query that reads it is scoped by "courseId" and served by the existing unique index ("courseId", "version"); a course holds a handful of versions, so a partial
-- index would add write cost for no measurable read benefit. No foreign key, referential action or unique constraint is added or changed. Version allocation (max(version) + 1 over
-- ALL rows, hidden included) is untouched, so a persisted version number is never reused.
--
-- A nullable column without a default is a metadata-only change on PostgreSQL (no table rewrite). Older application code ignores the column, so an application rollback is safe.
--
-- FAILURE / ROLLBACK. The statement is atomic. If this migration fails, Prisma leaves a _prisma_migrations row with finished_at NULL and refuses further migrations until an operator
-- verifies that the column does not exist (information_schema.columns), then runs
-- prisma migrate resolve --rolled-back 20261220000000_ux3c5cd_canonical_brief_history_hidden.

ALTER TABLE "CanonicalBriefVersion" ADD COLUMN "historyHiddenAt" TIMESTAMP(3);
