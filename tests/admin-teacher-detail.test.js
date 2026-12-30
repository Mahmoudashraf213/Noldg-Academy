import test from "node:test";
import assert from "node:assert/strict";
import { prisma, User } from "../db/index.js";
import { getAdminTeacherById } from "../src/modules/user/user.controller.js";

function createMockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.body = payload;
    return res;
  };
  return res;
}

test("getAdminTeacherById returns full teacher account detail, avatarUrl, courses, and stats", async (t) => {
  const origFindFirst = User.findFirst;
  const origCourses = prisma.course.findMany;
  const origAccess = prisma.productAccess.findMany;
  const origRating = prisma.teacherRating.aggregate;
  const origOrders = prisma.order.groupBy;
  t.after(() => {
    User.findFirst = origFindFirst;
    prisma.course.findMany = origCourses;
    prisma.productAccess.findMany = origAccess;
    prisma.teacherRating.aggregate = origRating;
    prisma.order.groupBy = origOrders;
  });

  User.findFirst = async () => ({
    id: "507f1f77bcf86cd799439011",
    name: "أ. أحمد شحاتة",
    phone: "+201159597298",
    profileImage: null,
    status: "active",
    suspensionReason: null,
    createdAt: new Date("2026-10-01T10:00:00.000Z"),
    teacherProfile: {
      id: "507f1f77bcf86cd799439022",
      bio: "مدرس دراسات اجتماعية وتاريخ",
      profileImage: { url: "https://res.cloudinary.com/demo/image/upload/v1/t.jpg" },
      approvalStatus: "approved",
      rejectionReason: null,
      reviewedAt: new Date("2026-10-02T10:00:00.000Z"),
      inquiriesAvailable: true,
    },
  });
  prisma.course.findMany = async () => [
    {
      id: "507f1f77bcf86cd799439033",
      subject: { name: "الدراسات الاجتماعية" },
      track: { name: "الأول الإعدادي - عام" },
      _count: { lessons: 5 },
    },
  ];
  prisma.productAccess.findMany = async () => [{ studentId: "s1" }, { studentId: "s2" }];
  prisma.teacherRating.aggregate = async () => ({ _avg: { stars: 4.76 }, _count: { _all: 4 } });
  prisma.order.groupBy = async () => [
    { status: "approved", _count: { _all: 3 } },
    { status: "pending_payment", _count: { _all: 1 } },
  ];

  const req = { validatedParams: { teacherId: "507f1f77bcf86cd799439011" } };
  const res = createMockRes();
  let nextErr = null;
  await getAdminTeacherById(req, res, (err) => {
    nextErr = err;
  });

  assert.equal(nextErr, null);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.name, "أ. أحمد شحاتة");
  assert.ok(res.body.avatarUrl.includes("f_auto,q_auto"));
  assert.equal(res.body.courses.length, 1);
  assert.equal(res.body.stats.publishedLessonsCount, 5);
  assert.equal(res.body.stats.studentsCount, 2);
  assert.equal(res.body.stats.completedOrdersCount, 3);
  assert.equal(res.body.stats.pendingOrdersCount, 1);
  assert.equal(res.body.stats.ratingAverage, 4.8);
  assert.equal(res.body.stats.ratingCount, 4);
});

test("getAdminTeacherById forwards 404 NOT_FOUND when teacher does not exist", async (t) => {
  const origFindFirst = User.findFirst;
  const origCourses = prisma.course.findMany;
  const origAccess = prisma.productAccess.findMany;
  const origRating = prisma.teacherRating.aggregate;
  const origOrders = prisma.order.groupBy;
  t.after(() => {
    User.findFirst = origFindFirst;
    prisma.course.findMany = origCourses;
    prisma.productAccess.findMany = origAccess;
    prisma.teacherRating.aggregate = origRating;
    prisma.order.groupBy = origOrders;
  });

  User.findFirst = async () => null;
  prisma.course.findMany = async () => [];
  prisma.productAccess.findMany = async () => [];
  prisma.teacherRating.aggregate = async () => ({ _avg: { stars: null }, _count: { _all: 0 } });
  prisma.order.groupBy = async () => [];

  const req = { validatedParams: { teacherId: "507f1f77bcf86cd799439099" } };
  const res = createMockRes();
  let nextErr = null;
  await getAdminTeacherById(req, res, (err) => {
    nextErr = err;
  });

  assert.equal(nextErr?.statusCode, 404);
  assert.equal(nextErr?.code, "NOT_FOUND");
});
