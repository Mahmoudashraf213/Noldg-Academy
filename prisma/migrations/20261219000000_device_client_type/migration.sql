-- Track whether each registered device and device-change request belongs to the native mobile app or a web browser.
-- Model B enforces per-channel student device limits (e.g. 1 native app + 1 web browser) with a single active session.
ALTER TABLE "devices"
  ADD COLUMN IF NOT EXISTS "clientType" VARCHAR(16) NOT NULL DEFAULT 'web';

ALTER TABLE "device_change_requests"
  ADD COLUMN IF NOT EXISTS "requestedClientType" VARCHAR(16) NOT NULL DEFAULT 'web';

-- Backfill existing native app device rows using durable push tokens, Android WebView/Capacitor UAs, or hardware labels.
UPDATE "devices" AS d
SET "clientType" = 'native'
WHERE d."clientType" = 'web'
  AND (
    EXISTS (
      SELECT 1
      FROM "device_push_tokens" AS dpt
      WHERE dpt."userId" = d."userId"
        AND dpt."deviceId" = d."deviceId"
    )
    OR d."userAgent" LIKE '%; wv)%'
    OR d."userAgent" ILIKE '%Capacitor%'
    OR d."userAgent" ILIKE '%Noldg Android%'
    OR d."userAgent" ILIKE '%Noldg iOS%'
    OR d."label" ~ '\(Android [0-9]+(\.[0-9]+)*\)$'
  );

-- Backfill existing device-change requests from the same native markers or a matching already-registered native device.
UPDATE "device_change_requests" AS r
SET "requestedClientType" = 'native'
WHERE r."requestedClientType" = 'web'
  AND (
    EXISTS (
      SELECT 1
      FROM "devices" AS d
      WHERE d."userId" = r."userId"
        AND d."deviceId" = r."requestedDeviceId"
        AND d."clientType" = 'native'
    )
    OR r."userAgent" LIKE '%; wv)%'
    OR r."userAgent" ILIKE '%Capacitor%'
    OR r."userAgent" ILIKE '%Noldg Android%'
    OR r."userAgent" ILIKE '%Noldg iOS%'
    OR r."newDeviceLabel" ~ '\(Android [0-9]+(\.[0-9]+)*\)$'
  );
