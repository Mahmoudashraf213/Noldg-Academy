import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import {
  createTrackSchema,
  updateTrackSchema,
  updateSubjectSchema,
} from "../src/modules/academic/academic.validation.js";
import {
  createStudyTrack,
  getSubjectsForTrack,
  updateStudyTrack,
} from "../src/modules/academic/academic.controller.js";
import {
  getPublicTeacherProfile,
  getPublicTeachers,
  getTeacherApplications,
  updateMyTeacherProfile,
} from "../src/modules/teacher/teacher.controller.js";
import {
  getTeachersSchema,
  reviewTeacherApplicationSchema,
} from "../src/modules/teacher/teacher.validation.js";
import {
  createAdmin,
  getAdminStudentById,
  listAdminStudents,
  updateUserStatus,
} from "../src/modules/user/user.controller.js";
import { saveRating } from "../src/modules/rating/rating.controller.js";

const makeRes = () => ({
  statusCode: 200,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return body;
  },
});

const throwNext = (err) => {
  if (err) throw err;
};

test("academic validation accepts target enum aliases and enforces secondary-only rule", async () => {
  assert.equal(
    createTrackSchema.validate({ system: "azhar", stage: "prep", grade: 1, name: "الأول الإعدادي - أزهر" }).error,
    undefined
  );
  assert.equal(
    createTrackSchema.validate({ system: "egyptian_bacc", stage: "secondary", grade: 1, name: "الأول الثانوي - بكالوريا" }).error,
    undefined
  );
  assert.equal(updateTrackSchema.validate({ active: false }).error, undefined);
  assert.equal(updateSubjectSchema.validate({ active: true }).error, undefined);

  for (const system of ["american_diploma", "egyptian_bacc"]) {
    await assert.rejects(
      createStudyTrack({ body: { system, stage: "prep", grade: 1, name: "Invalid" } }, makeRes(), throwNext),
      (err) => err.statusCode === 400 && err.code === "VALIDATION_ERROR"
    );
  }
});

test("academic mutations normalize active->isActive and record audit log entries", async () => {
  const originals = [
    prisma.studyTrack.updateMany,
    prisma.studyTrack.findUnique,
    prisma.auditLog.create,
    prisma.studyTrack.findFirst,
    prisma.trackSubject.findMany,
  ];
  let updatedData;
  let audited;
  try {
    prisma.studyTrack.updateMany = async ({ data }) => {
      updatedData = data;
      return { count: 1 };
    };
    prisma.studyTrack.findUnique = async () => ({
      id: "1234567890abcdef12345678",
      system: "general",
      stage: "secondary",
      grade: 1,
      name: "Track",
      isActive: false,
    });
    prisma.auditLog.create = async ({ data }) => {
      audited = data;
      return data;
    };
    const res = makeRes();
    await updateStudyTrack(
      {
        authUser: { id: "admin1", roles: "admin" },
        validatedParams: { trackId: "1234567890abcdef12345678" },
        body: { active: false },
      },
      res,
      throwNext
    );
    assert.equal(updatedData.isActive, false);
    assert.equal(audited.action, "academic_track_updated");
    assert.equal(audited.entityType, "study_track");

    // Admins can inspect subjects of an inactive track and receive items/total envelope
    prisma.studyTrack.findFirst = async () => ({ id: "1234567890abcdef12345678", isActive: false });
    prisma.trackSubject.findMany = async () => [
      { subject: { id: "sub1", name: "Math", isActive: true } },
    ];
    const subRes = makeRes();
    const subBody = await getSubjectsForTrack(
      { authUser: { id: "admin1", roles: "admin" }, validatedParams: { trackId: "1234567890abcdef12345678" } },
      subRes,
      throwNext
    );
    assert.equal(subBody.items[0].active, true);
    assert.equal(subBody.total, 1);
  } finally {
    [
      prisma.studyTrack.updateMany,
      prisma.studyTrack.findUnique,
      prisma.auditLog.create,
      prisma.studyTrack.findFirst,
      prisma.trackSubject.findMany,
    ] = originals;
  }
});

test("teacher profile update exposes avatarUrl, name, phone, and bio cleanly", async () => {
  const originals = [prisma.teacherProfile.findFirst, prisma.user.findUnique, prisma.user.findFirst, prisma.$transaction];
  try {
    prisma.teacherProfile.findFirst = async () => ({
      id: "tp1",
      userId: "t1",
      bio: "Old bio",
      profileImage: { url: "https://res.cloudinary.com/demo/image/upload/v1/t1.jpg", publicId: "t1" },
      offerings: [],
    });
    prisma.user.findUnique = async () => ({ id: "t1", name: "Old Name", phone: "01011112222" });
    prisma.user.findFirst = async () => null;
    prisma.$transaction = async (cb) =>
      cb({
        user: { update: async () => ({}) },
        teacherProfile: {
          update: async () => ({
            id: "tp1",
            userId: "t1",
            bio: "New bio",
            profileImage: { url: "https://res.cloudinary.com/demo/image/upload/v1/t1.jpg", publicId: "t1" },
            offerings: [],
          }),
        },
      });
    const res = makeRes();
    const out = await updateMyTeacherProfile(
      { authUser: { id: "t1" }, body: { name: "New Name", bio: "New bio" } },
      res,
      throwNext
    );
    assert.equal(out.name, "New Name");
    assert.equal(out.phone, "01011112222");
    assert.equal(out.bio, "New bio");
    assert.equal(out.avatarUrl, "https://res.cloudinary.com/demo/image/upload/v1/t1.jpg");
    assert.equal(out.data.avatarUrl, out.avatarUrl);
  } finally {
    [prisma.teacherProfile.findFirst, prisma.user.findUnique, prisma.user.findFirst, prisma.$transaction] = originals;
  }
});

test("teacher review validation enforces minimum 3-char rejection reason", () => {
  assert.ok(reviewTeacherApplicationSchema.validate({ status: "rejected", reason: "no" }).error);
  assert.equal(
    reviewTeacherApplicationSchema.validate({ status: "rejected", reason: "Missing credentials" }).error,
    undefined
  );
  assert.equal(
    getTeachersSchema.validate({
      page: 1,
      pageSize: 12,
      minRating: 4,
      hasFreeLessons: true,
      q: "math",
      sort: "priceAsc",
    }).error,
    undefined
  );
});

test("student browse enforces student track isolation, hides unpublished courses and financial shares, and exposes canRate", async () => {
  const originals = [
    prisma.teacherProfile.findMany,
    prisma.teacherProfile.findFirst,
    prisma.teacherRating.groupBy,
    prisma.teacherRating.aggregate,
    prisma.course.findMany,
    prisma.lesson.findFirst,
    prisma.course.findUnique,
    prisma.platformSettings.upsert,
    prisma.teacherProfile.findUnique,
    prisma.order.findFirst,
  ];
  let capturedListWhere;
  let capturedCourseWhere;
  const now = new Date();
  const future = new Date(now.getTime() + 86400000);
  const past = new Date(now.getTime() - 86400000);
  try {
    prisma.teacherProfile.findMany = async ({ where }) => {
      capturedListWhere = where;
      return [
        {
          id: "tp1",
          userId: "t1",
          bio: "Math teacher",
          profileImage: { url: "https://res.cloudinary.com/demo/image/upload/t1.jpg" },
          createdAt: past,
          user: { id: "t1", name: "Mr. Ahmed" },
          offerings: [
            {
              trackId: "track_stu",
              subjectId: "sub_math",
              track: { id: "track_stu", system: "general", stage: "secondary", grade: 1, name: "1st Sec" },
              subject: { id: "sub_math", name: "Math" },
            },
          ],
        },
      ];
    };
    prisma.teacherRating.groupBy = async () => [{ teacherId: "t1", _count: { _all: 4 }, _avg: { stars: 4.75 } }];
    prisma.course.findMany = async ({ where }) => {
      capturedCourseWhere = where;
      return [
        {
          id: "c1",
          teacherId: "t1",
          subject: { id: "sub_math", name: "Math" },
          track: { id: "track_stu", name: "1st Sec", system: "al_azhar", stage: "preparatory", grade: 2 },
          lessons: [
            { id: "l1", title: "Free Intro", isFree: true, availableFrom: past, availableUntil: future, publishedAt: past, createdAt: past },
            { id: "l2", title: "Paid Lesson", isFree: false, availableFrom: past, availableUntil: future, publishedAt: past, createdAt: past },
          ],
          products: [
            { id: "p1", name: "Lesson 2", type: "lesson", courseId: "c1", lessonId: "l2", price: 150, announcedLessonCount: 1, isActive: true },
          ],
        },
      ];
    };
    prisma.lesson.findFirst = async () => ({ id: "l2", isFree: false });
    prisma.course.findUnique = async () => ({ teacherId: "t1" });
    prisma.platformSettings.upsert = async () => ({ commissionPercentage: 20 });
    prisma.teacherProfile.findUnique = async () => ({ commissionPercentage: 20 });

    const listRes = makeRes();
    const listOut = await getPublicTeachers(
      {
        authUser: { id: "stu1", roles: "student", trackId: "track_stu" },
        validatedQuery: { page: 1, pageSize: 12, trackId: "track_OTHER", sort: "priceAsc" },
      },
      listRes
    );
    // Student cannot override their trackId with track_OTHER
    assert.equal(capturedListWhere.offerings.some.trackId, "track_stu");
    assert.equal(listOut.items.length, 1);
    assert.equal(listOut.items[0].startingPrice, 150);
    assert.equal(listOut.items[0].hasFreeLessons, true);
    assert.equal(listOut.items[0].ratingAverage, 4.75);

    // Detail view
    prisma.teacherProfile.findFirst = async () => ({
      id: "tp1",
      userId: "t1",
      bio: "Full bio",
      profileImage: { url: "https://res.cloudinary.com/demo/image/upload/t1.jpg" },
      createdAt: past,
      user: { id: "t1", name: "Mr. Ahmed" },
      offerings: [
        {
          trackId: "track_stu",
          subjectId: "sub_math",
          track: { id: "track_stu", system: "al_azhar", stage: "preparatory", grade: 2, name: "2nd Prep Azhar" },
          subject: { id: "sub_math", name: "Math" },
        },
      ],
    });
    prisma.teacherRating.aggregate = async () => ({ _count: { _all: 4 }, _avg: { stars: 4.75 } });
    prisma.order.findFirst = async () => ({ id: "ord1" });

    const detailRes = makeRes();
    const detailOut = await getPublicTeacherProfile(
      {
        authUser: { id: "stu1", roles: "student", trackId: "track_stu" },
        validatedParams: { teacherId: "t1" },
        validatedQuery: { trackId: "track_OTHER" },
      },
      detailRes,
      throwNext
    );
    assert.equal(capturedCourseWhere.trackId, "track_stu");
    assert.equal(detailOut.canRate, true);
    assert.equal(detailOut.startingPrice, 150);
    assert.equal(detailOut.hasFreeLessons, true);
    assert.equal(detailOut.courses.length, 1);
    assert.equal(detailOut.courses[0].track.system, "azhar");
    assert.equal(detailOut.courses[0].track.stage, "prep");
    assert.equal(detailOut.courses[0].lessons[0].availability, "available");
    assert.equal(detailOut.courses[0].lessons[0].access, "free");
    assert.equal("video" in detailOut.courses[0].lessons[0], false);
    assert.equal(detailOut.courses[0].products[0].pricing.priceNow, 150);
    assert.equal("commissionPercentage" in detailOut.courses[0].products[0].pricing, false);
    assert.equal("platformAmount" in detailOut.courses[0].products[0].pricing, false);
    assert.equal("teacherAmount" in detailOut.courses[0].products[0].pricing, false);

    // Missing teacher returns 404 TEACHER_NOT_FOUND
    prisma.teacherProfile.findFirst = async () => null;
    await assert.rejects(
      getPublicTeacherProfile({ validatedParams: { teacherId: "missing" } }, makeRes(), throwNext),
      (err) => err.statusCode === 404 && err.code === "TEACHER_NOT_FOUND"
    );
  } finally {
    [
      prisma.teacherProfile.findMany,
      prisma.teacherProfile.findFirst,
      prisma.teacherRating.groupBy,
      prisma.teacherRating.aggregate,
      prisma.course.findMany,
      prisma.lesson.findFirst,
      prisma.course.findUnique,
      prisma.platformSettings.upsert,
      prisma.teacherProfile.findUnique,
      prisma.order.findFirst,
    ] = originals;
  }
});

test("rating returns RATING_NOT_ALLOWED when student has no approved order", async () => {
  const oldTx = prisma.$transaction;
  try {
    prisma.$transaction = async (cb) =>
      cb({
        teacherProfile: { findFirst: async () => ({ id: "tp1" }) },
        order: { findFirst: async () => null },
      });
    await assert.rejects(
      saveRating(
        { validatedParams: { teacherId: "t1" }, authUser: { id: "s1" }, body: { stars: 5 } },
        makeRes()
      ),
      (err) => err.statusCode === 403 && err.code === "RATING_NOT_ALLOWED"
    );
  } finally {
    prisma.$transaction = oldTx;
  }
});

test("admin student list/detail, createAdmin audit, and status update refresh-token revocation", async () => {
  const originals = [
    prisma.user.findMany,
    prisma.user.count,
    prisma.user.findFirst,
    prisma.user.findUnique,
    prisma.order.groupBy,
    prisma.$transaction,
  ];
  const createdAt = new Date("2026-10-01T10:00:00.000Z");
  try {
    // listAdminStudents defaults to active/suspended only (excludes deleted & pending_deletion)
    let capturedStudentListWhere;
    prisma.user.findMany = async ({ where }) => {
      capturedStudentListWhere = where;
      return [
        {
          id: "stu1",
          name: "Mona",
          phone: "01159597297",
          parentPhone: null,
          status: "active",
          createdAt,
          track: { id: "tr1", name: "1st Sec" },
          _count: { devices: 1 },
        },
      ];
    };
    prisma.user.count = async () => 1;
    const listOut = await listAdminStudents({ validatedQuery: { page: 1, pageSize: 20 } }, makeRes());
    assert.deepEqual(capturedStudentListWhere.status, { in: ["active", "suspended"] });
    assert.equal(listOut.items.length, 1);
    assert.equal(listOut.items[0].deviceCount, 1);
    assert.equal(listOut.items[0].track.name, "1st Sec");
    assert.equal("parentPhone" in listOut.items[0], false);

    // getAdminStudentById excludes deleted/pending_deletion accounts
    let capturedStudentDetailWhere;
    prisma.user.findFirst = async ({ where }) => {
      capturedStudentDetailWhere = where;
      return {
        id: "stu1",
        name: "Mona",
        phone: "01159597297",
        parentPhone: "01159597298",
        status: "active",
        suspensionReason: null,
        activeDeviceId: "hash1",
        createdAt,
        track: { id: "tr1", name: "1st Sec" },
        devices: [
          { id: "dev1", deviceId: "hash1", label: "Chrome on Windows", status: "active", createdAt, lastSeenAt: createdAt },
        ],
      };
    };
    prisma.order.groupBy = async () => [
      { status: "approved", _count: { _all: 3 } },
      { status: "pending_review", _count: { _all: 1 } },
      { status: "rejected", _count: { _all: 2 } },
    ];
    const detailOut = await getAdminStudentById(
      { validatedParams: { studentId: "stu1" } },
      makeRes(),
      throwNext
    );
    assert.deepEqual(capturedStudentDetailWhere.status, { in: ["active", "suspended"] });
    assert.deepEqual(detailOut.orderCounts, { total: 6, completed: 3, pending: 1, rejected: 2 });
    assert.equal(detailOut.devices.length, 1);
    assert.equal(detailOut.devices[0].current, true);

    // getTeacherApplications excludes deleted and pending_deletion teacher accounts
    const oldAppFindMany = prisma.teacherProfile.findMany;
    const oldAppCount = prisma.teacherProfile.count;
    let capturedAppWhere;
    try {
      prisma.teacherProfile.findMany = async ({ where }) => {
        capturedAppWhere = where;
        return [];
      };
      prisma.teacherProfile.count = async () => 0;
      await getTeacherApplications({ validatedQuery: { page: 1, limit: 20, status: "pending" } }, makeRes());
      assert.deepEqual(capturedAppWhere.user.is.status, { notIn: ["deleted", "pending_deletion"] });
    } finally {
      prisma.teacherProfile.findMany = oldAppFindMany;
      prisma.teacherProfile.count = oldAppCount;
    }

    // createAdmin writes audit log + returns top-level AdminAccount fields
    prisma.user.findFirst = async () => null;
    let adminAudited;
    prisma.$transaction = async (cb) =>
      cb({
        user: {
          create: async ({ data }) => ({ id: "adm2", ...data, createdAt }),
          findMany: async () => [],
        },
        auditLog: {
          create: async ({ data }) => {
            adminAudited = data;
            return data;
          },
        },
        notificationFanout: { upsert: async () => ({}) },
      });
    const adminOut = await createAdmin(
      { authUser: { id: "super1" }, body: { name: "Ops Admin", phone: "01022223333", password: "Password!1" } },
      makeRes(),
      throwNext
    );
    assert.equal(adminAudited.action, "admin_created");
    assert.equal(adminOut.role, "admin");
    assert.equal(adminOut.phone, "01022223333");

    // updateUserStatus revokes refreshTokens and returns top-level status
    prisma.user.findUnique = async () => ({
      id: "stu1",
      name: "Mona",
      phone: "01159597297",
      roles: "student",
      status: "active",
      sessionVersion: 1,
      createdAt,
    });
    let revokedRefresh = false;
    prisma.$transaction = async (cb) =>
      cb({
        user: {
          updateMany: async () => ({ count: 1 }),
          findMany: async () => [],
          findUnique: async () => ({
            id: "stu1",
            name: "Mona",
            phone: "01159597297",
            roles: "student",
            status: "suspended",
            suspensionReason: "Policy breach",
            createdAt,
          }),
        },
        device: { updateMany: async () => ({ count: 1 }) },
        refreshToken: {
          updateMany: async () => {
            revokedRefresh = true;
            return { count: 1 };
          },
        },
        playbackSession: { updateMany: async () => ({ count: 0 }) },
        auditLog: { create: async () => ({}) },
        notificationFanout: { upsert: async () => ({}) },
      });
    const statusOut = await updateUserStatus(
      {
        authUser: { id: "super1", roles: "super_admin" },
        validatedParams: { userId: "stu1" },
        body: { status: "suspended", reason: "Policy breach" },
      },
      makeRes(),
      throwNext
    );
    assert.equal(revokedRefresh, true);
    assert.equal(statusOut.status, "suspended");
  } finally {
    [
      prisma.user.findMany,
      prisma.user.count,
      prisma.user.findFirst,
      prisma.user.findUnique,
      prisma.order.groupBy,
      prisma.$transaction,
    ] = originals;
  }
});
