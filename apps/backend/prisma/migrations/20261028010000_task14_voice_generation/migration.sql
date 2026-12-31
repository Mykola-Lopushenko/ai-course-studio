/*
  Warnings:

  - A unique constraint covering the columns `[approvedAudioVersionId]` on the table `Lesson` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[generationJobId]` on the table `AudioVersion` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[lessonId,version]` on the table `AudioVersion` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[audioArtifactId]` on the table `AudioVersion` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `courseId` to the `AudioVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `AudioVersion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `version` to the `AudioVersion` table without a default value. This is not possible if the table is not empty.
  - You are about to drop the column `artifactId` on the `AudioVersion` table. All the data in that column will be lost (the column was dormant - no application code has ever written to it; see AudioVersion's own schema.prisma doc comment).
  - You are about to drop the column `duration` on the `AudioVersion` table. All the data in that column will be lost (same reason - replaced by `durationSeconds`, matching ScriptVersion's naming).

*/
-- AlterTable
-- Task 14C review finding: this migration is hand-written (the original build environment
-- cannot reach binaries.prisma.sh to run `prisma migrate dev`, which would
-- normally have prompted for a backfill default on a non-empty table - see
-- the "Warnings" block above, which flagged this but the original cut of
-- this file never actually acted on it). AudioVersion is asserted to be a
-- dormant table that no application code has ever written to, but that is
-- an assumption about this specific database, not a fact this migration
-- can rely on at apply time. `courseId`/`version`/`updatedAt` are
-- therefore added NULLABLE first, backfilled deterministically from data
-- that already exists on any such row (never invented), and only then
-- tightened to NOT NULL - safe whether the table has 0 rows (the expected
-- case) or legacy rows from before this model was wired into the real
-- pipeline.
ALTER TABLE "AudioVersion" DROP COLUMN "artifactId",
DROP COLUMN "duration",
ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "audioArtifactId" TEXT,
ADD COLUMN     "audioFileSize" INTEGER,
ADD COLUMN     "audioGeneratedAt" TIMESTAMP(3),
ADD COLUMN     "audioMimeType" TEXT,
ADD COLUMN     "courseId" TEXT,
ADD COLUMN     "durationSeconds" INTEGER,
ADD COLUMN     "generationJobId" TEXT,
ADD COLUMN     "instructions" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3),
ADD COLUMN     "version" INTEGER,
ADD COLUMN     "voiceSettingsJson" JSONB;

-- Backfill (no-op on the expected empty table; correct and safe if any
-- legacy row exists): courseId from the row's own lesson, updatedAt from
-- the row's own createdAt, and version assigned per-lesson via ROW_NUMBER
-- so the upcoming (lessonId, version) unique constraint can never collide
-- even if a lesson somehow has more than one legacy row.
UPDATE "AudioVersion" av
SET "courseId" = l."courseId"
FROM "Lesson" l
WHERE l."id" = av."lessonId" AND av."courseId" IS NULL;

UPDATE "AudioVersion"
SET "updatedAt" = "createdAt"
WHERE "updatedAt" IS NULL;

UPDATE "AudioVersion" av
SET "version" = ranked.rn
FROM (
  SELECT "id", ROW_NUMBER() OVER (PARTITION BY "lessonId" ORDER BY "createdAt", "id") AS rn
  FROM "AudioVersion"
) ranked
WHERE ranked."id" = av."id" AND av."version" IS NULL;

ALTER TABLE "AudioVersion"
ALTER COLUMN "courseId" SET NOT NULL,
ALTER COLUMN "updatedAt" SET NOT NULL,
ALTER COLUMN "version" SET NOT NULL;

-- AlterTable
ALTER TABLE "Lesson" ADD COLUMN     "approvedAudioVersionId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "AudioVersion_generationJobId_key" ON "AudioVersion"("generationJobId");

-- CreateIndex
CREATE UNIQUE INDEX "AudioVersion_audioArtifactId_key" ON "AudioVersion"("audioArtifactId");

-- CreateIndex
CREATE INDEX "AudioVersion_scriptVersionId_idx" ON "AudioVersion"("scriptVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "AudioVersion_lessonId_version_key" ON "AudioVersion"("lessonId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "Lesson_approvedAudioVersionId_key" ON "Lesson"("approvedAudioVersionId");

-- AddForeignKey
ALTER TABLE "AudioVersion" ADD CONSTRAINT "AudioVersion_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AudioVersion" ADD CONSTRAINT "AudioVersion_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AudioVersion" ADD CONSTRAINT "AudioVersion_audioArtifactId_fkey" FOREIGN KEY ("audioArtifactId") REFERENCES "Artifact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lesson" ADD CONSTRAINT "Lesson_approvedAudioVersionId_fkey" FOREIGN KEY ("approvedAudioVersionId") REFERENCES "AudioVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
