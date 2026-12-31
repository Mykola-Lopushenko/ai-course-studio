-- Task 10 (usage-based Outline Workspace): adds the Topic entity (Course
-- -> OutlineVersion -> Module -> Lesson -> Topic) and a lightweight
-- per-module/per-lesson review-state field, per the task's decisions 3 and
-- 7. Purely additive - no existing column is altered or dropped, no
-- existing row is touched. New columns carry a default so existing
-- Module/Lesson rows backfill to ReviewStatus.PENDING automatically.

-- CreateEnum
CREATE TYPE "ReviewStatus" AS ENUM ('PENDING', 'APPROVED');

-- AlterTable
ALTER TABLE "Module" ADD COLUMN     "reviewStatus" "ReviewStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "forkedFromId" TEXT;

-- AlterTable
ALTER TABLE "Lesson" ADD COLUMN     "reviewStatus" "ReviewStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "forkedFromId" TEXT;

-- CreateIndex
CREATE INDEX "Module_forkedFromId_idx" ON "Module"("forkedFromId");

-- CreateIndex
CREATE INDEX "Lesson_forkedFromId_idx" ON "Lesson"("forkedFromId");

-- CreateTable
CREATE TABLE "Topic" (
    "id" TEXT NOT NULL,
    "lessonId" TEXT NOT NULL,
    "order" INTEGER NOT NULL,
    "title" TEXT NOT NULL,

    CONSTRAINT "Topic_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Topic_lessonId_idx" ON "Topic"("lessonId");

-- AddForeignKey
ALTER TABLE "Topic" ADD CONSTRAINT "Topic_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
