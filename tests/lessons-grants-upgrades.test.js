import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import {
  createTeacherStudentGrant,
  lookupTeacherStudent,
  revokeTeacherStudentGrant,
} from "../src/modules/teacher-students/teacher-students.controller.js";
import { revokeAdminGrant } from "../src/modules/entitlement/entitlement.controller.js";
import {
  getCourseLessons,
  updateLessonStatus,
} from "../src/modules/lesson/lesson.controller.js";
import { updateProductLessons } from "../src/modules/product/product.controller.js";
import { localizePushNotification } from "../src/modules/notification/push-i18n.js";
import { entitlementSources } from "../src/utils/constant/enum.js";

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return payload;
  },
});

const nextThrow = (err) => {
  if (err) throw err;
};

test("lookupTeacherStudent returns name and track only with zero PII and 404 when missing", async () => {
  const originals = [prisma.teacherProfile.findFirst, prisma.user.findFirst];
  try {
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.user.findFirst = async ({ where }) => {
      if (where.phone === "+201099998888") {
        return {
          id: "stu-new",
          name: "Salma Khaled",
          track: { id: "trk-1", name: "First Secondary" },
        };
      }
      return null;
    };

    const res = makeRes();
    await lookupTeacherStudent(
      { authUser: { id: "tch1", roles: "teacher" }, validatedQuery: { phone: "+201099998888" } },
      res,
      nextThrow
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
      id: "stu-new",
      displayName: "Salma Khaled",
      track: { id: "trk-1", name: "First Secondary" },
    });
    assert.equal("phone" in res.body, false);
    assert.equal("email" in res.body, false);

    await assert.rejects(
      lookupTeacherStudent(
        { authUser: { id: "tch1", roles: "teacher" }, validatedQuery: { phone: "+201000000000" } },
        makeRes(),
        nextThrow
      ),
      (err) => err.code === "STUDENT_NOT_FOUND" && err.statusCode === 404
    );
  } finally {
    [prisma.teacherProfile.findFirst, prisma.user.findFirst] = originals;
  }
});

test("revokeTeacherStudentGrant enforces strict teacher ownership and source isolation", async () => {
  const oldTx = prisma.$transaction;
  let storedGrant = null;
  let deletedId = null;
  try {
    prisma.$transaction = async (cb) =>
      cb({
        teacherProfile: { findFirst: async () => ({ id: "tp1" }) },
        productAccess: {
          findFirst: async () => storedGrant,
          delete: async ({ where }) => {
            deletedId = where.id;
            return { id: where.id };
          },
        },
        auditLog: { create: async ({ data }) => data },
        notification: { createMany: async () => ({ count: 0 }) },
        notificationFanout: { upsert: async () => ({}) },
        user: { findMany: async () => [] },
      });

    // Missing grant -> 404
    storedGrant = null;
    await assert.rejects(
      revokeTeacherStudentGrant(
        { authUser: { id: "tch1" }, validatedParams: { studentId: "stu1", grantId: "g-missing" } },
        makeRes()
      ),
      (err) => err.code === "GRANT_NOT_FOUND" && err.statusCode === 404
    );

    // Admin complimentary grant -> 403 GRANT_REVOKE_FORBIDDEN
    storedGrant = {
      id: "g-admin",
      productId: "p1",
      source: entitlementSources.COMPLIMENTARY,
      confirmedBy: "admin1",
      product: { name: "Unit 1", course: { teacherId: "tch1" } },
    };
    await assert.rejects(
      revokeTeacherStudentGrant(
        { authUser: { id: "tch1" }, validatedParams: { studentId: "stu1", grantId: "g-admin" } },
        makeRes()
      ),
      (err) => err.code === "GRANT_REVOKE_FORBIDDEN" && err.statusCode === 403
    );

    // Paid access -> 403 GRANT_REVOKE_FORBIDDEN
    storedGrant = {
      id: "g-paid",
      productId: "p1",
      source: entitlementSources.PAID,
      confirmedBy: "tch1",
      product: { name: "Unit 1", course: { teacherId: "tch1" } },
    };
    await assert.rejects(
      revokeTeacherStudentGrant(
        { authUser: { id: "tch1" }, validatedParams: { studentId: "stu1", grantId: "g-paid" } },
        makeRes()
      ),
      (err) => err.code === "GRANT_REVOKE_FORBIDDEN" && err.statusCode === 403
    );

    // Another teacher's grant -> 403 GRANT_REVOKE_FORBIDDEN
    storedGrant = {
      id: "g-other-tch",
      productId: "p1",
      source: entitlementSources.TEACHER_GRANT,
      confirmedBy: "tch2",
      product: { name: "Unit 1", course: { teacherId: "tch2" } },
    };
    await assert.rejects(
      revokeTeacherStudentGrant(
        { authUser: { id: "tch1" }, validatedParams: { studentId: "stu1", grantId: "g-other-tch" } },
        makeRes()
      ),
      (err) => err.code === "GRANT_REVOKE_FORBIDDEN" && err.statusCode === 403
    );

    // Own teacher_grant -> 200 revoked
    storedGrant = {
      id: "g-own",
      productId: "p1",
      source: entitlementSources.TEACHER_GRANT,
      confirmedBy: "tch1",
      product: { name: "Unit 1", course: { teacherId: "tch1" } },
    };
    const res = makeRes();
    await revokeTeacherStudentGrant(
      { authUser: { id: "tch1" }, validatedParams: { studentId: "stu1", grantId: "g-own" } },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.revoked, true);
    assert.equal(deletedId, "g-own");
    const arabicPush = localizePushNotification({
      type: "access_revoked",
      title: "Complimentary access revoked",
      body: "Unit 1",
      locale: "ar",
    });
    assert.equal(arabicPush.title, "تم إلغاء صلاحية مجانية");
  } finally {
    prisma.$transaction = oldTx;
  }
});

test("revokeAdminGrant only revokes complimentary admin grants and blocks teacher grants and paid access", async () => {
  const oldTx = prisma.$transaction;
  let storedGrant = null;
  let deletedId = null;
  try {
    prisma.$transaction = async (cb) =>
      cb({
        productAccess: {
          findUnique: async () => storedGrant,
          delete: async ({ where }) => {
            deletedId = where.id;
            return { id: where.id };
          },
        },
        auditLog: { create: async ({ data }) => data },
        notification: { createMany: async () => ({ count: 0 }) },
        notificationFanout: { upsert: async () => ({}) },
        user: { findMany: async () => [] },
      });

    storedGrant = {
      id: "g-teacher",
      studentId: "stu1",
      productId: "p1",
      source: entitlementSources.TEACHER_GRANT,
      product: { name: "Unit 1" },
    };
    await assert.rejects(
      revokeAdminGrant({ authUser: { id: "super1" }, validatedParams: { grantId: "g-teacher" } }, makeRes()),
      (err) => err.code === "GRANT_REVOKE_FORBIDDEN" && err.statusCode === 403
    );

    storedGrant = {
      id: "g-paid",
      studentId: "stu1",
      productId: "p1",
      source: entitlementSources.PAID,
      product: { name: "Unit 1" },
    };
    await assert.rejects(
      revokeAdminGrant({ authUser: { id: "super1" }, validatedParams: { grantId: "g-paid" } }, makeRes()),
      (err) => err.code === "GRANT_REVOKE_FORBIDDEN" && err.statusCode === 403
    );

    storedGrant = {
      id: "g-admin",
      studentId: "stu1",
      productId: "p1",
      source: entitlementSources.COMPLIMENTARY,
      product: { name: "Unit 1" },
    };
    const res = makeRes();
    await revokeAdminGrant({ authUser: { id: "super1" }, validatedParams: { grantId: "g-admin" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(deletedId, "g-admin");
  } finally {
    prisma.$transaction = oldTx;
  }
});

test("createTeacherStudentGrant rejects archived single-lesson products with PRODUCT_NOT_PURCHASABLE", async () => {
  const oldTx = prisma.$transaction;
  try {
    prisma.$transaction = async (cb) =>
      cb({
        $queryRaw: async () => [],
        teacherProfile: { findFirst: async () => ({ id: "tp1" }) },
        user: { findFirst: async () => ({ id: "stu1", trackId: "trk1" }) },
        product: {
          findFirst: async () => ({
            id: "prd-archived",
            type: "lesson",
            name: "Archived lesson",
            course: { teacherId: "tch1", trackId: "trk1", subject: { name: "Math" } },
            lesson: { status: "archived" },
          }),
        },
        productAccess: { findUnique: async () => null },
      });

    await assert.rejects(
      createTeacherStudentGrant(
        {
          authUser: { id: "tch1" },
          validatedParams: { studentId: "stu1" },
          body: { productId: "prd-archived", reason: "Scholarship" },
        },
        makeRes()
      ),
      (err) => err.code === "PRODUCT_NOT_PURCHASABLE" && err.statusCode === 409
    );
  } finally {
    prisma.$transaction = oldTx;
  }
});

test("getCourseLessons attaches single-lesson product prices and updateLessonStatus deactivates product on archive", async () => {
  const originals = [
    prisma.teacherProfile.findFirst,
    prisma.course.findFirst,
    prisma.lesson.findMany,
    prisma.lesson.count,
    prisma.lesson.findUnique,
    prisma.product.findMany,
    prisma.productAccess.findMany,
    prisma.$transaction,
  ];
  const productUpdates = [];
  try {
    const now = new Date();
    const future = new Date(Date.now() + 86400_000);
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.course.findFirst = async () => ({ id: "c1", teacherId: "tch1" });
    prisma.lesson.findMany = async () => [
      {
        id: "l1",
        courseId: "c1",
        title: "Paid lesson",
        description: "",
        type: "recorded",
        isFree: false,
        status: "published",
        availableFrom: now,
        availableUntil: future,
        video: { publicId: "v1", status: "ready" },
        attachments: [],
      },
    ];
    prisma.lesson.count = async () => 1;
    prisma.product.findMany = async () => [{ lessonId: "l1", price: 185 }];
    prisma.productAccess.findMany = async () => [];

    const listRes = makeRes();
    await getCourseLessons(
      {
        authUser: { id: "tch1", _id: "tch1", roles: "teacher" },
        validatedParams: { courseId: "c1" },
        validatedQuery: { page: 1, limit: 20 },
      },
      listRes,
      nextThrow
    );
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.items[0].price, 185);

    const existingLesson = {
      id: "l1",
      courseId: "c1",
      title: "Paid lesson",
      description: "",
      type: "recorded",
      isFree: false,
      status: "published",
      availableFrom: now,
      availableUntil: future,
      video: { publicId: "v1", status: "ready", duration: 600 },
      course: { teacherId: "tch1", trackId: "trk1", subject: { name: "Math" } },
      attachments: [],
      updatedAt: now,
    };
    prisma.lesson.findUnique = async () => existingLesson;
    prisma.$transaction = async (cb) =>
      cb({
        lesson: {
          findUnique: async () => existingLesson,
          update: async ({ data }) => ({
            ...existingLesson,
            status: data.status,
            updatedAt: now,
          }),
        },
        product: {
          updateMany: async (args) => {
            productUpdates.push(args);
            return { count: 1 };
          },
        },
        productAccess: { findMany: async () => [] },
        course: { findUnique: async () => null },
        user: { findMany: async () => [] },
        notification: { createMany: async () => ({ count: 0 }) },
        notificationFanout: { upsert: async () => ({}) },
      });

    const archiveRes = makeRes();
    await updateLessonStatus(
      {
        authUser: { id: "tch1", _id: "tch1", roles: "teacher" },
        validatedParams: { lessonId: "l1" },
        body: { status: "archived" },
      },
      archiveRes,
      nextThrow
    );
    assert.equal(archiveRes.statusCode, 200);
    assert.equal(archiveRes.body.data.status, "archived");
    assert.equal(productUpdates.length, 1);
    assert.equal(productUpdates[0].data.isActive, false);
  } finally {
    [
      prisma.teacherProfile.findFirst,
      prisma.course.findFirst,
      prisma.lesson.findMany,
      prisma.lesson.count,
      prisma.lesson.findUnique,
      prisma.product.findMany,
      prisma.productAccess.findMany,
      prisma.$transaction,
    ] = originals;
  }
});

test("updateProductLessons blocks adding free or archived lessons to a bundle", async () => {
  const originals = [
    prisma.product.findUnique,
    prisma.teacherProfile.findFirst,
    prisma.course.findFirst,
    prisma.$transaction,
  ];
  let mockLessons = [];
  try {
    prisma.product.findUnique = async () => ({ id: "pkg-1", courseId: "c1", type: "package" });
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.course.findFirst = async () => ({ id: "c1", teacherId: "tch1" });
    prisma.$transaction = async (cb) =>
      cb({
        $queryRaw: async () => [],
        product: {
          findUnique: async () => ({
            id: "pkg-1",
            courseId: "c1",
            type: "package",
            announcedLessonCount: 4,
            lessonLinks: [],
          }),
        },
        lesson: { findMany: async () => mockLessons },
      });

    mockLessons = [{ id: "l-free", isFree: true, status: "published" }];
    await assert.rejects(
      updateProductLessons(
        {
          authUser: { id: "tch1" },
          validatedParams: { productId: "pkg-1" },
          body: { lessonIds: ["l-free"] },
        },
        makeRes(),
        nextThrow
      ),
      (err) => err.code === "VALIDATION_ERROR" && err.statusCode === 400
    );

    mockLessons = [{ id: "l-arch", isFree: false, status: "archived" }];
    await assert.rejects(
      updateProductLessons(
        {
          authUser: { id: "tch1" },
          validatedParams: { productId: "pkg-1" },
          body: { lessonIds: ["l-arch"] },
        },
        makeRes(),
        nextThrow
      ),
      (err) => err.code === "VALIDATION_ERROR" && err.statusCode === 400
    );
  } finally {
    [
      prisma.product.findUnique,
      prisma.teacherProfile.findFirst,
      prisma.course.findFirst,
      prisma.$transaction,
    ] = originals;
  }
});
