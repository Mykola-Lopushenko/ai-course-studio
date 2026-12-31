-- TASK "AI-ASSISTED SCRIPT EDITING": adds a nullable, additive
-- `resultPayloadJson` column to `GenerationJob` - a narrow, validated RESULT
-- payload for a stage whose success is a user-facing proposal (e.g.
-- "script_edit") rather than an immediately-persisted domain row. Separate
-- from the existing `usageMetadataJson` column, which remains
-- generation/provider usage and failure-diagnostic metadata only. Purely
-- additive - no existing column is altered or dropped, no existing row is
-- touched; every pre-existing row backfills to NULL automatically.

-- AlterTable
ALTER TABLE "GenerationJob" ADD COLUMN "resultPayloadJson" JSONB;
