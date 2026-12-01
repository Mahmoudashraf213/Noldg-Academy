-- Module 6: Platform settings retention, bilingual transfer instructions, and last editor tracking
ALTER TABLE "platform_settings"
  ADD COLUMN IF NOT EXISTS "transferInstructions" JSONB NOT NULL DEFAULT '{"ar":"يرجى التحويل وإرسال صورة الإيصال عبر واتساب الدعم.","en":"Please transfer the amount and send the receipt screenshot via WhatsApp support."}'::jsonb,
  ADD COLUMN IF NOT EXISTS "videoRetentionDays" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS "updatedById" VARCHAR(24);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'platform_settings_updatedById_fkey'
  ) THEN
    ALTER TABLE "platform_settings"
      ADD CONSTRAINT "platform_settings_updatedById_fkey"
      FOREIGN KEY ("updatedById") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
