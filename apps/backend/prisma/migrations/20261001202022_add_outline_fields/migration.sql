/*
  Warnings:

  - A unique constraint covering the columns `[generationJobId]` on the table `OutlineVersion` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[courseId,version]` on the table `OutlineVersion` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `outlineVersionId` to the `Module` table without a default value. This is not possible if the table is not empty.
  - Added the required column `canonicalBriefVersionId` to the `OutlineVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `title` to the `OutlineVersion` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "Module" ADD COLUMN     "outlineVersionId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "OutlineVersion" ADD COLUMN     "canonicalBriefVersionId" TEXT NOT NULL,
ADD COLUMN     "generationJobId" TEXT,
ADD COLUMN     "researchRunId" TEXT,
ADD COLUMN     "strategyVersionId" TEXT,
ADD COLUMN     "summary" TEXT,
ADD COLUMN     "title" TEXT NOT NULL;

-- CreateIndex
CREATE INDEX "Module_outlineVersionId_idx" ON "Module"("outlineVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "OutlineVersion_generationJobId_key" ON "OutlineVersion"("generationJobId");

-- CreateIndex
CREATE UNIQUE INDEX "OutlineVersion_courseId_version_key" ON "OutlineVersion"("courseId", "version");

-- AddForeignKey
ALTER TABLE "OutlineVersion" ADD CONSTRAINT "OutlineVersion_canonicalBriefVersionId_fkey" FOREIGN KEY ("canonicalBriefVersionId") REFERENCES "CanonicalBriefVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutlineVersion" ADD CONSTRAINT "OutlineVersion_researchRunId_fkey" FOREIGN KEY ("researchRunId") REFERENCES "ResearchRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutlineVersion" ADD CONSTRAINT "OutlineVersion_strategyVersionId_fkey" FOREIGN KEY ("strategyVersionId") REFERENCES "StrategyVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Module" ADD CONSTRAINT "Module_outlineVersionId_fkey" FOREIGN KEY ("outlineVersionId") REFERENCES "OutlineVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "RecommendationDecision_canonicalBriefVersionId_recommenda_key" RENAME TO "RecommendationDecision_canonicalBriefVersionId_recommendati_key";
