BEGIN;

ALTER TABLE "password_resets" ADD COLUMN "email" VARCHAR(320),
ADD COLUMN "deliveryChannel" VARCHAR(32) NOT NULL DEFAULT 'whatsapp';

COMMIT;
