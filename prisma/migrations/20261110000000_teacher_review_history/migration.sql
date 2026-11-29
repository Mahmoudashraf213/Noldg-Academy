BEGIN;

ALTER TABLE "teacher_profiles"
ADD COLUMN "rejectionReason" VARCHAR(1000),
ADD COLUMN "statusHistory" JSONB NOT NULL DEFAULT '[]';

COMMIT;
