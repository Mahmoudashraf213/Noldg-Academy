ALTER TABLE "device_push_tokens" ADD COLUMN IF NOT EXISTS "appVersionCode" INTEGER;

CREATE INDEX IF NOT EXISTS "device_push_tokens_platform_appVersionCode_idx"
  ON "device_push_tokens"("platform", "appVersionCode");
