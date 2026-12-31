/*
  Warnings:

  - A unique constraint covering the columns `[approvedVideoVersionId]` on the table `Lesson` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[generationJobId]` on the table `VideoVersion` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[lessonId,version]` on the table `VideoVersion` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[videoArtifactId]` on the table `VideoVersion` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `courseId` to the `VideoVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `VideoVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `version` to the `VideoVersion` table without a default value. This is not possible if the table is not empty.
  - You are about to drop the column `artifactId` on the `VideoVersion` table. All the data in that column will be lost (the column was dormant - no application code has ever written to it; see VideoVersion's own schema.prisma doc comment).

*/
-- AlterTable
-- TASK 15A (Video Generation Foundation): hand-written, same reason and
-- same defensive nullable-then-backfill-then-tighten approach as the
-- 20261028010000_task14_voice_generation migration before it - this
-- sandbox cannot reach binaries.prisma.sh to run `prisma migrate dev`
-- (403 on every platform's engine binary from this relay). VideoVersion
-- is asserted dormant (no application code has ever written to it - see
-- VideoVersion's own schema.prisma doc comment), but that is an
-- assumption about a specific database, not a fact this migration can
-- rely on at apply time, so required columns are added NULLABLE first,
-- backfilled deterministically, and only then tightened to NOT NULL -
-- safe whether the table has 0 rows (the expected/only possible case
-- today) or legacy rows.
ALTER TABLE "VideoVersion" DROP COLUMN "artifactId",
ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "courseId" TEXT,
ADD COLUMN     "generationJobId" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3),
ADD COLUMN     "version" INTEGER,
ADD COLUMN     "videoArtifactId" TEXT,
ADD COLUMN     "videoFileSize" INTEGER,
ADD COLUMN     "videoGeneratedAt" TIMESTAMP(3),
ADD COLUMN     "videoMimeType" TEXT;

-- Backfill (no-op on the expected empty table; correct and safe if any
-- legacy row somehow exists) - identical approach to Task 14's
-- AudioVersion migration: courseId from the row's own lesson, updatedAt
-- from the row's own createdAt, and version assigned per-lesson via
-- ROW_NUMBER so the upcoming (lessonId, version) unique constraint can
-- never collide even if a lesson somehow has more than one legacy row.
UPDATE "VideoVersion" vv
SET "courseId" = l."courseId"
FROM "Lesson" l
WHERE l."id" = vv."lessonId" AND vv."courseId" IS NULL;

UPDATE "VideoVersion"
SET "updatedAt" = "createdAt"
WHERE "updatedAt" IS NULL;

UPDATE "VideoVersion" vv
SET "version" = ranked.rn
FROM (
  SELECT "id", ROW_NUMBER() OVER (PARTITION BY "lessonId" ORDER BY "createdAt", "id") AS rn
  FROM "VideoVersion"
) ranked
WHERE ranked."id" = vv."id" AND vv."version" IS NULL;

ALTER TABLE "VideoVersion"
ALTER COLUMN "courseId" SET NOT NULL,
ALTER COLUMN "updatedAt" SET NOT NULL,
ALTER COLUMN "version" SET NOT NULL;

-- AlterTable
ALTER TABLE "Lesson" ADD COLUMN     "approvedVideoVersionId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "VideoVersion_generationJobId_key" ON "VideoVersion"("generationJobId");

-- CreateIndex
CREATE UNIQUE INDEX "VideoVersion_videoArtifactId_key" ON "VideoVersion"("videoArtifactId");

-- CreateIndex
CREATE INDEX "VideoVersion_deckVersionId_idx" ON "VideoVersion"("deckVersionId");

-- CreateIndex
CREATE INDEX "VideoVersion_audioVersionId_idx" ON "VideoVersion"("audioVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "VideoVersion_lessonId_version_key" ON "VideoVersion"("lessonId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "Lesson_approvedVideoVersionId_key" ON "Lesson"("approvedVideoVersionId");

-- AddForeignKey
ALTER TABLE "VideoVersion" ADD CONSTRAINT "VideoVersion_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VideoVersion" ADD CONSTRAINT "VideoVersion_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VideoVersion" ADD CONSTRAINT "VideoVersion_videoArtifactId_fkey" FOREIGN KEY ("videoArtifactId") REFERENCES "Artifact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lesson" ADD CONSTRAINT "Lesson_approvedVideoVersionId_fkey" FOREIGN KEY ("approvedVideoVersionId") REFERENCES "VideoVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
