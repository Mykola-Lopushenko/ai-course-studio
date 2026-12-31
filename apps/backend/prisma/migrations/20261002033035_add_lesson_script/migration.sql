/*
  Warnings:

  - A unique constraint covering the columns `[approvedOutlineVersionId]` on the table `Course` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[approvedScriptVersionId]` on the table `Lesson` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[generationJobId]` on the table `ScriptVersion` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[lessonId,version]` on the table `ScriptVersion` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `courseId` to the `ScriptVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `ScriptVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `version` to the `ScriptVersion` table without a default value. This is not possible if the table is not empty.
  - Made the column `outlineVersionId` on table `ScriptVersion` required. This step will fail if there are existing NULL values in that column.

*/
-- AlterTable
ALTER TABLE "Course" ADD COLUMN     "approvedOutlineVersionId" TEXT;

-- AlterTable
ALTER TABLE "Lesson" ADD COLUMN     "approvedScriptVersionId" TEXT;

-- AlterTable
ALTER TABLE "ScriptVersion" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "courseId" TEXT NOT NULL,
ADD COLUMN     "durationSeconds" INTEGER,
ADD COLUMN     "generationJobId" TEXT,
ADD COLUMN     "instructions" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL,
ADD COLUMN     "version" INTEGER NOT NULL,
ALTER COLUMN "outlineVersionId" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "Course_approvedOutlineVersionId_key" ON "Course"("approvedOutlineVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "Lesson_approvedScriptVersionId_key" ON "Lesson"("approvedScriptVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptVersion_generationJobId_key" ON "ScriptVersion"("generationJobId");

-- CreateIndex
CREATE INDEX "ScriptVersion_outlineVersionId_idx" ON "ScriptVersion"("outlineVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptVersion_lessonId_version_key" ON "ScriptVersion"("lessonId", "version");

-- AddForeignKey
ALTER TABLE "Course" ADD CONSTRAINT "Course_approvedOutlineVersionId_fkey" FOREIGN KEY ("approvedOutlineVersionId") REFERENCES "OutlineVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lesson" ADD CONSTRAINT "Lesson_approvedScriptVersionId_fkey" FOREIGN KEY ("approvedScriptVersionId") REFERENCES "ScriptVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptVersion" ADD CONSTRAINT "ScriptVersion_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptVersion" ADD CONSTRAINT "ScriptVersion_outlineVersionId_fkey" FOREIGN KEY ("outlineVersionId") REFERENCES "OutlineVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
