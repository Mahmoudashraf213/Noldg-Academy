-- Add optional ordered video chapters metadata to lessons
ALTER TABLE "lessons"
ADD COLUMN IF NOT EXISTS "chapters" JSONB NOT NULL DEFAULT '[]'::jsonb;
