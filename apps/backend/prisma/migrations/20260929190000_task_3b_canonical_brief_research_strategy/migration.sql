/*
  Task 3B - Canonical Brief, Clarification, Research, Strategy.

  Hand-authored migration, same reason and conventions as
  20260929182500_task_3a_generation_infrastructure: `prisma migrate dev`
  cannot run from the original build environment (no network access to the Linux query/
  schema-engine binaries; only Windows engine binaries are cached here).
  Run `npx prisma migrate deploy` locally after reviewing this file.

  Notes:
  - `ALTER TYPE "StageStatus" ADD VALUE 'WAIVED'` is included in this same
    migration file (not split into its own migration) because nothing else
    in this file uses the 'WAIVED' label as a value literal (no DEFAULT, no
    DML references it) - only PostgreSQL 12+ allows ADD VALUE inside a
    transaction block at all, and the "cannot use the new value in the same
    transaction it was added in" restriction only bites when the same
    transaction actually references the new label, which this migration
    never does. If your local Postgres is older than 12, or `migrate
    deploy` reports an error on this specific statement, split it into its
    own preceding migration and re-run - everything else in this file is
    independent of that split.
  - `ResearchRun.briefVersionId` is left completely untouched (not renamed,
    retyped, or dropped) per the approved Task 3B plan - `canonicalBriefVersionId`
    is the new, actually-used column.
  - All new NOT NULL columns below (`ResearchRun.version`, `StrategyVersion.
    canonicalBriefVersionId`, `StrategyVersion.version`) are added to tables
    that have been empty and unwritten-to since Task 1 (ResearchRun,
    StrategyVersion are still dormant going into Task 3B) - safe only under
    that assumption. Verify with `SELECT count(*) FROM "ResearchRun";` and
    `SELECT count(*) FROM "StrategyVersion";` (both should be 0) before
    applying, same discipline as the Task 3A migration.
  - `CourseBriefVersion` gains `@@unique([courseId, version])`. This will
    fail to apply if any duplicate (courseId, version) pair already exists
    from a prior double-submit race - verify with:
      SELECT "courseId", "version", count(*) FROM "CourseBriefVersion"
      GROUP BY "courseId", "version" HAVING count(*) > 1;
    (should return zero rows) before applying.
*/

-- AlterEnum
ALTER TYPE "StageStatus" ADD VALUE 'WAIVED';

-- CreateEnum
CREATE TYPE "SourceMaterialKind" AS ENUM ('UPLOAD', 'LINK', 'NOTE');

-- CreateEnum
CREATE TYPE "SourceMaterialStatus" AS ENUM ('PENDING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "ClarificationAnswerStatus" AS ENUM ('PENDING', 'ANSWERED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "RecommendationAction" AS ENUM ('PENDING', 'ACCEPTED', 'EDITED', 'IGNORED');

-- AlterTable: narrowly-scoped Task 2 integrity fix (plan decision 2/3).
CREATE UNIQUE INDEX "CourseBriefVersion_courseId_version_key" ON "CourseBriefVersion"("courseId", "version");

-- CreateTable
CREATE TABLE "SourceMaterial" (
    "id" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "kind" "SourceMaterialKind" NOT NULL,
    "artifactId" TEXT,
    "url" TEXT,
    "noteText" TEXT,
    "title" TEXT,
    "status" "SourceMaterialStatus" NOT NULL DEFAULT 'READY',
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SourceMaterial_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CanonicalBriefVersion" (
    "id" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "basisBriefVersionId" TEXT NOT NULL,
    "contentJson" JSONB NOT NULL,
    "aiAnalysisJson" JSONB,
    "status" "StageStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CanonicalBriefVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RecommendationDecision" (
    "id" TEXT NOT NULL,
    "canonicalBriefVersionId" TEXT NOT NULL,
    "recommendationKey" TEXT NOT NULL,
    "action" "RecommendationAction" NOT NULL DEFAULT 'PENDING',
    "editedValueJson" JSONB,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RecommendationDecision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClarificationQuestion" (
    "id" TEXT NOT NULL,
    "canonicalBriefVersionId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "reasonContext" TEXT,
    "answerText" TEXT,
    "status" "ClarificationAnswerStatus" NOT NULL DEFAULT 'PENDING',
    "answeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClarificationQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StrategyOption" (
    "id" TEXT NOT NULL,
    "strategyVersionId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "generatedContentJson" JSONB NOT NULL,
    "editedContentJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StrategyOption_pkey" PRIMARY KEY ("id")
);

-- AlterTable: ResearchRun - additive only; briefVersionId untouched.
ALTER TABLE "ResearchRun"
  ADD COLUMN     "canonicalBriefVersionId" TEXT,
  ADD COLUMN     "generationJobId" TEXT,
  ADD COLUMN     "version" INTEGER NOT NULL;

-- AlterTable: StrategyVersion - additive only.
ALTER TABLE "StrategyVersion"
  ADD COLUMN     "canonicalBriefVersionId" TEXT NOT NULL,
  ADD COLUMN     "researchRunId" TEXT,
  ADD COLUMN     "generationJobId" TEXT,
  ADD COLUMN     "version" INTEGER NOT NULL,
  ADD COLUMN     "selectedOptionId" TEXT,
  ADD COLUMN     "approvedAt" TIMESTAMP(3);

-- AlterTable: Course - single explicit Task 4 readiness pointer.
ALTER TABLE "Course" ADD COLUMN     "approvedStrategyVersionId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "SourceMaterial_artifactId_key" ON "SourceMaterial"("artifactId");

-- CreateIndex
CREATE INDEX "SourceMaterial_courseId_idx" ON "SourceMaterial"("courseId");

-- CreateIndex
CREATE UNIQUE INDEX "CanonicalBriefVersion_courseId_version_key" ON "CanonicalBriefVersion"("courseId", "version");

-- CreateIndex
CREATE INDEX "CanonicalBriefVersion_courseId_status_idx" ON "CanonicalBriefVersion"("courseId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "RecommendationDecision_canonicalBriefVersionId_recommenda_key" ON "RecommendationDecision"("canonicalBriefVersionId", "recommendationKey");

-- CreateIndex
CREATE INDEX "ClarificationQuestion_canonicalBriefVersionId_idx" ON "ClarificationQuestion"("canonicalBriefVersionId");

-- CreateIndex
CREATE INDEX "StrategyOption_strategyVersionId_idx" ON "StrategyOption"("strategyVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "ResearchRun_generationJobId_key" ON "ResearchRun"("generationJobId");

-- CreateIndex
CREATE UNIQUE INDEX "ResearchRun_courseId_version_key" ON "ResearchRun"("courseId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "StrategyVersion_generationJobId_key" ON "StrategyVersion"("generationJobId");

-- CreateIndex
CREATE UNIQUE INDEX "StrategyVersion_selectedOptionId_key" ON "StrategyVersion"("selectedOptionId");

-- CreateIndex
CREATE UNIQUE INDEX "StrategyVersion_courseId_version_key" ON "StrategyVersion"("courseId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "Course_approvedStrategyVersionId_key" ON "Course"("approvedStrategyVersionId");

-- AddForeignKey
ALTER TABLE "SourceMaterial" ADD CONSTRAINT "SourceMaterial_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SourceMaterial" ADD CONSTRAINT "SourceMaterial_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "Artifact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanonicalBriefVersion" ADD CONSTRAINT "CanonicalBriefVersion_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanonicalBriefVersion" ADD CONSTRAINT "CanonicalBriefVersion_basisBriefVersionId_fkey" FOREIGN KEY ("basisBriefVersionId") REFERENCES "CourseBriefVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecommendationDecision" ADD CONSTRAINT "RecommendationDecision_canonicalBriefVersionId_fkey" FOREIGN KEY ("canonicalBriefVersionId") REFERENCES "CanonicalBriefVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClarificationQuestion" ADD CONSTRAINT "ClarificationQuestion_canonicalBriefVersionId_fkey" FOREIGN KEY ("canonicalBriefVersionId") REFERENCES "CanonicalBriefVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StrategyOption" ADD CONSTRAINT "StrategyOption_strategyVersionId_fkey" FOREIGN KEY ("strategyVersionId") REFERENCES "StrategyVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResearchRun" ADD CONSTRAINT "ResearchRun_canonicalBriefVersionId_fkey" FOREIGN KEY ("canonicalBriefVersionId") REFERENCES "CanonicalBriefVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StrategyVersion" ADD CONSTRAINT "StrategyVersion_canonicalBriefVersionId_fkey" FOREIGN KEY ("canonicalBriefVersionId") REFERENCES "CanonicalBriefVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StrategyVersion" ADD CONSTRAINT "StrategyVersion_researchRunId_fkey" FOREIGN KEY ("researchRunId") REFERENCES "ResearchRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StrategyVersion" ADD CONSTRAINT "StrategyVersion_selectedOptionId_fkey" FOREIGN KEY ("selectedOptionId") REFERENCES "StrategyOption"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Course" ADD CONSTRAINT "Course_approvedStrategyVersionId_fkey" FOREIGN KEY ("approvedStrategyVersionId") REFERENCES "StrategyVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
