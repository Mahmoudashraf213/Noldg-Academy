import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { getMyLessons, getMyLesson } from "../src/modules/learning/learning.controller.js";

test("student lessons are scoped and never expose media identifiers", async () => {
  const originals = [prisma.user.findUnique, prisma.lesson.findMany, prisma.lesson.count, prisma.lesson.findFirst];
  const lesson = { id: "lesson", courseId: "course", title: "Lesson", description: "", type: "recorded", isFree: false,
    availableFrom: new Date("2020-01-01"), availableUntil: new Date("2100-01-01"), video: { publicId: "secret", duration: 100 },
    attachments: [{ name: "file.pdf", publicId: "private" }], progress: [{ videoPublicId: "secret", durationSeconds: 100, watchedSeconds: 75, lastPosition: 75 }],
    course: { teacherId: "teacher", subject: { id: "subject", name: "Subject" } }, assessments: [{ id: "quiz" }] };
  try {
    prisma.user.findUnique = async () => ({ trackId: "track" });
    prisma.lesson.findMany = async ({ where, orderBy }) => {
      assert.equal(where.course.is.trackId, "track");
      assert.deepEqual(where.OR[0], { isFree: true, progress: { some: { studentId: "student" } } });
      assert.equal(where.OR[1].product.is.accesses.some.studentId, "student");
      assert.deepEqual(orderBy, [{ courseId: "asc" }, { availableUntil: "asc" }]);
      return [lesson];
    };
    prisma.lesson.count = async () => 1;
    prisma.lesson.findFirst = async ({ where }) => {
      assert.deepEqual(where.OR[0], { isFree: true });
      return lesson;
    };
    const res = { status() { return this; }, json(body) { return body; } };
    const req = { authUser: { id: "student" }, validatedQuery: { page: 1, pageSize: 20, sort: "availableUntil" }, validatedParams: { lessonId: "lesson" } };
    const list = await getMyLessons(req, res, (error) => { if (error) throw error; });
    assert.equal(list.items[0].progress.thresholdReached, true);
    assert.equal(list.items[0].quiz.available, true);
    assert.ok(!JSON.stringify(list).includes("secret"));
    assert.ok(!JSON.stringify(list).includes("private"));
    const detail = await getMyLesson(req, res, (error) => { if (error) throw error; });
    assert.equal(detail.id, "lesson");
  } finally {
    [prisma.user.findUnique, prisma.lesson.findMany, prisma.lesson.count, prisma.lesson.findFirst] = originals;
  }
});
