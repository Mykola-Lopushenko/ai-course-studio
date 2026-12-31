-- UX-3C.5A.4B.4 duplicate PREFLIGHT for migration 20261213200000_ux3c5a4b4_active_brief_analysis_job_unique. READ ONLY.
--
-- Returns one row per Course that currently has MORE THAN ONE active brief_analysis GenerationJob: the Course id, the number of active jobs, and the conflicting job ids
-- with their statuses (aligned arrays, oldest job first). ZERO rows = the migration may be applied. ANY row = DO NOT apply the migration; resolve each Course through the
-- normal, audited application paths (this file and the migration never cancel, delete, re-status, release, refund or reconcile anything).
--
-- Run with a role that can read "GenerationJob", for example:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/backend/prisma/preflight/active_brief_analysis_duplicates.sql
-- The statement below is a single SELECT; the surrounding transaction is declared READ ONLY so that no statement can write even by mistake.
BEGIN READ ONLY;
SELECT "courseId",
       COUNT(*)::int                                         AS "activeBriefAnalysisJobs",
       ARRAY_AGG("id" ORDER BY "createdAt", "id")            AS "jobIds",
       ARRAY_AGG("status"::text ORDER BY "createdAt", "id")  AS "statuses"
  FROM "GenerationJob"
 WHERE "stage" = 'brief_analysis'
   AND "status" IN ('QUEUED', 'RUNNING', 'CANCEL_REQUESTED', 'PAUSED_FOR_CREDITS')
 GROUP BY "courseId"
HAVING COUNT(*) > 1
 ORDER BY "courseId";
ROLLBACK;
