BEGIN;

DROP INDEX "users_name_key";
CREATE INDEX "users_name_idx" ON "users"("name");

COMMIT;
