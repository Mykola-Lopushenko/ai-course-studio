-- A4-R3-4A (D6): at most ONE active slide_plan generation job per lesson. PURELY ADDITIVE: one partial unique index.
--
-- Hand-written because Prisma cannot express partial indexes in schema.prisma (same reason as the CHECK constraints and
-- triggers in the Slide Plan persistence migration). It touches no table, column, enum, constraint or row of any other
-- stage, and contains no DROP, TRUNCATE, DELETE or data UPDATE.
--
-- Scope: only rows with stage = 'slide_plan', targetType = 'Lesson' and a non-NULL targetId. The job creator sets
-- targetType/targetId at creation (they are NULL on every pre-existing row, and the worker only fills them on success),
-- so existing rows - including any slide_plan row created before this phase - are outside the predicate and cannot
-- make this migration fail.
--
-- "Active" = QUEUED, RUNNING, plus the forward-compatible CANCEL_REQUESTED and PAUSED_FOR_CREDITS. SUCCEEDED, FAILED,
-- FAILED_VALIDATION and CANCELLED are terminal and free the lesson for a new job.
CREATE UNIQUE INDEX "GenerationJob_active_slide_plan_per_lesson_key"
ON "GenerationJob" ("targetId")
WHERE "stage" = 'slide_plan'
  AND "targetType" = 'Lesson'
  AND "targetId" IS NOT NULL
  AND "status" IN ('QUEUED', 'RUNNING', 'CANCEL_REQUESTED', 'PAUSED_FOR_CREDITS');
