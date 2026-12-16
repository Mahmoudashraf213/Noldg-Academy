-- Persist the recipient's active UI language ('ar' or 'en') per registered push token
-- so external FCM notifications match the user's chosen language even when the app is closed.
ALTER TABLE "device_push_tokens"
ADD COLUMN IF NOT EXISTS "locale" VARCHAR(8) NOT NULL DEFAULT 'ar';
