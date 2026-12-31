-- P3B-2B.10B: Slide Plan v2 persistence foundation (Option B+). PURELY ADDITIVE.
--
-- Hand-written (the original build environment cannot download Prisma engines, same as earlier migrations). It:
--   * creates 5 enums and 3 tables (SlidePlanVersion, SlidePlanReviewDecision, SlidePlanRender);
--   * adds two columns to "Lesson": a nullable approved-plan pointer and a counter with a constant default
--     (no table rewrite, no backfill, existing rows keep working);
--   * adds constraints, CHECKs and triggers that enforce what Prisma cannot express.
-- It does NOT touch SlideDeckVersion, ScriptVersion, Artifact, GenerationJob or any existing column/data, and it
-- contains no DROP, TRUNCATE, DELETE or data UPDATE. Every FK is ON DELETE RESTRICT (review history is never removed
-- by a cascade); the only SET NULL is the Lesson pointer, which can never fire because plan rows cannot be deleted.

-- CreateEnum
CREATE TYPE "SlidePlanSourceType" AS ENUM ('AI_GENERATED', 'OFFLINE_IMPORT', 'MOCK');
CREATE TYPE "SlidePlanValidationState" AS ENUM ('PASS', 'NEEDS_HUMAN_REVIEW', 'INCONCLUSIVE', 'FAIL');
CREATE TYPE "SlidePlanApprovalStatus" AS ENUM ('BLOCKED_FAIL', 'BLOCKED_INCONCLUSIVE', 'BLOCKED_INCONSISTENT', 'PENDING_REVIEW', 'APPROVED');
CREATE TYPE "SlidePlanDecisionValue" AS ENUM ('APPROVED', 'REJECTED');
CREATE TYPE "SlidePlanRenderMode" AS ENUM ('EVALUATION', 'STRICT');

-- AlterTable (additive columns on Lesson only)
ALTER TABLE "Lesson" ADD COLUMN     "approvedSlidePlanVersionId" TEXT,
ADD COLUMN     "lastSlidePlanVersionNumber" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "SlidePlanVersion" (
    "id" TEXT NOT NULL,
    "lessonId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "scriptVersionId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "generationJobId" TEXT,
    "sourceType" "SlidePlanSourceType" NOT NULL,
    "planJson" JSONB NOT NULL,
    "planFingerprint" TEXT NOT NULL,
    "scriptFingerprint" TEXT NOT NULL,
    "planSchemaVersion" TEXT NOT NULL,
    "promptVersion" TEXT,
    "validationState" "SlidePlanValidationState" NOT NULL,
    "validationDiagnosticsJson" JSONB NOT NULL,
    "reviewItemsJson" JSONB NOT NULL,
    "approvalStatus" "SlidePlanApprovalStatus" NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "isStale" BOOLEAN NOT NULL DEFAULT false,
    "staleAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SlidePlanVersion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SlidePlanVersion_version_positive" CHECK ("version" >= 1),
    CONSTRAINT "SlidePlanVersion_fingerprints_hex" CHECK (
        "planFingerprint" ~ '^[0-9a-f]{64}$' AND "scriptFingerprint" ~ '^[0-9a-f]{64}$'
    ),
    CONSTRAINT "SlidePlanVersion_reviewItems_array" CHECK (jsonb_typeof("reviewItemsJson") = 'array'),
    -- approvedAt is set exactly when the cached status is APPROVED; staleAt exactly when stale.
    CONSTRAINT "SlidePlanVersion_approvedAt_matches_status" CHECK (("approvalStatus" = 'APPROVED') = ("approvedAt" IS NOT NULL)),
    CONSTRAINT "SlidePlanVersion_staleAt_matches_flag" CHECK ("isStale" = ("staleAt" IS NOT NULL)),
    -- FAIL and INCONCLUSIVE can never be approved (nor pending): their only status is the matching BLOCKED_* one.
    CONSTRAINT "SlidePlanVersion_status_matches_validation" CHECK (
        CASE "validationState"
            WHEN 'FAIL' THEN "approvalStatus" = 'BLOCKED_FAIL'
            WHEN 'INCONCLUSIVE' THEN "approvalStatus" = 'BLOCKED_INCONCLUSIVE'
            ELSE "approvalStatus" NOT IN ('BLOCKED_FAIL', 'BLOCKED_INCONCLUSIVE')
        END
    ),
    -- A stale plan is never approved.
    CONSTRAINT "SlidePlanVersion_stale_not_approved" CHECK (NOT "isStale" OR "approvalStatus" <> 'APPROVED')
);

-- CreateTable
CREATE TABLE "SlidePlanReviewDecision" (
    "id" TEXT NOT NULL,
    "slidePlanVersionId" TEXT NOT NULL,
    "reviewItemId" TEXT NOT NULL,
    "itemFingerprint" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "decision" "SlidePlanDecisionValue" NOT NULL,
    "reviewerId" TEXT NOT NULL,
    "scriptVersionId" TEXT NOT NULL,
    "clientRequestId" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SlidePlanReviewDecision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SlidePlanReviewDecision_revision_positive" CHECK ("revision" >= 1),
    CONSTRAINT "SlidePlanReviewDecision_fingerprint_hex" CHECK ("itemFingerprint" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "SlidePlanReviewDecision_request_nonblank" CHECK (length(btrim("clientRequestId")) > 0 AND length("clientRequestId") <= 128)
);

-- CreateTable
CREATE TABLE "SlidePlanRender" (
    "id" TEXT NOT NULL,
    "slidePlanVersionId" TEXT NOT NULL,
    "mode" "SlidePlanRenderMode" NOT NULL,
    "artifactId" TEXT NOT NULL,
    "planFingerprint" TEXT NOT NULL,
    "decisionSetFingerprint" TEXT,
    "rendererVersion" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SlidePlanRender_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SlidePlanRender_plan_fingerprint_hex" CHECK ("planFingerprint" ~ '^[0-9a-f]{64}$'),
    -- STRICT carries the approving decision-set fingerprint; EVALUATION never does (it can never imply approval).
    CONSTRAINT "SlidePlanRender_decision_set_by_mode" CHECK (
        CASE "mode"
            WHEN 'STRICT' THEN "decisionSetFingerprint" ~ '^[0-9a-f]{64}$'
            ELSE "decisionSetFingerprint" IS NULL
        END
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "Lesson_approvedSlidePlanVersionId_key" ON "Lesson"("approvedSlidePlanVersionId");
CREATE UNIQUE INDEX "SlidePlanVersion_generationJobId_key" ON "SlidePlanVersion"("generationJobId");
CREATE INDEX "SlidePlanVersion_scriptVersionId_idx" ON "SlidePlanVersion"("scriptVersionId");
CREATE INDEX "SlidePlanVersion_courseId_idx" ON "SlidePlanVersion"("courseId");
CREATE UNIQUE INDEX "SlidePlanVersion_lessonId_version_key" ON "SlidePlanVersion"("lessonId", "version");
CREATE UNIQUE INDEX "SlidePlanDecision_plan_item_revision_key" ON "SlidePlanReviewDecision"("slidePlanVersionId", "reviewItemId", "revision");
CREATE UNIQUE INDEX "SlidePlanDecision_plan_reviewer_request_key" ON "SlidePlanReviewDecision"("slidePlanVersionId", "reviewerId", "clientRequestId");
CREATE INDEX "SlidePlanReviewDecision_slidePlanVersionId_reviewItemId_idx" ON "SlidePlanReviewDecision"("slidePlanVersionId", "reviewItemId");
CREATE INDEX "SlidePlanReviewDecision_reviewerId_idx" ON "SlidePlanReviewDecision"("reviewerId");
CREATE INDEX "SlidePlanReviewDecision_scriptVersionId_idx" ON "SlidePlanReviewDecision"("scriptVersionId");
CREATE UNIQUE INDEX "SlidePlanRender_artifactId_key" ON "SlidePlanRender"("artifactId");
CREATE INDEX "SlidePlanRender_slidePlanVersionId_createdAt_idx" ON "SlidePlanRender"("slidePlanVersionId", "createdAt");
CREATE INDEX "SlidePlanRender_userId_idx" ON "SlidePlanRender"("userId");

-- AddForeignKey
ALTER TABLE "Lesson" ADD CONSTRAINT "Lesson_approvedSlidePlanVersionId_fkey" FOREIGN KEY ("approvedSlidePlanVersionId") REFERENCES "SlidePlanVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SlidePlanVersion" ADD CONSTRAINT "SlidePlanVersion_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanVersion" ADD CONSTRAINT "SlidePlanVersion_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanVersion" ADD CONSTRAINT "SlidePlanVersion_scriptVersionId_fkey" FOREIGN KEY ("scriptVersionId") REFERENCES "ScriptVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanVersion" ADD CONSTRAINT "SlidePlanVersion_generationJobId_fkey" FOREIGN KEY ("generationJobId") REFERENCES "GenerationJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanReviewDecision" ADD CONSTRAINT "SlidePlanReviewDecision_slidePlanVersionId_fkey" FOREIGN KEY ("slidePlanVersionId") REFERENCES "SlidePlanVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanReviewDecision" ADD CONSTRAINT "SlidePlanReviewDecision_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanReviewDecision" ADD CONSTRAINT "SlidePlanReviewDecision_scriptVersionId_fkey" FOREIGN KEY ("scriptVersionId") REFERENCES "ScriptVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanRender" ADD CONSTRAINT "SlidePlanRender_slidePlanVersionId_fkey" FOREIGN KEY ("slidePlanVersionId") REFERENCES "SlidePlanVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanRender" ADD CONSTRAINT "SlidePlanRender_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "Artifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlidePlanRender" ADD CONSTRAINT "SlidePlanRender_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------
-- Integrity triggers (rules Prisma cannot express). Each raises a descriptive error; none touches existing tables'
-- behaviour except the narrowly-conditioned "Lesson" pointer triggers below.
-- ---------------------------------------------------------------------------------------------------------------

-- SlidePlanVersion: association integrity on INSERT.
CREATE FUNCTION "slide_plan_version_before_insert"() RETURNS trigger AS $$
DECLARE
    lesson_course TEXT;
    lesson_counter INTEGER;
    script_lesson TEXT;
    job_course TEXT;
BEGIN
    SELECT "courseId", "lastSlidePlanVersionNumber" INTO lesson_course, lesson_counter
        FROM "Lesson" WHERE "id" = NEW."lessonId";
    IF lesson_course IS NULL OR lesson_course <> NEW."courseId" THEN
        RAISE EXCEPTION 'SlidePlanVersion: lesson % does not belong to course %', NEW."lessonId", NEW."courseId"
            USING ERRCODE = '23514';
    END IF;
    SELECT "lessonId" INTO script_lesson FROM "ScriptVersion" WHERE "id" = NEW."scriptVersionId";
    IF script_lesson IS NULL OR script_lesson <> NEW."lessonId" THEN
        RAISE EXCEPTION 'SlidePlanVersion: script version % does not belong to lesson %', NEW."scriptVersionId", NEW."lessonId"
            USING ERRCODE = '23514';
    END IF;
    IF NEW."generationJobId" IS NOT NULL THEN
        SELECT "courseId" INTO job_course FROM "GenerationJob" WHERE "id" = NEW."generationJobId";
        IF job_course IS NULL OR job_course <> NEW."courseId" THEN
            RAISE EXCEPTION 'SlidePlanVersion: generation job % does not belong to course %', NEW."generationJobId", NEW."courseId"
                USING ERRCODE = '23514';
        END IF;
    END IF;
    -- The version number must come from the lesson's persistent counter (never reused, never above the counter).
    IF NEW."version" > lesson_counter THEN
        RAISE EXCEPTION 'SlidePlanVersion: version % was not allocated from Lesson.lastSlidePlanVersionNumber (%)', NEW."version", lesson_counter
            USING ERRCODE = '23514';
    END IF;
    -- A plan is born unapproved and fresh. Approval is only ever earned later through decisions.
    IF NEW."approvalStatus" = 'APPROVED' OR NEW."approvedAt" IS NOT NULL OR NEW."isStale" THEN
        RAISE EXCEPTION 'SlidePlanVersion: a new plan cannot be created approved or stale (no inherited approval)'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "SlidePlanVersion_before_insert" BEFORE INSERT ON "SlidePlanVersion"
    FOR EACH ROW EXECUTE FUNCTION "slide_plan_version_before_insert"();

-- SlidePlanVersion: the plan content is immutable; only approval/staleness bookkeeping may change.
CREATE FUNCTION "slide_plan_version_before_update"() RETURNS trigger AS $$
BEGIN
    IF NEW."id" IS DISTINCT FROM OLD."id"
        OR NEW."lessonId" IS DISTINCT FROM OLD."lessonId"
        OR NEW."courseId" IS DISTINCT FROM OLD."courseId"
        OR NEW."scriptVersionId" IS DISTINCT FROM OLD."scriptVersionId"
        OR NEW."version" IS DISTINCT FROM OLD."version"
        OR NEW."generationJobId" IS DISTINCT FROM OLD."generationJobId"
        OR NEW."sourceType" IS DISTINCT FROM OLD."sourceType"
        OR NEW."planJson" IS DISTINCT FROM OLD."planJson"
        OR NEW."planFingerprint" IS DISTINCT FROM OLD."planFingerprint"
        OR NEW."scriptFingerprint" IS DISTINCT FROM OLD."scriptFingerprint"
        OR NEW."planSchemaVersion" IS DISTINCT FROM OLD."planSchemaVersion"
        OR NEW."promptVersion" IS DISTINCT FROM OLD."promptVersion"
        OR NEW."validationState" IS DISTINCT FROM OLD."validationState"
        OR NEW."validationDiagnosticsJson" IS DISTINCT FROM OLD."validationDiagnosticsJson"
        OR NEW."reviewItemsJson" IS DISTINCT FROM OLD."reviewItemsJson"
        OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
        RAISE EXCEPTION 'SlidePlanVersion % is immutable (only approval/staleness bookkeeping may change)', OLD."id"
            USING ERRCODE = '23514';
    END IF;
    -- Staleness is one-way: a plan whose script moved on never becomes fresh again.
    IF OLD."isStale" AND NOT NEW."isStale" THEN
        RAISE EXCEPTION 'SlidePlanVersion %: staleness cannot be reverted', OLD."id" USING ERRCODE = '23514';
    END IF;
    -- A plan that stops being APPROVED must first be released by its lesson (no silent pointer to a non-approved plan).
    IF OLD."approvalStatus" = 'APPROVED' AND NEW."approvalStatus" <> 'APPROVED'
        AND EXISTS (SELECT 1 FROM "Lesson" WHERE "approvedSlidePlanVersionId" = OLD."id") THEN
        RAISE EXCEPTION 'SlidePlanVersion %: clear Lesson.approvedSlidePlanVersionId before withdrawing approval', OLD."id"
            USING ERRCODE = '23514';
    END IF;
    -- Becoming APPROVED requires a reviewable, fresh plan (CHECKs already forbid FAIL/INCONCLUSIVE/stale).
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "SlidePlanVersion_before_update" BEFORE UPDATE ON "SlidePlanVersion"
    FOR EACH ROW EXECUTE FUNCTION "slide_plan_version_before_update"();

-- Shared guard: history rows can never be rewritten or removed.
CREATE FUNCTION "slide_plan_append_only"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "SlidePlanVersion_no_delete" BEFORE DELETE ON "SlidePlanVersion"
    FOR EACH ROW EXECUTE FUNCTION "slide_plan_append_only"();
CREATE TRIGGER "SlidePlanReviewDecision_append_only" BEFORE UPDATE OR DELETE ON "SlidePlanReviewDecision"
    FOR EACH ROW EXECUTE FUNCTION "slide_plan_append_only"();
CREATE TRIGGER "SlidePlanRender_append_only" BEFORE UPDATE OR DELETE ON "SlidePlanRender"
    FOR EACH ROW EXECUTE FUNCTION "slide_plan_append_only"();

-- SlidePlanReviewDecision: bind to the exact plan, its script version and its server-side review-item snapshot;
-- assign the revision order and the timestamp on the server.
CREATE FUNCTION "slide_plan_decision_before_insert"() RETURNS trigger AS $$
DECLARE
    plan_script TEXT;
    plan_course TEXT;
    plan_state "SlidePlanValidationState";
    plan_stale BOOLEAN;
    plan_items JSONB;
    prev_revision INTEGER;
    prev_at TIMESTAMP(3);
    now_utc TIMESTAMP(3);
BEGIN
    SELECT "scriptVersionId", "courseId", "validationState", "isStale", "reviewItemsJson"
        INTO plan_script, plan_course, plan_state, plan_stale, plan_items
        FROM "SlidePlanVersion" WHERE "id" = NEW."slidePlanVersionId" FOR SHARE;
    IF plan_script IS NULL THEN
        RAISE EXCEPTION 'SlidePlanReviewDecision: unknown plan %', NEW."slidePlanVersionId" USING ERRCODE = '23503';
    END IF;
    IF NEW."scriptVersionId" <> plan_script THEN
        RAISE EXCEPTION 'SlidePlanReviewDecision: script version % is not the plan''s script version', NEW."scriptVersionId"
            USING ERRCODE = '23514';
    END IF;
    IF plan_state <> 'NEEDS_HUMAN_REVIEW' THEN
        RAISE EXCEPTION 'SlidePlanReviewDecision: plan % is % and takes no review decisions', NEW."slidePlanVersionId", plan_state
            USING ERRCODE = '23514';
    END IF;
    IF plan_stale THEN
        RAISE EXCEPTION 'SlidePlanReviewDecision: plan % is stale (its script version moved on)', NEW."slidePlanVersionId"
            USING ERRCODE = '23514';
    END IF;
    -- The item and its fingerprint must exist in the plan's own stored snapshot: a decision can never carry a
    -- client-invented fingerprint or an item from another plan.
    IF NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(plan_items) AS e
        WHERE e ->> 'id' = NEW."reviewItemId" AND e ->> 'fingerprint' = NEW."itemFingerprint"
    ) THEN
        RAISE EXCEPTION 'SlidePlanReviewDecision: item % with that fingerprint is not in plan %', NEW."reviewItemId", NEW."slidePlanVersionId"
            USING ERRCODE = '23514';
    END IF;
    -- The reviewer must belong to the course's workspace (no cross-tenant decisions).
    IF NOT EXISTS (
        SELECT 1 FROM "Course" c JOIN "Workspace" w ON w."id" = c."workspaceId"
        WHERE c."id" = plan_course AND w."ownerId" = NEW."reviewerId"
    ) THEN
        RAISE EXCEPTION 'SlidePlanReviewDecision: reviewer % does not own the course workspace', NEW."reviewerId"
            USING ERRCODE = '23514';
    END IF;
    -- Deterministic ordering: revision is exactly previous + 1; decidedAt is server time and strictly later than the
    -- previous revision of the same item, so "latest by decidedAt" (evaluatePlanApproval) always equals "highest revision".
    SELECT "revision", "decidedAt" INTO prev_revision, prev_at
        FROM "SlidePlanReviewDecision"
        WHERE "slidePlanVersionId" = NEW."slidePlanVersionId" AND "reviewItemId" = NEW."reviewItemId"
        ORDER BY "revision" DESC LIMIT 1;
    IF NEW."revision" <> COALESCE(prev_revision, 0) + 1 THEN
        RAISE EXCEPTION 'SlidePlanReviewDecision: revision must be %, got %', COALESCE(prev_revision, 0) + 1, NEW."revision"
            USING ERRCODE = '23514';
    END IF;
    now_utc := date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC');
    IF prev_at IS NOT NULL AND now_utc <= prev_at THEN
        now_utc := prev_at + interval '1 millisecond';
    END IF;
    NEW."decidedAt" := now_utc;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "SlidePlanReviewDecision_before_insert" BEFORE INSERT ON "SlidePlanReviewDecision"
    FOR EACH ROW EXECUTE FUNCTION "slide_plan_decision_before_insert"();

-- SlidePlanRender: bind to the exact plan fingerprint; STRICT requires a currently approved, fresh plan.
CREATE FUNCTION "slide_plan_render_before_insert"() RETURNS trigger AS $$
DECLARE
    plan_fp TEXT;
    plan_course TEXT;
    plan_status "SlidePlanApprovalStatus";
    plan_stale BOOLEAN;
    plan_state "SlidePlanValidationState";
BEGIN
    SELECT "planFingerprint", "courseId", "approvalStatus", "isStale", "validationState"
        INTO plan_fp, plan_course, plan_status, plan_stale, plan_state
        FROM "SlidePlanVersion" WHERE "id" = NEW."slidePlanVersionId" FOR SHARE;
    IF plan_fp IS NULL THEN
        RAISE EXCEPTION 'SlidePlanRender: unknown plan %', NEW."slidePlanVersionId" USING ERRCODE = '23503';
    END IF;
    IF NEW."planFingerprint" <> plan_fp THEN
        RAISE EXCEPTION 'SlidePlanRender: plan fingerprint does not match plan %', NEW."slidePlanVersionId" USING ERRCODE = '23514';
    END IF;
    IF plan_state IN ('FAIL', 'INCONCLUSIVE') THEN
        RAISE EXCEPTION 'SlidePlanRender: plan % is % and cannot be rendered', NEW."slidePlanVersionId", plan_state USING ERRCODE = '23514';
    END IF;
    IF NEW."mode" = 'STRICT' AND (plan_status <> 'APPROVED' OR plan_stale) THEN
        RAISE EXCEPTION 'SlidePlanRender: STRICT render needs an approved, non-stale plan (plan % is %, stale=%)', NEW."slidePlanVersionId", plan_status, plan_stale
            USING ERRCODE = '23514';
    END IF;
    -- The artifact must live in the course's workspace, and the user must own that workspace.
    IF NOT EXISTS (
        SELECT 1 FROM "Course" c
        JOIN "Workspace" w ON w."id" = c."workspaceId"
        JOIN "Artifact" a ON a."workspaceId" = c."workspaceId"
        WHERE c."id" = plan_course AND a."id" = NEW."artifactId" AND w."ownerId" = NEW."userId"
    ) THEN
        RAISE EXCEPTION 'SlidePlanRender: artifact % or user % is not in the plan''s course workspace', NEW."artifactId", NEW."userId"
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "SlidePlanRender_before_insert" BEFORE INSERT ON "SlidePlanRender"
    FOR EACH ROW EXECUTE FUNCTION "slide_plan_render_before_insert"();

-- Lesson approved-plan pointer integrity. Fires only when that one column is set to a different non-null value, so
-- every existing Lesson write (v1 pipeline) is unaffected.
CREATE FUNCTION "lesson_approved_slide_plan_check"() RETURNS trigger AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "SlidePlanVersion" p
        WHERE p."id" = NEW."approvedSlidePlanVersionId"
          AND p."lessonId" = NEW."id"
          AND p."approvalStatus" = 'APPROVED'
          AND NOT p."isStale"
    ) THEN
        RAISE EXCEPTION 'Lesson %: approvedSlidePlanVersionId must point at an APPROVED, non-stale plan of the same lesson', NEW."id"
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "Lesson_approved_slide_plan_insert" BEFORE INSERT ON "Lesson"
    FOR EACH ROW WHEN (NEW."approvedSlidePlanVersionId" IS NOT NULL)
    EXECUTE FUNCTION "lesson_approved_slide_plan_check"();
CREATE TRIGGER "Lesson_approved_slide_plan_update" BEFORE UPDATE ON "Lesson"
    FOR EACH ROW WHEN (NEW."approvedSlidePlanVersionId" IS NOT NULL
        AND NEW."approvedSlidePlanVersionId" IS DISTINCT FROM OLD."approvedSlidePlanVersionId")
    EXECUTE FUNCTION "lesson_approved_slide_plan_check"();
