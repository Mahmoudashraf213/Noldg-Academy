-- Prune non-core / redundant subjects requested for the simplified 2025/2026 curriculum:
-- 1. Remove: البرمجة والذكاء الاصطناعي, المحاسبة, إدارة الأعمال, الاقتصاد, الإحصاء, Statistics
-- 2. Keep الفلسفة والمنطق ONLY in Grade 1 & Grade 2 Secondary (remove from Grade 3 Secondary).
-- Idempotent and foreign-key safe: deletes unreferenced subject rows cleanly and falls back to
-- active = false if any historical course, offering, or question references a removed subject.

-- 1) Unlink Philosophy & Logic from Grade 3 Secondary tracks (keep Grade 1 & Grade 2 intact).
DELETE FROM "track_subjects" ts
USING "study_tracks" st, "subjects" s
WHERE ts."trackId" = st."id"
  AND ts."subjectId" = s."id"
  AND st."stage" = 'secondary'
  AND st."grade" = 3
  AND s."name" = 'الفلسفة والمنطق';

-- 2) Unlink removed subjects from every study track.
DELETE FROM "track_subjects" ts
USING "subjects" s
WHERE ts."subjectId" = s."id"
  AND s."name" IN (
    'البرمجة والذكاء الاصطناعي',
    'المحاسبة',
    'إدارة الأعمال',
    'الاقتصاد',
    'الإحصاء',
    'Statistics'
  );

-- 3) Delete removed subjects cleanly when unreferenced by existing content.
DELETE FROM "subjects" s
WHERE s."name" IN (
    'البرمجة والذكاء الاصطناعي',
    'المحاسبة',
    'إدارة الأعمال',
    'الاقتصاد',
    'الإحصاء',
    'Statistics'
  )
  AND NOT EXISTS (SELECT 1 FROM "courses" c WHERE c."subjectId" = s."id")
  AND NOT EXISTS (SELECT 1 FROM "teacher_offerings" o WHERE o."subjectId" = s."id")
  AND NOT EXISTS (SELECT 1 FROM "questions" q WHERE q."subjectId" = s."id");

-- 4) Soft-deactivate any remaining referenced row so it never appears in public catalogs.
UPDATE "subjects"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "name" IN (
    'البرمجة والذكاء الاصطناعي',
    'المحاسبة',
    'إدارة الأعمال',
    'الاقتصاد',
    'الإحصاء',
    'Statistics'
  );
