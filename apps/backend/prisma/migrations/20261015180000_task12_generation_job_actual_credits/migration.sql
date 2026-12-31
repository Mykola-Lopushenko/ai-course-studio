-- Task 12 (usage-based real credit calculation & successful-generation
-- billing UX), design decision 8: adds a nullable, additive
-- `actualCreditsUsed` column to `GenerationJob`, a denormalized
-- job-result snapshot of the actual whole-credit charge for audit/UI
-- convenience. The immutable CreditLedgerEntry CHARGE entry remains the
-- billing/accounting source of truth. Purely additive - no existing
-- column is altered or dropped, no existing row is touched; every
-- pre-existing row backfills to NULL automatically.

-- AlterTable
ALTER TABLE "GenerationJob" ADD COLUMN "actualCreditsUsed" INTEGER;
