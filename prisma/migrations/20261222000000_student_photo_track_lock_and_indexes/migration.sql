-- Add student profile photo, annual academic-year track change timestamp, and performance indexes.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "trackChangedAt" TIMESTAMPTZ(3);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "profileImage" JSONB;

CREATE INDEX IF NOT EXISTS "users_trackId_idx" ON "users"("trackId");
CREATE INDEX IF NOT EXISTS "users_roles_status_idx" ON "users"("roles", "status");
CREATE INDEX IF NOT EXISTS "product_accesses_confirmedBy_idx" ON "product_accesses"("confirmedBy");
CREATE INDEX IF NOT EXISTS "assessments_lessonId_idx" ON "assessments"("lessonId");
