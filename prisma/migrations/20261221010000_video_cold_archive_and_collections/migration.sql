-- Add Bunny Stream collection mapping on courses and S3 cold-archive metadata on lessons.
ALTER TABLE "courses" ADD COLUMN IF NOT EXISTS "bunnyCollectionId" VARCHAR(64);
ALTER TABLE "lessons" ADD COLUMN IF NOT EXISTS "videoArchive" JSONB;
