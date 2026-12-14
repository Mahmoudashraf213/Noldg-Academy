-- Add Super Admin-controlled Android version policy fields to platform_settings
ALTER TABLE "platform_settings"
  ADD COLUMN IF NOT EXISTS "androidLatestVersionCode" INTEGER NOT NULL DEFAULT 6,
  ADD COLUMN IF NOT EXISTS "androidMinVersionCode" INTEGER NOT NULL DEFAULT 5;

-- Unify American Diploma into a single active secondary track ('الدبلومة الأمريكية')
-- so students and teachers (EST / ACT / SAT) share one track without redundant grades.
DO $$
DECLARE
  primary_id VARCHAR(24);
BEGIN
  SELECT "id" INTO primary_id
  FROM "study_tracks"
  WHERE "system" = 'american_diploma' AND "stage" = 'secondary' AND "grade" = 1
  LIMIT 1;

  IF primary_id IS NULL THEN
    INSERT INTO "study_tracks" ("system", "stage", "grade", "name", "isActive", "updatedAt")
    VALUES ('american_diploma', 'secondary', 1, 'الدبلومة الأمريكية', true, NOW())
    RETURNING "id" INTO primary_id;
  ELSE
    UPDATE "study_tracks"
    SET "name" = 'الدبلومة الأمريكية',
        "isActive" = true,
        "updatedAt" = NOW()
    WHERE "id" = primary_id;
  END IF;

  -- Move any students on secondary/other American Diploma grade tracks to the unified track.
  UPDATE "users"
  SET "trackId" = primary_id
  WHERE "trackId" IN (
    SELECT "id" FROM "study_tracks"
    WHERE "system" = 'american_diploma' AND "id" <> primary_id
  );

  -- Move non-conflicting track_subjects links to the unified track.
  UPDATE "track_subjects" ts
  SET "trackId" = primary_id, "updatedAt" = NOW()
  WHERE ts."trackId" IN (
    SELECT "id" FROM "study_tracks"
    WHERE "system" = 'american_diploma' AND "id" <> primary_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM "track_subjects" existing
    WHERE existing."trackId" = primary_id AND existing."subjectId" = ts."subjectId"
  );

  -- Move non-conflicting teacher_offerings to the unified track.
  UPDATE "teacher_offerings" tof
  SET "trackId" = primary_id
  WHERE tof."trackId" IN (
    SELECT "id" FROM "study_tracks"
    WHERE "system" = 'american_diploma' AND "id" <> primary_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM "teacher_offerings" existing
    WHERE existing."teacherProfileId" = tof."teacherProfileId"
      AND existing."trackId" = primary_id
      AND existing."subjectId" = tof."subjectId"
  );

  -- Move non-conflicting courses to the unified track.
  UPDATE "courses" c
  SET "trackId" = primary_id, "updatedAt" = NOW()
  WHERE c."trackId" IN (
    SELECT "id" FROM "study_tracks"
    WHERE "system" = 'american_diploma' AND "id" <> primary_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM "courses" existing
    WHERE existing."teacherId" = c."teacherId"
      AND existing."trackId" = primary_id
      AND existing."subjectId" = c."subjectId"
  );

  -- Deactivate redundant American Diploma grade rows so public catalog exposes only the unified track.
  UPDATE "study_tracks"
  SET "isActive" = false, "updatedAt" = NOW()
  WHERE "system" = 'american_diploma' AND "id" <> primary_id;
END $$;
