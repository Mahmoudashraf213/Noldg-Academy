-- Allow archived assessment status, course-level homework (optional lessonId), and target Module 5 settings invariants.
ALTER TABLE "assessments" DROP CONSTRAINT IF EXISTS "assessments_settings_check";
ALTER TABLE "assessments" ADD CONSTRAINT "assessments_settings_check" CHECK (
    "type" IN ('quiz', 'homework', 'exam')
    AND "status" IN ('draft', 'published', 'closed', 'archived')
    AND (("type" = 'exam' AND "lessonId" IS NULL) OR ("type" = 'quiz' AND "lessonId" IS NOT NULL) OR "type" = 'homework')
    AND "maxAttempts" > 0 AND ("durationMinutes" IS NULL OR "durationMinutes" > 0)
    AND "totalPoints" > 0 AND "totalPoints" < 'Infinity'::double precision
    AND "requiredWatchPercentage" > 0 AND "requiredWatchPercentage" <= 100
    AND ("opensAt" IS NULL OR "closesAt" IS NULL OR "closesAt" > "opensAt")
    AND ("randomCount" IS NULL OR "randomCount" > 0)
    AND ("maxTabLeaves" IS NULL OR "maxTabLeaves" >= 0)
    AND "showResults" IN ('immediate', 'after_close')
    AND "targetMode" IN ('all_course_students', 'selected_students')
);
