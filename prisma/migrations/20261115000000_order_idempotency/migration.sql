BEGIN;

ALTER TABLE "orders" ADD COLUMN "idempotencyKey" VARCHAR(128);
CREATE UNIQUE INDEX "orders_studentId_idempotencyKey_key" ON "orders"("studentId", "idempotencyKey");

COMMIT;
