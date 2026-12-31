-- TASK 13B (Credit Packages + Stripe Checkout). Adds the new PurchaseStatus
-- enum and Purchase table that back the one-time credit-package purchase
-- flow (checkout -> Stripe-hosted Checkout -> verified webhook -> credit
-- grant). Purely additive: no existing table/column is altered or dropped,
-- and the pre-existing (unused) Subscription table is deliberately left
-- untouched per the design decision recorded in
-- the catalog comments.

-- CreateEnum
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "Purchase" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "packageId" TEXT NOT NULL,
    "credits" INTEGER NOT NULL,
    "amountUsdCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'usd',
    "status" "PurchaseStatus" NOT NULL DEFAULT 'PENDING',
    "providerCheckoutSessionId" TEXT NOT NULL,
    "providerPaymentIntentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "Purchase_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Purchase_providerCheckoutSessionId_key" ON "Purchase"("providerCheckoutSessionId");

-- CreateIndex
CREATE INDEX "Purchase_workspaceId_createdAt_idx" ON "Purchase"("workspaceId", "createdAt");

-- AddForeignKey
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
