import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { getSettings } from "../src/modules/settings/settings.controller.js";
import {
  createManualAdminOrder,
  createOrder,
  formatTargetOrder,
  getAdminOrders,
} from "../src/modules/order/order.controller.js";
import {
  approveAdminOrder,
  rejectAdminOrder,
} from "../src/modules/order-approval/order-approval.controller.js";
import {
  getMyLessons,
  savePlaybackHeartbeat,
} from "../src/modules/learning/learning.controller.js";
import {
  assertLessonPlaybackAccess,
  getActivePlaybackSession,
} from "../src/modules/learning/learning.utils.js";
import {
  createTeacherStudentGrant,
  getTeacherStudentDetail,
  listTeacherStudentGrants,
  listTeacherStudents,
} from "../src/modules/teacher-students/teacher-students.controller.js";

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

test("public settings exposes orderExpiryHours and supportWhatsappNumber without commission", async () => {
  const oldUpsert = prisma.platformSettings.upsert;
  try {
    prisma.platformSettings.upsert = async () => ({
      platformName: "Noldg Academy",
      supportEmail: "",
      supportPhone: "+201001234567",
      socialLinks: {},
      paymentInstructions: "Transfer via InstaPay",
      orderExpiryHours: 48,
    });
    const res = makeRes();
    await getSettings({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.orderExpiryHours, 48);
    assert.equal(res.body.data.supportWhatsappNumber, "+201001234567");
    assert.equal(res.body.data.commissionPercentage, undefined);
  } finally {
    prisma.platformSettings.upsert = oldUpsert;
  }
});

test("admin order queue supports closed, q, date-range, and expiringSoon filters in target contract shape", async () => {
  const oldFindMany = prisma.order.findMany;
  const oldCount = prisma.order.count;
  const capturedWheres = [];
  const createdAt = new Date("2026-12-01T10:00:00.000Z");
  const expiresAt = new Date(Date.now() + 4 * 3600 * 1000);
  const expiredAt = new Date(Date.now() - 60 * 1000);
  try {
    prisma.order.findMany = async ({ where }) => {
      capturedWheres.push(where);
      return [
        {
          id: "ord1",
          referenceNumber: "ORD-2026-000001",
          studentId: "stu1",
          teacherId: "tch1",
          productId: "prd1",
          productName: "Physics Unit 1",
          productType: "package",
          status: "pending_review",
          fullPrice: 400,
          salePrice: 300,
          announcedLessonCount: 4,
          remainingLessonCount: 3,
          commissionPercentage: 20,
          platformAmount: 60,
          teacherAmount: 240,
          expiresAt,
          createdAt,
          student: { id: "stu1", name: "Mona", phone: "01011112222" },
          teacher: { id: "tch1", name: "Mr. Ahmed" },
          payment: { status: "submitted", method: "wallet", notes: "01011112222", createdAt },
          approval: null,
        },
        {
          id: "ord2",
          referenceNumber: "ORD-2026-000002",
          studentId: "stu1",
          teacherId: "tch1",
          productId: "prd1",
          productName: "Physics Unit 2",
          productType: "lesson",
          status: "pending_review",
          fullPrice: 200,
          salePrice: 200,
          announcedLessonCount: 1,
          remainingLessonCount: 1,
          commissionPercentage: 20,
          platformAmount: 40,
          teacherAmount: 160,
          expiresAt: expiredAt,
          createdAt,
          student: { id: "stu1", name: "Mona", phone: "01011112222" },
          teacher: { id: "tch1", name: "Mr. Ahmed" },
          payment: { status: "submitted", method: "wallet", notes: "01011112222", createdAt },
          approval: null,
        },
      ];
    };
    prisma.order.count = async () => 2;

    const res1 = makeRes();
    await getAdminOrders(
      {
        authUser: { id: "adm1", roles: "admin" },
        validatedQuery: {
          page: 1,
          limit: 20,
          pageSize: 10,
          status: "closed",
          q: "ORD-2026",
          from: new Date("2026-11-01T00:00:00.000Z"),
          to: new Date("2026-12-31T23:59:59.000Z"),
          expiringSoon: true,
        },
      },
      res1
    );

    assert.ok(Array.isArray(capturedWheres[0].AND));
    assert.deepEqual(capturedWheres[0].AND[0].OR[0], { status: { in: ["expired", "cancelled"] } });
    assert.deepEqual(capturedWheres[0].AND[0].OR[1].status, { in: ["pending_payment", "pending_review"] });
    assert.ok(capturedWheres[0].AND[0].OR[1].expiresAt.lte instanceof Date);
    assert.ok(Array.isArray(capturedWheres[0].OR));
    assert.ok(capturedWheres[0].expiresAt.gt instanceof Date);
    assert.ok(capturedWheres[0].expiresAt.lte instanceof Date);
    assert.equal(res1.body.items[0].orderNumber, "ORD-2026-000001");
    assert.equal(res1.body.items[0].status, "awaiting_payment");
    assert.equal(res1.body.items[1].status, "expired");
    assert.equal(res1.body.items[0].paymentMethod, "wallet");
    assert.equal(res1.body.items[0].senderRef, "01011112222");
    assert.equal(res1.body.items[0].teacher.name, "Mr. Ahmed");
    assert.equal(res1.body.items[0].commissionPercentage, undefined);
    assert.equal(res1.body.items[0].platformAmount, undefined);
    assert.ok(res1.body.serverNow instanceof Date);

    const res2 = makeRes();
    await getAdminOrders(
      {
        authUser: { id: "adm1", roles: "admin" },
        validatedQuery: { page: 1, limit: 20, pageSize: 10, status: "awaiting_payment" },
      },
      res2
    );
    assert.deepEqual(capturedWheres[1].status, { in: ["pending_payment", "pending_review"] });
    assert.equal(capturedWheres[1].AND[0].OR[0].expiresAt, null);
    assert.ok(capturedWheres[1].AND[0].OR[1].expiresAt.gt instanceof Date);
  } finally {
    prisma.order.findMany = oldFindMany;
    prisma.order.count = oldCount;
  }
});

test("createOrder emits standard error codes TOO_MANY_OPEN_ORDERS and ORDER_ALREADY_OPEN with orderId", async () => {
  const oldTx = prisma.$transaction;
  const oldFind = prisma.order.findUnique;
  const product = {
    id: "prd1",
    courseId: "crs1",
    lessonId: "lsn1",
    type: "lesson",
    name: "Lesson 1",
    price: 150,
    isActive: true,
    course: {
      teacherId: "tch1",
      trackId: "trk1",
      teacher: {
        id: "tch1",
        name: "Teacher",
        roles: "teacher",
        status: "active",
        teacherProfile: { approvalStatus: "approved" },
      },
    },
  };
  let openCount = 3;
  let existingOrder = null;
  let expiredSweptIds = [];
  let rejectedPaymentOrderIds = [];
  try {
    prisma.order.findUnique = async () => null;
    prisma.$transaction = async (cb) =>
      cb({
        $queryRaw: async () => [],
        order: {
          findUnique: async () => null,
          findMany: async () => [{ id: "ord-overdue-1" }],
          updateMany: async ({ where }) => {
            expiredSweptIds = where.id.in;
            return { count: 1 };
          },
          count: async () => openCount,
          findFirst: async () => existingOrder,
        },
        payment: {
          updateMany: async ({ where }) => {
            rejectedPaymentOrderIds = where.orderId.in;
            return { count: 1 };
          },
        },
        product: { findFirst: async () => product },
        lesson: {
          findFirst: async ({ select }) =>
            select?.availableUntil
              ? { availableUntil: new Date(Date.now() + 86400000) }
              : { id: "lsn1", isFree: false },
        },
        course: { findUnique: async () => ({ teacherId: "tch1" }) },
        platformSettings: {
          upsert: async () => ({ commissionPercentage: 20, orderExpiryHours: 48, maxOpenOrdersPerStudent: 3 }),
        },
        teacherProfile: { findUnique: async () => null },
        user: { findFirst: async () => ({ id: "stu1", name: "Mona", phone: "0101", trackId: "trk1" }) },
        productAccess: { findUnique: async () => null },
      });

    const req = {
      authUser: { id: "stu1", roles: "student" },
      validatedHeaders: { "idempotency-key": "k1" },
      body: { productId: "prd1", paymentMethod: "instapay", senderRef: "0101" },
    };

    await assert.rejects(createOrder(req, makeRes(), nextThrow), (err) => err.code === "TOO_MANY_OPEN_ORDERS" && err.statusCode === 409);
    assert.deepEqual(expiredSweptIds, ["ord-overdue-1"]);
    assert.deepEqual(rejectedPaymentOrderIds, ["ord-overdue-1"]);

    openCount = 0;
    existingOrder = { id: "ord-existing" };
    await assert.rejects(
      createOrder(req, makeRes(), nextThrow),
      (err) => err.code === "ORDER_ALREADY_OPEN" && err.statusCode === 409 && err.details?.orderId === "ord-existing"
    );
  } finally {
    prisma.$transaction = oldTx;
    prisma.order.findUnique = oldFind;
  }
});

test("admin manual order creates completed cash order, records audit entityType, and returns target shape", async () => {
  const oldTx = prisma.$transaction;
  const oldFind = prisma.order.findUnique;
  const auditLogs = [];
  const product = {
    id: "prd1",
    courseId: "crs1",
    lessonId: "lsn1",
    type: "lesson",
    name: "Lesson 1",
    price: 200,
    isActive: true,
    course: {
      teacherId: "tch1",
      trackId: "trk1",
      teacher: {
        id: "tch1",
        name: "Teacher",
        roles: "teacher",
        status: "active",
        teacherProfile: { approvalStatus: "approved" },
      },
    },
  };
  try {
    prisma.order.findUnique = async () => null;
    prisma.$transaction = async (cb) =>
      cb({
        $queryRaw: async (strings) => (strings.join("").includes("nextval") ? [{ value: 9n }] : []),
        order: {
          findUnique: async () => null,
          findFirst: async () => null,
          create: async ({ data }) => ({ id: "ord-man", createdAt: new Date(), ...data }),
        },
        product: { findFirst: async () => product },
        lesson: {
          findFirst: async ({ select }) =>
            select?.availableUntil
              ? { availableUntil: new Date(Date.now() + 86400000) }
              : { id: "lsn1", isFree: false },
        },
        course: { findUnique: async () => ({ teacherId: "tch1" }) },
        platformSettings: {
          upsert: async () => ({ commissionPercentage: 20, orderExpiryHours: 48, maxOpenOrdersPerStudent: 3 }),
        },
        teacherProfile: { findUnique: async () => null },
        user: {
          findFirst: async () => ({ id: "stu1", name: "Mona", phone: "0101", trackId: "trk1" }),
          findMany: async () => [],
        },
        productAccess: {
          findUnique: async () => null,
          upsert: async () => ({ id: "pa1" }),
        },
        payment: { create: async ({ data }) => ({ id: "pay1", createdAt: new Date(), ...data }) },
        orderApproval: { create: async ({ data }) => ({ id: "app1", ...data }) },
        ledgerEntry: { create: async ({ data }) => ({ id: "led1", ...data }) },
        auditLog: { create: async ({ data }) => { auditLogs.push(data); return data; } },
      });

    const res = makeRes();
    await createManualAdminOrder(
      {
        authUser: { id: "adm1", roles: "admin" },
        validatedHeaders: { "idempotency-key": "manual-key-1" },
        body: { studentId: "stu1", productId: "prd1", paymentMethod: "cash", senderRef: "Receipt #5" },
      },
      res,
      nextThrow
    );
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.status, "completed");
    assert.equal(res.body.paymentMethod, "cash");
    assert.equal(res.body.senderRef, "Receipt #5");
    assert.equal(res.body.expiresAt, null);
    assert.equal(res.body.student.name, "Mona");
    assert.equal(auditLogs[0].entityType, "order");
    assert.equal(res.body.platformAmount, undefined);
  } finally {
    prisma.$transaction = oldTx;
    prisma.order.findUnique = oldFind;
  }
});

test("admin order approve/reject emit ORDER_ALREADY_PROCESSED and ORDER_EXPIRED codes", async () => {
  const oldTx = prisma.$transaction;
  let storedOrder;
  try {
    prisma.$transaction = async (cb) =>
      cb({
        order: { findUnique: async () => storedOrder },
      });

    storedOrder = { id: "ord1", status: "approved", expiresAt: null, payment: { status: "confirmed" } };
    await assert.rejects(
      approveAdminOrder({ authUser: { id: "adm1", roles: "admin" }, validatedParams: { orderId: "ord1" }, body: {} }, makeRes()),
      (err) => err.code === "ORDER_ALREADY_PROCESSED" && err.statusCode === 409
    );

    storedOrder = {
      id: "ord2",
      status: "pending_review",
      expiresAt: new Date(Date.now() - 60000),
      payment: { status: "submitted" },
    };
    await assert.rejects(
      rejectAdminOrder({ authUser: { id: "adm1", roles: "admin" }, validatedParams: { orderId: "ord2" }, body: { reason: "Late" } }, makeRes()),
      (err) => err.code === "ORDER_EXPIRED" && err.statusCode === 409
    );
  } finally {
    prisma.$transaction = oldTx;
  }
});

test("student lessons include teacher, course, prerequisiteLessonId, serverNow and heartbeat supports idempotent retry & rate guard", async () => {
  const oldTx = prisma.$transaction;
  const oldUser = prisma.user.findUnique;
  const oldLessonMany = prisma.lesson.findMany;
  const oldLessonCount = prisma.lesson.count;
  const now = new Date();
  const lesson = {
    id: "lsn1",
    courseId: "crs1",
    title: "Kinematics",
    description: "Motion",
    type: "recorded",
    status: "published",
    isFree: true,
    prerequisiteLessonId: "lsn0",
    availableFrom: new Date(now.getTime() - 3600000),
    availableUntil: new Date(now.getTime() + 3600000),
    video: { publicId: "priv-vid", duration: 100 },
    attachments: [{ name: "sheet.pdf", publicId: "priv-att", format: "pdf", sizeBytes: 4096 }],
    progress: [{ videoPublicId: "priv-vid", durationSeconds: 100, watchedSeconds: 80, lastPosition: 80 }],
    course: {
      id: "crs1",
      teacherId: "tch1",
      teacher: { id: "tch1", name: "Dr. Tarek" },
      subject: { id: "sub1", name: "Physics" },
    },
    product: null,
    assessments: [],
  };
  try {
    prisma.user.findUnique = async () => ({ trackId: "trk1" });
    prisma.lesson.findMany = async () => [lesson];
    prisma.lesson.count = async () => 1;

    const listRes = makeRes();
    await getMyLessons(
      { authUser: { id: "stu1" }, validatedQuery: { page: 1, pageSize: 20, sort: "availableUntil" } },
      listRes,
      nextThrow
    );
    assert.deepEqual(listRes.body.items[0].teacher, { id: "tch1", name: "Dr. Tarek" });
    assert.deepEqual(listRes.body.items[0].course, { id: "crs1", name: "Physics" });
    assert.equal(listRes.body.items[0].prerequisiteLessonId, "lsn0");
    assert.equal(listRes.body.items[0].attachments[0].size, 4096);
    assert.equal(listRes.body.items[0].attachments[0].type, "application/pdf");
    assert.ok(!JSON.stringify(listRes.body).includes("priv-att"));

    // Playback rate > 2 rejected with PLAYBACK_RATE_REJECTED
    await assert.rejects(
      savePlaybackHeartbeat(
        {
          authUser: { id: "stu1", sessionVersion: 1, activeDeviceId: "dev1" },
          validatedParams: { sessionId: "sess1" },
          body: { sequence: 1, positionSeconds: 10, playbackRate: 2.5, isPlaying: true },
        },
        makeRes()
      ),
      (err) => err.code === "PLAYBACK_RATE_REJECTED" && err.statusCode === 400
    );

    // Idempotent retry for sequence === session.lastSequence returns 200 without double crediting
    let updateCalled = false;
    prisma.$transaction = async (cb) =>
      cb({
        playbackSession: {
          findFirst: async () => ({
            id: "sess1",
            studentId: "stu1",
            lessonId: "lsn1",
            videoPublicId: "priv-vid",
            durationSeconds: 100,
            authSessionVersion: 1,
            deviceId: "dev1",
            status: "active",
            lastSequence: 2,
            lastPosition: 50,
            playbackRate: 1,
            isPlaying: true,
            timeBudgetSeconds: 0,
            lastHeartbeatAt: new Date(Date.now() - 1000),
            expiresAt: new Date(Date.now() + 60000),
          }),
          updateMany: async () => { updateCalled = true; return { count: 1 }; },
        },
        lesson: { findUnique: async () => ({ ...lesson, prerequisiteLessonId: null }) },
        user: { findUnique: async () => ({ trackId: "trk1" }) },
        course: { findUnique: async () => ({ trackId: "trk1" }) },
        lessonProgress: { findUnique: async () => ({ durationSeconds: 100, watchedSeconds: 50, lastPosition: 50, watchedRanges: [[0, 50]] }) },
      });

    const hbRes = makeRes();
    await savePlaybackHeartbeat(
      {
        authUser: { id: "stu1", sessionVersion: 1, activeDeviceId: "dev1" },
        validatedParams: { sessionId: "sess1" },
        body: { sequence: 2, positionSeconds: 50, playbackRate: 1, isPlaying: true },
      },
      hbRes
    );
    assert.equal(hbRes.statusCode, 200);
    assert.equal(hbRes.body.data.creditedSeconds, 0);
    assert.equal(updateCalled, false);

    // Out-of-order heartbeat returns HEARTBEAT_OUT_OF_ORDER
    await assert.rejects(
      savePlaybackHeartbeat(
        {
          authUser: { id: "stu1", sessionVersion: 1, activeDeviceId: "dev1" },
          validatedParams: { sessionId: "sess1" },
          body: { sequence: 5, positionSeconds: 60, playbackRate: 1, isPlaying: true },
        },
        makeRes()
      ),
      (err) => err.code === "HEARTBEAT_OUT_OF_ORDER" && err.statusCode === 409
    );

    // Granular playback access and session error codes
    await assert.rejects(
      assertLessonPlaybackAccess(
        { id: "stu1" },
        { ...lesson, availableFrom: new Date(Date.now() + 60000), availableUntil: new Date(Date.now() + 120000) }
      ),
      (err) => err.code === "LESSON_NOT_AVAILABLE" && err.statusCode === 403
    );
    await assert.rejects(
      assertLessonPlaybackAccess(
        { id: "stu1" },
        { ...lesson, availableFrom: new Date(Date.now() - 120000), availableUntil: new Date(Date.now() - 60000) }
      ),
      (err) => err.code === "LESSON_ENDED" && err.statusCode === 403
    );
    await assert.rejects(
      getActivePlaybackSession(
        { id: "stu1", sessionVersion: 2, activeDeviceId: "dev1" },
        "sess1",
        {
          playbackSession: {
            findFirst: async () => ({ id: "sess1", studentId: "stu1", status: "closed", authSessionVersion: 1, deviceId: "dev1", expiresAt: new Date(Date.now() + 60000) }),
          },
        }
      ),
      (err) => err.code === "PLAYBACK_SESSION_REPLACED" && err.statusCode === 409
    );
  } finally {
    prisma.$transaction = oldTx;
    prisma.user.findUnique = oldUser;
    prisma.lesson.findMany = oldLessonMany;
    prisma.lesson.count = oldLessonCount;
  }
});

test("teacher students and grants enforce zero contact PII and exact grant error codes", async () => {
  const originals = [
    prisma.teacherProfile.findFirst,
    prisma.course.findMany,
    prisma.platformSettings.findUnique,
    prisma.user.findMany,
    prisma.user.findFirst,
    prisma.productAccess.findMany,
    prisma.order.findMany,
    prisma.lessonProgress.findMany,
    prisma.playbackSession.findMany,
    prisma.assessmentAttempt.findMany,
    prisma.$transaction,
  ];
  const now = new Date();
  try {
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.platformSettings.findUnique = async () => ({ quizUnlockWatchPercentage: 80 });
    prisma.course.findMany = async () => [
      {
        id: "crs1",
        subject: { name: "Math" },
        track: { name: "Sec 1" },
        lessons: [{ id: "lsn1", isFree: false, video: { publicId: "v1", duration: 100 } }],
      },
    ];
    prisma.user.findMany = async () => [
      {
        id: "stu1",
        name: "Youssef Adel",
        track: { id: "trk1", name: "Sec 1" },
        studentProductAccess: [{ createdAt: now, product: { courseId: "crs1" } }],
        studentOrders: [],
        lessonProgress: [{ updatedAt: now }],
        playbackSessions: [],
        assessmentAttempts: [],
      },
    ];

    const listRes = makeRes();
    await listTeacherStudents(
      { authUser: { id: "tch1", roles: "teacher" }, validatedQuery: { page: 1, pageSize: 20 } },
      listRes
    );
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.total, 1);
    assert.equal(listRes.body.items[0].displayName, "Youssef Adel");
    assert.equal(listRes.body.items[0].courses[0].title, "Math — Sec 1");
    assert.equal("email" in listRes.body.items[0], false);
    assert.equal("phone" in listRes.body.items[0], false);
    assert.equal("parentPhone" in listRes.body.items[0], false);

    prisma.user.findFirst = async () => ({ id: "stu1", name: "Youssef Adel", track: { id: "trk1", name: "Sec 1" } });
    prisma.productAccess.findMany = async () => [
      {
        id: "pa1",
        productId: "prd1",
        reason: "Scholarship",
        createdAt: now,
        product: {
          id: "prd1",
          name: "Unit 1",
          courseId: "crs1",
          type: "lesson",
          lessonId: "lsn1",
          lessonLinks: [],
          course: { subject: { name: "Math" } },
        },
      },
    ];
    prisma.order.findMany = async () => [
      {
        id: "ord1",
        referenceNumber: "ORD-2026-000001",
        productName: "Unit 1",
        salePrice: 120,
        status: "approved",
        createdAt: now,
        product: { courseId: "crs1" },
      },
    ];
    prisma.lessonProgress.findMany = async () => [
      { lessonId: "lsn1", videoPublicId: "v1", durationSeconds: 101, watchedSeconds: 82, updatedAt: now },
    ];
    prisma.playbackSession.findMany = async () => [];
    prisma.assessmentAttempt.findMany = async () => [];

    const detailRes = makeRes();
    await getTeacherStudentDetail(
      { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { studentId: "stu1" } },
      detailRes,
      nextThrow
    );
    assert.equal(detailRes.statusCode, 200);
    assert.equal("phone" in detailRes.body, false);
    assert.equal("email" in detailRes.body, false);
    assert.equal(detailRes.body.courses[0].courseTitle, "Math — Sec 1");
    assert.equal(detailRes.body.courses[0].lessonsWatched, 1);
    assert.equal(detailRes.body.courses[0].progressPercent, 100);
    assert.equal(detailRes.body.purchases[0].status, "completed");

    const grantsRes = makeRes();
    await listTeacherStudentGrants(
      { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { studentId: "stu1" } },
      grantsRes,
      nextThrow
    );
    assert.equal(grantsRes.body.items[0].source, "teacher_grant");

    // Grant error codes + success
    let foundProduct = { id: "prd-other", name: "Other", course: { teacherId: "other-tch", trackId: "trk1", subject: { name: "Bio" } } };
    let existingAccess = null;
    prisma.$transaction = async (cb) =>
      cb({
        $queryRaw: async () => [],
        teacherProfile: { findFirst: async () => ({ id: "tp1" }) },
        user: { findFirst: async ({ where }) => (where.id === "stu1" ? { id: "stu1", trackId: "trk1" } : null), findMany: async () => [] },
        product: { findFirst: async () => foundProduct },
        productAccess: {
          findUnique: async () => existingAccess,
          create: async ({ data }) => ({ id: "grant-1", createdAt: now, ...data }),
        },
        auditLog: { create: async ({ data }) => data },
        notification: { createMany: async () => ({ count: 0 }) },
        notificationFanout: { upsert: async () => ({}) },
      });

    await assert.rejects(
      createTeacherStudentGrant(
        { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { studentId: "missing" }, body: { productId: "prd1", reason: "Scholarship" } },
        makeRes()
      ),
      (err) => err.code === "STUDENT_NOT_FOUND" && err.statusCode === 404
    );

    await assert.rejects(
      createTeacherStudentGrant(
        { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { studentId: "stu1" }, body: { productId: "prd-other", reason: "Scholarship" } },
        makeRes()
      ),
      (err) => err.code === "PRODUCT_NOT_OWNED_BY_TEACHER" && err.statusCode === 403
    );

    foundProduct = { id: "prd1", name: "Unit 1", course: { teacherId: "tch1", trackId: "trk1", subject: { name: "Math" } } };
    existingAccess = { id: "pa-existing" };
    await assert.rejects(
      createTeacherStudentGrant(
        { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { studentId: "stu1" }, body: { productId: "prd1", reason: "Duplicate grant" } },
        makeRes()
      ),
      (err) => err.code === "GRANT_ALREADY_EXISTS" && err.statusCode === 409
    );

    existingAccess = null;
    const grantRes = makeRes();
    await createTeacherStudentGrant(
      { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { studentId: "stu1" }, body: { productId: "prd1", reason: "Top student award" } },
      grantRes
    );
    assert.equal(grantRes.statusCode, 201);
    assert.equal(grantRes.body.source, "teacher_grant");
    assert.equal(grantRes.body.productName, "Unit 1");
    assert.equal(grantRes.body.courseTitle, "Math");
    assert.equal(grantRes.body.reason, "Top student award");
  } finally {
    [
      prisma.teacherProfile.findFirst,
      prisma.course.findMany,
      prisma.platformSettings.findUnique,
      prisma.user.findMany,
      prisma.user.findFirst,
      prisma.productAccess.findMany,
      prisma.order.findMany,
      prisma.lessonProgress.findMany,
      prisma.playbackSession.findMany,
      prisma.assessmentAttempt.findMany,
      prisma.$transaction,
    ] = originals;
  }
});

test("formatTargetOrder never exposes commission or financial split fields", () => {
  const formatted = formatTargetOrder({
    id: "ord1",
    referenceNumber: "ORD-2026-000010",
    productId: "prd1",
    productName: "Lesson A",
    productType: "lesson",
    status: "approved",
    fullPrice: 100,
    salePrice: 100,
    announcedLessonCount: 1,
    remainingLessonCount: 1,
    commissionPercentage: 25,
    platformAmount: 25,
    teacherAmount: 75,
    teacherId: "tch1",
    teacher: { id: "tch1", name: "T1" },
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    expiresAt: null,
    payment: { status: "confirmed", method: "manual", notes: "", createdAt: new Date("2026-12-01T10:00:00.000Z") },
    approval: { reason: "" },
  });
  assert.equal(formatted.status, "completed");
  assert.equal(formatted.paymentMethod, "cash");
  assert.equal(formatted.senderRef, null);
  assert.equal(formatted.commissionPercentage, undefined);
  assert.equal(formatted.platformAmount, undefined);
  assert.equal(formatted.teacherAmount, undefined);
});
