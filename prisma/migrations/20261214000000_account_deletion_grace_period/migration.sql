-- Support 30-day self-service account deletion grace period with automatic permanent erasure (Google Play policy)
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "deletionRequestedAt" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "deletionScheduledFor" TIMESTAMPTZ(3);

CREATE INDEX IF NOT EXISTS "users_status_deletionScheduledFor_idx"
  ON "users"("status", "deletionScheduledFor");
