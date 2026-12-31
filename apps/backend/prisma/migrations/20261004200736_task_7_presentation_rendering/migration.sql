/*
  Warnings:

  - A unique constraint covering the columns `[pptxArtifactId]` on the table `SlideDeckVersion` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "SlideDeckVersion" ADD COLUMN     "pptxFileSize" INTEGER,
ADD COLUMN     "pptxMimeType" TEXT,
ADD COLUMN     "pptxRenderedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "SlideDeckVersion_pptxArtifactId_key" ON "SlideDeckVersion"("pptxArtifactId");

-- AddForeignKey
ALTER TABLE "SlideDeckVersion" ADD CONSTRAINT "SlideDeckVersion_pptxArtifactId_fkey" FOREIGN KEY ("pptxArtifactId") REFERENCES "Artifact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
