BEGIN;

CREATE TABLE "product_lessons" (
  "productId" VARCHAR(24) NOT NULL,
  "lessonId" VARCHAR(24) NOT NULL,
  "addedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "product_lessons_pkey" PRIMARY KEY ("productId", "lessonId"),
  CONSTRAINT "product_lessons_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "product_lessons_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "lessons"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "product_lessons_lessonId_idx" ON "product_lessons"("lessonId");

-- Preserve the lessons previously available through existing course packages.
INSERT INTO "product_lessons" ("productId", "lessonId")
SELECT p."id", l."id" FROM "products" p JOIN "lessons" l ON l."courseId" = p."courseId"
WHERE p."type" = 'package';

COMMIT;
