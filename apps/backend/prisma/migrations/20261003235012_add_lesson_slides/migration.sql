/*
  Warnings:

  - A unique constraint covering the columns `[approvedSlideDeckVersionId]` on the table `Lesson` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[generationJobId]` on the table `SlideDeckVersion` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[lessonId,version]` on the table `SlideDeckVersion` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `courseId` to the `SlideDeckVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `SlideDeckVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `version` to the `SlideDeckVersion` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "Lesson" ADD COLUMN     "approvedSlideDeckVersionId" TEXT;

-- AlterTable
ALTER TABLE "SlideDeckVersion" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "courseId" TEXT NOT NULL,
ADD COLUMN     "generationJobId" TEXT,
ADD COLUMN     "instructions" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL,
ADD COLUMN     "version" INTEGER NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "Lesson_approvedSlideDeckVersionId_key" ON "Lesson"("approvedSlideDeckVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "SlideDeckVersion_generationJobId_key" ON "SlideDeckVersion"("generationJobId");

-- CreateIndex
CREATE INDEX "SlideDeckVersion_scriptVersionId_idx" ON "SlideDeckVersion"("scriptVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "SlideDeckVersion_lessonId_version_key" ON "SlideDeckVersion"("lessonId", "version");

-- AddForeignKey
ALTER TABLE "Lesson" ADD CONSTRAINT "Lesson_approvedSlideDeckVersionId_fkey" FOREIGN KEY ("approvedSlideDeckVersionId") REFERENCES "SlideDeckVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SlideDeckVersion" ADD CONSTRAINT "SlideDeckVersion_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SlideDeckVersion" ADD CONSTRAINT "SlideDeckVersion_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
