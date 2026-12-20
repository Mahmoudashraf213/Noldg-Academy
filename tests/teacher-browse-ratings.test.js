import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { getPublicTeachers } from "../src/modules/teacher/teacher.controller.js";

test("teacher discovery hides averages until there are three ratings", async () => {
  const oldFind = prisma.teacherProfile.findMany;
  const oldCount = prisma.teacherProfile.count;
  const oldRatings = prisma.teacherRating.groupBy;
  try {
    prisma.teacherProfile.findMany = async () => [2, 3].map((count) => ({ id: `profile${count}`, userId: `teacher${count}`, bio: "Bio", profileImage: null, user: { id: `teacher${count}`, name: "Teacher" }, offerings: [] }));
    prisma.teacherProfile.count = async () => 2;
    prisma.teacherRating.groupBy = async () => [2, 3].map((count) => ({ teacherId: `teacher${count}`, _count: { _all: count }, _avg: { stars: 4.5 } }));
    const res = { status() { return this; }, json(body) { return body; } };
    const result = await getPublicTeachers({ validatedQuery: { page: 1, limit: 20 } }, res);
    assert.equal(result.items[0].ratingAverage, null);
    assert.equal(result.items[1].ratingAverage, 4.5);
    assert.equal(result.items[1].id, "teacher3");
  } finally {
    prisma.teacherProfile.findMany = oldFind;
    prisma.teacherProfile.count = oldCount;
    prisma.teacherRating.groupBy = oldRatings;
  }
});

test("teacher discovery search matches published lesson titles within the student track", async () => {
  const oldFind = prisma.teacherProfile.findMany;
  let capturedWhere = null;
  try {
    prisma.teacherProfile.findMany = async ({ where }) => {
      capturedWhere = where;
      return [];
    };
    const res = { status() { return this; }, json(body) { return body; } };
    await getPublicTeachers(
      {
        authUser: { roles: "student", trackId: "track-1" },
        validatedQuery: { page: 1, limit: 20, q: "الدرس الاول", subjectId: "sub-1" },
      },
      res
    );
    const lessonClause = capturedWhere?.OR?.find((entry) => entry?.user?.is?.courses);
    assert.deepEqual(lessonClause, {
      user: {
        is: {
          courses: {
            some: {
              trackId: "track-1",
              subjectId: "sub-1",
              lessons: {
                some: {
                  status: "published",
                  title: { contains: "الدرس الاول", mode: "insensitive" },
                },
              },
            },
          },
        },
      },
    });
  } finally {
    prisma.teacherProfile.findMany = oldFind;
  }
});
