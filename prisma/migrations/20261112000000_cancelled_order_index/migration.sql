BEGIN;

DROP INDEX "orders_studentId_productId_open_key";
CREATE UNIQUE INDEX "orders_studentId_productId_open_key"
ON "orders"("studentId", "productId")
WHERE "status" NOT IN ('rejected', 'cancelled');

COMMIT;
