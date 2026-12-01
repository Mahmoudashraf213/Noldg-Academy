import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { generateToken } from "../src/utils/token.js";
import { getMyCourses } from "../src/modules/course/course.controller.js";
import { getMyCoursesSchema } from "../src/modules/course/course.validation.js";
import { resolveLessonUpload } from "../src/modules/lesson/lesson-upload.utils.js";
import {
  getCourseLessons,
  getTeacherLessonById,
  updateLesson,
} from "../src/modules/lesson/lesson.controller.js";
import {
  createProduct,
  getMyProducts,
  updatePlatformCommission,
  updateProduct,
} from "../src/modules/product/product.controller.js";
import {
  createProductSchema,
  updateProductSchema,
} from "../src/modules/product/product.validation.js";

process.env.SECRET_KEY = process.env.SECRET_KEY || "unit-test-secret-key-at-least-32-bytes-long";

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

test("courses/my supports q search filter and includes status: active", async () => {
  assert.equal(getMyCoursesSchema.validate({ page: 1, pageSize: 10, q: "Math" }).error, undefined);
  const originals = [
    prisma.teacherProfile.findUnique,
    prisma.course.upsert,
    prisma.course.findMany,
    prisma.course.count,
  ];
  let capturedWhere;
  try {
    prisma.teacherProfile.findUnique = async () => ({
      userId: "t1",
      offerings: [{ trackId: "tr1", subjectId: "sub1" }],
    });
    prisma.course.upsert = async () => ({});
    prisma.course.findMany = async ({ where }) => {
      capturedWhere = where;
      return [
        {
          id: "c1",
          teacherId: "t1",
          track: { id: "tr1", name: "1st Sec", system: "general", stage: "secondary", grade: 1, isActive: true },
          subject: { id: "sub1", name: "Math", isActive: true },
          _count: { lessons: 3, products: 1 },
        },
      ];
    };
    prisma.course.count = async () => 1;
    const out = await getMyCourses(
      { authUser: { id: "t1" }, validatedQuery: { page: 1, pageSize: 10, q: "Math" } },
      makeRes(),
      throwNext
    );
    assert.ok(capturedWhere.AND);
    assert.equal(out.items[0].status, "active");
    assert.equal(out.items[0].lessonCount, 3);
    assert.equal(out.items[0].packageCount, 1);
  } finally {
    [
      prisma.teacherProfile.findUnique,
      prisma.course.upsert,
      prisma.course.findMany,
      prisma.course.count,
    ] = originals;
  }
});

test("resolveLessonUpload maps expired tokens to UPLOAD_EXPIRED and scope mismatch to UPLOAD_REJECTED", async () => {
  const expiredToken = generateToken({
    payload: { tokenType: "lesson_upload", teacherId: "t1", courseId: "c1", kind: "video", name: "a.mp4", publicId: "p1" },
    expiresIn: "-10s",
  });
  await assert.rejects(
    resolveLessonUpload(expiredToken, { teacherId: "t1", courseId: "c1", kind: "video" }),
    (err) => err.statusCode === 400 && err.code === "UPLOAD_EXPIRED"
  );

  const foreignToken = generateToken({
    payload: { tokenType: "lesson_upload", teacherId: "t2", courseId: "c1", kind: "video", name: "a.mp4", publicId: "p1" },
    expiresIn: "1h",
  });
  await assert.rejects(
    resolveLessonUpload(foreignToken, { teacherId: "t1", courseId: "c1", kind: "video" }),
    (err) => err.statusCode === 400 && err.code === "UPLOAD_REJECTED"
  );
});

test("teacher lesson detail/list expose startLocked, minimumAllowedEnd, attachment ids, and package-scoped shorten guard", async () => {
  const originals = [
    prisma.teacherProfile.findFirst,
    prisma.course.findFirst,
    prisma.lesson.findUnique,
    prisma.lesson.findMany,
    prisma.lesson.count,
    prisma.productAccess.findMany,
    prisma.$transaction,
  ];
  const past = new Date(Date.now() - 3600_000);
  const future = new Date(Date.now() + 86400_000);
  const shorterFuture = new Date(Date.now() + 3600_000);
  const lessonRow = {
    id: "l1",
    courseId: "c1",
    title: "Lesson 1",
    description: "Desc",
    type: "recorded",
    status: "published",
    isFree: false,
    availableFrom: past,
    availableUntil: future,
    video: { publicId: "vid1", format: "mp4", duration: 120 },
    attachments: [{ publicId: "noldg/att1.pdf", name: "notes.pdf", format: "pdf" }],
  };
  try {
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.course.findFirst = async () => ({ id: "c1" });
    prisma.lesson.findUnique = async () => lessonRow;
    prisma.lesson.findMany = async () => [lessonRow];
    prisma.lesson.count = async () => 1;
    prisma.productAccess.findMany = async () => [
      { product: { type: "package", lessonId: null, lessonLinks: [{ lessonId: "l1" }] } },
    ];

    const detail = await getTeacherLessonById(
      { authUser: { id: "t1", _id: "t1" }, validatedParams: { lessonId: "l1" } },
      makeRes(),
      throwNext
    );
    assert.equal(detail.data.startLocked, true);
    assert.equal(detail.data.minimumAllowedEnd, future.toISOString());
    assert.ok(detail.data.attachments[0].id);

    const list = await getCourseLessons(
      { authUser: { id: "t1", _id: "t1" }, validatedParams: { courseId: "c1" }, validatedQuery: { page: 1, pageSize: 10 } },
      makeRes(),
      throwNext
    );
    assert.equal(list.items[0].startLocked, true);
    assert.equal(list.items[0].minimumAllowedEnd, future.toISOString());
    assert.equal(list.total, 1);

    // Shortening an owned lesson checks lessonLinks on packages and throws WINDOW_SHORTEN_FORBIDDEN
    let shortenWhere;
    prisma.$transaction = async (cb) =>
      cb({
        lesson: { findUnique: async () => lessonRow },
        productAccess: {
          findFirst: async ({ where }) => {
            shortenWhere = where;
            return { id: "pa1" };
          },
        },
      });
    await assert.rejects(
      updateLesson(
        {
          authUser: { id: "t1", _id: "t1" },
          validatedParams: { lessonId: "l1" },
          body: { availableFrom: past.toISOString(), availableUntil: shorterFuture.toISOString() },
        },
        makeRes(),
        throwNext
      ),
      (err) => err.statusCode === 409 && err.code === "WINDOW_SHORTEN_FORBIDDEN"
    );
    assert.equal(shortenWhere.product.is.OR[1].lessonLinks.some.lessonId, "l1");
  } finally {
    [
      prisma.teacherProfile.findFirst,
      prisma.course.findFirst,
      prisma.lesson.findUnique,
      prisma.lesson.findMany,
      prisma.lesson.count,
      prisma.productAccess.findMany,
      prisma.$transaction,
    ] = originals;
  }
});

test("products support package lessonIds on create/update/list, allow pricing draft paid lessons, reject free lessons, and audit commission updates", async () => {
  const courseId = "1234567890abcdef12345678";
  const l1 = "1234567890abcdef12345671";
  const l2 = "1234567890abcdef12345672";

  assert.equal(
    createProductSchema.validate({
      courseId,
      type: "package",
      name: "Month 1",
      price: 300,
      announcedLessonCount: 4,
      lessonIds: [l1, l2],
    }).error,
    undefined
  );
  assert.equal(updateProductSchema.validate({ lessonIds: [l1] }).error, undefined);

  const originals = [
    prisma.teacherProfile.findFirst,
    prisma.course.findFirst,
    prisma.course.findMany,
    prisma.course.findUnique,
    prisma.lesson.findFirst,
    prisma.lesson.count,
    prisma.product.findFirst,
    prisma.product.findUnique,
    prisma.product.findMany,
    prisma.platformSettings.upsert,
    prisma.teacherProfile.findUnique,
    prisma.$transaction,
  ];
  try {
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.course.findFirst = async () => ({ id: courseId });
    prisma.course.findMany = async () => [{ id: courseId }];
    prisma.course.findUnique = async () => ({ teacherId: "t1" });
    prisma.platformSettings.upsert = async () => ({ commissionPercentage: 20 });
    prisma.teacherProfile.findUnique = async () => ({ commissionPercentage: 20 });
    prisma.lesson.count = async () => 0;

    // Free lesson cannot be turned into a paid lesson product
    prisma.lesson.findFirst = async () => ({ id: l1, title: "Free", isFree: true, status: "published" });
    await assert.rejects(
      createProduct(
        { authUser: { id: "t1" }, body: { courseId, type: "lesson", lessonId: l1, price: 50 } },
        makeRes(),
        throwNext
      ),
      (err) => err.statusCode === 400 && err.code === "VALIDATION_ERROR"
    );

    // Draft paid lesson CAN be priced (isPurchasable stays false until published)
    prisma.lesson.findFirst = async () => ({ id: l1, title: "Draft Paid", isFree: false, status: "draft" });
    prisma.product.findFirst = async () => null;
    prisma.$transaction = async (cb) =>
      cb({
        course: { findUnique: async () => ({ trackId: "tr1" }) },
        user: { findMany: async () => [] },
        product: {
          create: async ({ data }) => ({ id: "p_draft", ...data, isActive: true, announcedLessonCount: 1 }),
          findMany: async () => [],
        },
        productAccess: { findMany: async () => [] },
        notificationFanout: { upsert: async () => ({}) },
      });
    const draftProductOut = await createProduct(
      { authUser: { id: "t1" }, body: { courseId, type: "lesson", lessonId: l1, price: 100 } },
      makeRes(),
      throwNext
    );
    assert.equal(draftProductOut.data.product.price, 100);
    assert.equal("commissionPercentage" in draftProductOut.data.pricing, false);

    // Package create with lessonIds syncs and returns lessonIds
    prisma.product.findFirst = async () => null;
    prisma.$transaction = async (cb) =>
      cb({
        course: { findUnique: async () => ({ trackId: "tr1" }) },
        user: { findMany: async () => [] },
        product: {
          create: async ({ data }) => ({ id: "pkg1", ...data, isActive: true }),
          findMany: async () => [],
        },
        lesson: { findMany: async () => [{ id: l1 }, { id: l2 }] },
        productAccess: { findFirst: async () => null, findMany: async () => [] },
        productLesson: {
          createMany: async () => ({ count: 2 }),
          findMany: async () => [{ lessonId: l1 }, { lessonId: l2 }],
        },
        notificationFanout: { upsert: async () => ({}) },
      });
    const pkgOut = await createProduct(
      {
        authUser: { id: "t1" },
        body: { courseId, type: "package", name: "Month 1", price: 300, announcedLessonCount: 4, lessonIds: [l1, l2] },
      },
      makeRes(),
      throwNext
    );
    assert.deepEqual(pkgOut.data.product.lessonIds, [l1, l2]);

    // updateProduct locks removal after sale
    prisma.product.findUnique = async () => ({ id: "pkg1", courseId, type: "package", announcedLessonCount: 4 });
    prisma.$transaction = async (cb) =>
      cb({
        $queryRaw: async () => [],
        product: {
          findUnique: async () => ({
            id: "pkg1",
            courseId,
            type: "package",
            announcedLessonCount: 4,
            lessonLinks: [{ lessonId: l1 }, { lessonId: l2 }],
          }),
        },
        lesson: { findMany: async () => [{ id: l1 }] },
        productAccess: { findFirst: async () => ({ id: "sold1" }) },
      });
    await assert.rejects(
      updateProduct(
        { authUser: { id: "t1" }, validatedParams: { productId: "pkg1" }, body: { lessonIds: [l1] } },
        makeRes(),
        throwNext
      ),
      (err) => err.statusCode === 409 && err.code === "PRODUCT_LESSON_LOCKED"
    );

    // getMyProducts exposes lessonIds
    prisma.product.findMany = async () => [
      {
        id: "pkg1",
        courseId,
        type: "package",
        name: "Month 1",
        price: 300,
        announcedLessonCount: 4,
        isActive: true,
        lessonLinks: [{ lessonId: l1 }],
        course: {
          id: courseId,
          track: { id: "tr1", system: "general", stage: "secondary", grade: 1, name: "1st Sec" },
          subject: { id: "sub1", name: "Math" },
        },
      },
    ];
    const myProds = await getMyProducts({ authUser: { id: "t1" } }, makeRes(), throwNext);
    assert.deepEqual(myProds.data[0].product.lessonIds, [l1]);

    // updatePlatformCommission records AuditLog
    let commAudit;
    prisma.$transaction = async (cb) =>
      cb({
        platformSettings: {
          upsert: async () => ({ id: "platform", commissionPercentage: 18, updatedAt: new Date() }),
        },
        teacherProfile: { findMany: async () => [] },
        auditLog: {
          create: async ({ data }) => {
            commAudit = data;
            return data;
          },
        },
        user: { findMany: async () => [] },
        notificationFanout: { upsert: async () => ({}) },
      });
    await updatePlatformCommission(
      { authUser: { id: "super1" }, body: { commissionPercentage: 18 } },
      makeRes()
    );
    assert.equal(commAudit.action, "platform_commission_updated");
  } finally {
    [
      prisma.teacherProfile.findFirst,
      prisma.course.findFirst,
      prisma.course.findMany,
      prisma.course.findUnique,
      prisma.lesson.findFirst,
      prisma.lesson.count,
      prisma.product.findFirst,
      prisma.product.findUnique,
      prisma.product.findMany,
      prisma.platformSettings.upsert,
      prisma.teacherProfile.findUnique,
      prisma.$transaction,
    ] = originals;
  }
});
