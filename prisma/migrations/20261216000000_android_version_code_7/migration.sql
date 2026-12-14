-- Bump default Android app version policy for v1.0.6 (versionCode 7)
-- without downgrading if a Super Admin already configured a higher version.
ALTER TABLE "platform_settings"
  ALTER COLUMN "androidLatestVersionCode" SET DEFAULT 7,
  ALTER COLUMN "androidMinVersionCode" SET DEFAULT 6;

UPDATE "platform_settings"
SET "androidLatestVersionCode" = 7,
    "androidMinVersionCode" = GREATEST("androidMinVersionCode", 6),
    "updatedAt" = NOW()
WHERE "settingsKey" = 'platform'
  AND "androidLatestVersionCode" < 7;
