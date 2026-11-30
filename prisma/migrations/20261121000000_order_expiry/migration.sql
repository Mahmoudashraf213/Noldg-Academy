ALTER TABLE "platform_settings" ADD COLUMN "orderExpiryHours" INTEGER NOT NULL DEFAULT 48,
ADD COLUMN "maxOpenOrdersPerStudent" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "orders" ADD COLUMN "expiresAt" TIMESTAMPTZ(3);
CREATE INDEX "orders_status_expiresAt_idx" ON "orders"("status", "expiresAt");
DROP INDEX "orders_studentId_productId_open_key";
CREATE UNIQUE INDEX "orders_studentId_productId_open_key" ON "orders"("studentId", "productId") WHERE "status" NOT IN ('rejected', 'cancelled', 'expired');
