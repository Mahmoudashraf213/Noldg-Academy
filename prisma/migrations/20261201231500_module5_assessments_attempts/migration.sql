-- Module 5: Question Bank metadata/images/archiving, Assessment targeting/pool/shuffle/resultsVisibility/tabLeaves, Attempt anti-cheat & frozen snapshots, Quiz watch threshold setting
ALTER TABLE "platform_settings"
  ADD COLUMN IF NOT EXISTS "quizUnlockWatchPercentage" INTEGER NOT NULL DEFAULT 75;

ALTER TABLE "questions"
  ADD COLUMN IF NOT EXISTS "imageUrl" VARCHAR(2048),
  ADD COLUMN IF NOT EXISTS "explanation" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "subjectId" VARCHAR(24),
  ADD COLUMN IF NOT EXISTS "lessonId" VARCHAR(24),
  ADD COLUMN IF NOT EXISTS "difficulty" VARCHAR(16),
  ADD COLUMN IF NOT EXISTS "status" VARCHAR(16) NOT NULL DEFAULT 'active';

CREATE INDEX IF NOT EXISTS "questions_teacherId_status_difficulty_idx"
  ON "questions"("teacherId", "status", "difficulty");

ALTER TABLE "assessments"
  ADD COLUMN IF NOT EXISTS "randomCount" INTEGER,
  ADD COLUMN IF NOT EXISTS "shuffle" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "showResults" VARCHAR(32) NOT NULL DEFAULT 'immediate',
  ADD COLUMN IF NOT EXISTS "maxTabLeaves" INTEGER,
  ADD COLUMN IF NOT EXISTS "targetMode" VARCHAR(32) NOT NULL DEFAULT 'all_course_students',
  ADD COLUMN IF NOT EXISTS "targetStudentIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMPTZ(3),
  ALTER COLUMN "requiredWatchPercentage" SET DEFAULT 75;

ALTER TABLE "assessment_questions"
  ADD COLUMN IF NOT EXISTS "imageUrl" VARCHAR(2048),
  ADD COLUMN IF NOT EXISTS "explanation" TEXT NOT NULL DEFAULT '';

ALTER TABLE "assessment_attempts"
  ADD COLUMN IF NOT EXISTS "tabLeaves" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "suspicious" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "frozenQuestions" JSONB;
