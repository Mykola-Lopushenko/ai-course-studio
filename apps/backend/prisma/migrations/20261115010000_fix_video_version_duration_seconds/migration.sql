-- Fix pre-existing drift: VideoVersion.durationSeconds (schema.prisma, Int?) was never created by the
-- 20261102000000_task15a_video_generation_foundation migration, although video.service.ts reads and writes it.
-- Additive and nullable, no default, no backfill. IF NOT EXISTS keeps it safe for any database that already has the
-- column (e.g. one created with `prisma db push`).
ALTER TABLE "VideoVersion"
ADD COLUMN IF NOT EXISTS "durationSeconds" INTEGER;
