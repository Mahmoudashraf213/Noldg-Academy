-- Remove email-based login/OTP in favor of unique phone login + WhatsApp-only password recovery + device change requests.
DROP TABLE IF EXISTS "email_otps";

ALTER TABLE "password_resets" DROP COLUMN IF EXISTS "email";
ALTER TABLE "password_resets" ALTER COLUMN "deliveryChannel" SET DEFAULT 'whatsapp';

DROP INDEX IF EXISTS "users_email_key";
ALTER TABLE "users" DROP COLUMN IF EXISTS "email";
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

ALTER TABLE "devices" ADD COLUMN "label" VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE "devices" ADD COLUMN "revokedAt" TIMESTAMPTZ(3);
CREATE INDEX "devices_userId_revokedAt_idx" ON "devices"("userId", "revokedAt");

ALTER TABLE "platform_settings" ADD COLUMN "maxDevicesPerStudent" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "device_change_requests" (
    "id" VARCHAR(24) NOT NULL DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 24),
    "userId" VARCHAR(24) NOT NULL,
    "requestedDeviceId" VARCHAR(255) NOT NULL,
    "newDeviceLabel" VARCHAR(255) NOT NULL DEFAULT '',
    "ipAddress" VARCHAR(64) NOT NULL DEFAULT '',
    "userAgent" TEXT NOT NULL DEFAULT '',
    "reason" VARCHAR(1000) NOT NULL DEFAULT '',
    "status" VARCHAR(32) NOT NULL DEFAULT 'pending',
    "rejectionReason" VARCHAR(1000),
    "replacedDeviceId" VARCHAR(24),
    "reviewedBy" VARCHAR(24),
    "decidedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "device_change_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "device_change_requests_userId_status_createdAt_idx" ON "device_change_requests"("userId", "status", "createdAt" DESC);
CREATE INDEX "device_change_requests_status_createdAt_idx" ON "device_change_requests"("status", "createdAt" DESC);

ALTER TABLE "device_change_requests"
  ADD CONSTRAINT "device_change_requests_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "device_change_requests"
  ADD CONSTRAINT "device_change_requests_reviewedBy_fkey"
  FOREIGN KEY ("reviewedBy") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
