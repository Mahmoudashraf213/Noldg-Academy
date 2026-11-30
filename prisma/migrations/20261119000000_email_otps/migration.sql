BEGIN;

CREATE TABLE "email_otps" (
  "userId" VARCHAR(24) NOT NULL,
  "email" VARCHAR(320) NOT NULL,
  "challengeId" VARCHAR(32) NOT NULL,
  "codeHash" VARCHAR(64) NOT NULL,
  "encryptedCode" VARCHAR(128),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "deliveryAttempts" INTEGER NOT NULL DEFAULT 0,
  "delivered" BOOLEAN NOT NULL DEFAULT false,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "lastSentAt" TIMESTAMPTZ(3) NOT NULL,
  "nextDeliveryAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "email_otps_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "email_otps_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "email_otps_expiresAt_idx" ON "email_otps"("expiresAt");

COMMIT;
