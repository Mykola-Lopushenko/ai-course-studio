-- TASK "REDESIGN SCRIPT RESTORE - SWITCH CURRENT VERSION INSTEAD OF
-- COPYING IT": adds an explicit single-pointer column,
-- Lesson.currentScriptVersionId, mirroring the existing
-- Lesson.approvedScriptVersionId pattern exactly (same @unique FK shape).
--
-- Before this migration, "the current script" was never stored anywhere -
-- it was always INFERRED, at read time, as whichever ScriptVersion row for
-- a lesson had the highest `version` number. That inference is
-- incompatible with the new Restore semantics (Restore must be able to
-- make an OLDER, lower-numbered version "current" without creating a new
-- row, so "current" and "highest version number" can now permanently
-- diverge for a lesson), so an explicit pointer is required.
--
-- AMENDED by TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION
-- WITHOUT EVER REUSING VERSION NUMBERS" (this migration had not yet been
-- applied to any database, so it is amended in place here rather than
-- adding a second migration on top of it): also adds
-- Lesson.lastScriptVersionNumber, a persistent monotonic counter of the
-- last ScriptVersion.version ever allocated for the lesson. Once "current"
-- can be an older version than the highest-numbered row (via Restore), the
-- highest-numbered row can legitimately be deleted like any other eligible
-- historical draft - and MAX(ScriptVersion.version) over the
-- still-existing rows is no longer a safe source for "the next version
-- number", since deleting the current max row would make that number
-- allocatable again. This counter never goes down: it is only ever read
-- and atomically incremented by exactly 1, inside the same transaction
-- that creates a new ScriptVersion row (a real manual edit or a successful
-- AI generation/regeneration), and that post-increment value becomes the
-- new row's `version`. Deleting a ScriptVersion, and Restore (which never
-- creates a row at all), never touch this column.
--
-- Purely additive and non-destructive: no existing column is altered or
-- dropped, no existing ScriptVersion row's content/version/status is
-- touched, and approvedScriptVersionId plus every downstream reference
-- (SlideDeckVersion.scriptVersionId, AudioVersion.scriptVersionId) is
-- completely unaffected. The backfills below set every existing lesson's
-- new currentScriptVersionId pointer and lastScriptVersionNumber counter to
-- EXACTLY what the application already considered "current" / "the
-- highest allocated version" immediately before this change - so no
-- lesson's effective current script or next-allocated version number
-- changes as a result of running this migration. A lesson with no
-- ScriptVersion rows is left with a null pointer and a 0 counter, exactly
-- as "no current script, nothing allocated yet" was already represented
-- before these columns existed. Already-deleted historical version numbers
-- from before this feature existed cannot be recovered and are not
-- reflected in the backfilled counter - this is an accepted limitation
--, not a bug: nothing currently in the
-- database can tell us about a number that was freed and (under the OLD,
-- now-replaced behavior) already reused before this counter existed.

-- AlterTable
ALTER TABLE "Lesson" ADD COLUMN     "currentScriptVersionId" TEXT,
ADD COLUMN     "lastScriptVersionNumber" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "Lesson_currentScriptVersionId_key" ON "Lesson"("currentScriptVersionId");

-- AddForeignKey
ALTER TABLE "Lesson" ADD CONSTRAINT "Lesson_currentScriptVersionId_fkey" FOREIGN KEY ("currentScriptVersionId") REFERENCES "ScriptVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: point every lesson that has at least one ScriptVersion at its
-- highest-version row (the row the application already treated as
-- "current" under the old highest-version-wins inference), and set its
-- counter to that same highest version number (the highest number ever
-- knowable from currently-existing data). Lessons with no ScriptVersion
-- rows are left at their defaults: NULL pointer, 0 counter.
UPDATE "Lesson" AS l
SET "currentScriptVersionId" = sv."id",
    "lastScriptVersionNumber" = sv."version"
FROM "ScriptVersion" AS sv
WHERE sv."lessonId" = l."id"
  AND sv."version" = (
    SELECT MAX(sv2."version")
    FROM "ScriptVersion" AS sv2
    WHERE sv2."lessonId" = l."id"
  );
