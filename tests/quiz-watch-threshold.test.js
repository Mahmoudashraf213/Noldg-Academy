import test from "node:test";
import assert from "node:assert/strict";
import { assertAssessmentStudentAccess } from "../src/modules/assessment/assessment.utils.js";
import { formatLessonProgress } from "../src/modules/learning/learning.utils.js";

test("quiz access requires 75 percent of the current video", async () => {
  const lesson = { id: "lesson", courseId: "course", status: "published", isFree: true, availableFrom: new Date("2020-01-01"), availableUntil: new Date("2100-01-01"), video: { publicId: "video", duration: 100 }, prerequisiteLessonId: null };
  const assessment = { type: "quiz", lessonId: lesson.id, watchLessonId: null };
  let progress = { durationSeconds: 100, watchedSeconds: 74.999 };
  const transaction = {
    lesson: { findUnique: async () => lesson },
    user: { findUnique: async () => ({ trackId: "track" }) },
    course: { findUnique: async () => ({ trackId: "track" }) },
    lessonProgress: { findUnique: async () => progress },
  };
  await assert.rejects(assertAssessmentStudentAccess("student", assessment, transaction), (error) => error.code === "ASSESSMENT_LOCKED");
  assert.equal(formatLessonProgress(progress, lesson).thresholdReached, false);
  progress.watchedSeconds = 75;
  await assertAssessmentStudentAccess("student", assessment, transaction);
  assert.equal(formatLessonProgress(progress, lesson).thresholdReached, true);
  progress.durationSeconds = 120;
  await assert.rejects(assertAssessmentStudentAccess("student", assessment, transaction), (error) => error.code === "ASSESSMENT_LOCKED");
});
