import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { prisma } from "../db/index.js";
import {
  cairoDateBounds,
  listCairoDates,
  resolveCairoDateRange,
  toCairoDateString,
} from "../src/utils/cairo-date.js";
import {
  getAdminDashboard,
  getStudentDashboard,
  getTeacherDashboard,
} from "../src/modules/dashboard/dashboard.controller.js";
import {
  getFinanceBreakdown,
  getFinanceLedger,
  getFinanceSeries,
  getFinanceSummary,
  getFinanceTeacherStatement,
  getTeacherEarnings,
} from "../src/modules/finance/finance.controller.js";
import { financeLedgerQuerySchema } from "../src/modules/finance/finance.validation.js";
import {
  formatTargetAdminSettings,
} from "../src/modules/settings/settings.controller.js";
import { validateAdminSettingsPatch } from "../src/modules/settings/settings.validation.js";
import { getAuditLog } from "../src/modules/audit/audit.controller.js";
import { streamNotifications } from "../src/modules/notification/notification.controller.js";

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: undefined,
  setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return payload; },
});

test("Cairo date utilities handle winter/summer bounds, date listing, and invalid ranges", () => {
  const winter = cairoDateBounds("2026-01-15");
  assert.equal(winter.startUtc.toISOString(), "2026-01-14T22:00:00.000Z");
  assert.equal(winter.endUtc.toISOString(), "2026-01-15T22:00:00.000Z");

  const summer = cairoDateBounds("2026-07-15");
  assert.equal(summer.startUtc.toISOString(), "2026-07-14T21:00:00.000Z");
  assert.equal(summer.endUtc.toISOString(), "2026-07-15T21:00:00.000Z");

  assert.equal(toCairoDateString(new Date("2026-01-14T22:30:00.000Z")), "2026-01-15");
  assert.deepEqual(listCairoDates("2026-11-29", "2026-12-01"), ["2026-11-29", "2026-11-30", "2026-12-01"]);

  assert.throws(
    () => resolveCairoDateRange({ from: "2026-12-10", to: "2026-12-01" }),
    (error) => error.statusCode === 400 && error.code === "VALIDATION_ERROR"
  );
});

test("validateAdminSettingsPatch rejects out-of-range settings with 400 SETTINGS_INVALID and details", () => {
  const errors = [];
  const next = (err) => { if (err) errors.push(err); };

  validateAdminSettingsPatch(
    {
      body: {
        platformCommissionPercent: 15.125,
        maxDevicesPerStudent: 6,
        orderExpiryHours: 200,
        videoRetentionDays: 400,
        quizUnlockPercent: 0,
        maxOpenOrdersPerStudent: 11,
      },
    },
    mockRes(),
    next
  );

  assert.equal(errors.length, 1);
  assert.equal(errors[0].statusCode, 400);
  assert.equal(errors[0].code, "SETTINGS_INVALID");
  assert.ok(errors[0].details.platformCommissionPercent);
  assert.ok(errors[0].details.maxDevicesPerStudent);
  assert.ok(errors[0].details.orderExpiryHours);
  assert.ok(errors[0].details.videoRetentionDays);
  assert.ok(errors[0].details.quizUnlockPercent);
  assert.ok(errors[0].details.maxOpenOrdersPerStudent);

  const validReq = {
    body: {
      platformCommissionPercent: 12.75,
      maxDevicesPerStudent: 2,
      orderExpiryHours: 24,
      videoRetentionDays: 45,
      quizUnlockPercent: 80,
      maxOpenOrdersPerStudent: 4,
      supportWhatsappNumber: "+201099998888",
      transferInstructions: { ar: "تعليمات التحويل", en: "Transfer instructions" },
    },
  };
  let passed = false;
  validateAdminSettingsPatch(validReq, mockRes(), (err) => {
    assert.equal(err, undefined);
    passed = true;
  });
  assert.equal(passed, true);

  const formatted = formatTargetAdminSettings({
    commissionPercentage: 12.75,
    maxDevicesPerStudent: 2,
    orderExpiryHours: 24,
    videoRetentionDays: 45,
    quizUnlockWatchPercentage: 80,
    maxOpenOrdersPerStudent: 4,
    supportPhone: "",
    paymentInstructions: "",
    transferInstructions: {},
    updatedBy: { id: "super1", name: "Super Admin" },
    updatedAt: new Date("2026-12-01T10:00:00.000Z"),
  });
  assert.equal(formatted.platformCommissionPercent, 12.75);
  assert.ok(formatted.supportWhatsappNumber.length >= 4);
  assert.ok(formatted.transferInstructions.ar.length >= 1);
  assert.ok(formatted.transferInstructions.en.length >= 1);
  assert.deepEqual(formatted.updatedBy, { id: "super1", name: "Super Admin" });
});

test("admin dashboard returns strictly operational queue counters with zero money or study fields", async () => {
  const saved = {
    orderCount: prisma.order.count,
    orderFindFirst: prisma.order.findFirst,
    teacherCount: prisma.teacherProfile.count,
    deviceCount: prisma.deviceChangeRequest.count,
    userCount: prisma.user.count,
    approvalCount: prisma.orderApproval.count,
    approvalFindMany: prisma.orderApproval.findMany,
  };
  try {
    let orderCountCall = 0;
    prisma.order.count = async () => [4, 2, 7][orderCountCall++] ?? 0;
    prisma.order.findFirst = async () => ({ createdAt: new Date(Date.now() - 120000) });
    prisma.teacherProfile.count = async () => 3;
    prisma.deviceChangeRequest.count = async () => 1;
    prisma.user.count = async () => 9;
    let approvalCountCall = 0;
    prisma.orderApproval.count = async () => [5, 1][approvalCountCall++] ?? 0;
    prisma.orderApproval.findMany = async () => [
      { reviewedAt: new Date("2026-12-01T10:05:00.000Z"), order: { createdAt: new Date("2026-12-01T10:00:00.000Z") } },
    ];

    const res = mockRes();
    const payload = await getAdminDashboard({}, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(payload).sort(), [
      "averageReviewSeconds",
      "counters",
      "generatedAt",
      "serverNow",
      "today",
    ]);
    assert.equal(payload.counters.ordersAwaiting, 4);
    assert.equal(payload.counters.ordersExpiringSoon, 2);
    assert.equal(payload.counters.teacherApplicationsPending, 3);
    assert.equal(payload.counters.deviceRequestsPending, 1);
    assert.ok(payload.counters.oldestAwaitingAgeSeconds >= 119);
    assert.equal(payload.today.registrations, 9);
    assert.equal(payload.today.ordersCreated, 7);
    assert.equal(payload.today.ordersApproved, 5);
    assert.equal(payload.today.ordersRejected, 1);
    assert.equal(payload.averageReviewSeconds, 300);
    assert.equal("grossSales" in payload, false);
  } finally {
    prisma.order.count = saved.orderCount;
    prisma.order.findFirst = saved.orderFindFirst;
    prisma.teacherProfile.count = saved.teacherCount;
    prisma.deviceChangeRequest.count = saved.deviceCount;
    prisma.user.count = saved.userCount;
    prisma.orderApproval.count = saved.approvalCount;
    prisma.orderApproval.findMany = saved.approvalFindMany;
  }
});

test("student dashboard never exposes missed lessons and respects resultsVisible", async () => {
  const saved = {
    userFindUnique: prisma.user.findUnique,
    settingsFindUnique: prisma.platformSettings.findUnique,
    accessFindMany: prisma.productAccess.findMany,
    orderFindMany: prisma.order.findMany,
    progressFindMany: prisma.lessonProgress.findMany,
    attemptFindMany: prisma.assessmentAttempt.findMany,
  };
  try {
    prisma.user.findUnique = async () => ({
      id: "stu1",
      name: "Omar",
      trackId: null,
      track: { id: "tr1", name: "Sec 1" },
    });
    prisma.platformSettings.findUnique = async () => ({ quizUnlockWatchPercentage: 75 });
    prisma.productAccess.findMany = async () => [];
    prisma.order.findMany = async () => [
      {
        id: "ord1",
        referenceNumber: "ORD-2026-0001",
        productName: "Math Pack",
        status: "pending_payment",
        salePrice: 200,
        expiresAt: new Date(Date.now() + 3600000),
      },
    ];
    prisma.lessonProgress.findMany = async () => [];
    prisma.assessmentAttempt.findMany = async () => [
      {
        id: "att-visible",
        assessmentId: "ass1",
        status: "submitted",
        score: 8,
        autoScore: 8,
        totalPoints: 10,
        submittedAt: new Date("2026-12-01T09:00:00.000Z"),
        updatedAt: new Date("2026-12-01T09:00:00.000Z"),
        assessment: { id: "ass1", title: "Quiz 1", type: "quiz", showResults: "immediate", closesAt: null, status: "published" },
      },
      {
        id: "att-hidden",
        assessmentId: "ass2",
        status: "submitted",
        score: 10,
        autoScore: 10,
        totalPoints: 10,
        submittedAt: new Date("2026-12-01T09:30:00.000Z"),
        updatedAt: new Date("2026-12-01T09:30:00.000Z"),
        assessment: { id: "ass2", title: "Exam 1", type: "exam", showResults: "after_close", closesAt: new Date(Date.now() + 86400000), status: "published" },
      },
    ];

    const res = mockRes();
    const payload = await getStudentDashboard({ authUser: { id: "stu1", name: "Omar" } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(payload.stats).sort(), [
      "avgExamPercent",
      "avgQuizPercent",
      "examsNotTaken",
      "examsTaken",
      "lessonsAvailableNow",
      "lessonsWatched",
    ]);
    assert.equal("missedLessons" in payload.stats, false);
    assert.equal(payload.stats.avgQuizPercent, 80);
    assert.equal(payload.stats.avgExamPercent, null);
    assert.equal(payload.recentResults.length, 1);
    assert.equal(payload.recentResults[0].attemptId, "att-visible");
    assert.equal(payload.openOrders[0].status, "awaiting_payment");
  } finally {
    prisma.user.findUnique = saved.userFindUnique;
    prisma.platformSettings.findUnique = saved.settingsFindUnique;
    prisma.productAccess.findMany = saved.accessFindMany;
    prisma.order.findMany = saved.orderFindMany;
    prisma.lessonProgress.findMany = saved.progressFindMany;
    prisma.assessmentAttempt.findMany = saved.attemptFindMany;
  }
});

test("student dashboard myTeachers includes teachers whose free lesson was started and omits unstarted ones", async () => {
  const saved = {
    userFindUnique: prisma.user.findUnique,
    settingsFindUnique: prisma.platformSettings.findUnique,
    accessFindMany: prisma.productAccess.findMany,
    orderFindMany: prisma.order.findMany,
    progressFindMany: prisma.lessonProgress.findMany,
    attemptFindMany: prisma.assessmentAttempt.findMany,
    lessonFindMany: prisma.lesson.findMany,
    assessmentFindMany: prisma.assessment.findMany,
  };
  try {
    const now = Date.now();
    prisma.user.findUnique = async () => ({ id: "stu1", name: "Omar", trackId: "tr1", track: { id: "tr1", name: "Sec 1" } });
    prisma.platformSettings.findUnique = async () => ({ quizUnlockWatchPercentage: 75 });
    prisma.productAccess.findMany = async () => [];
    prisma.order.findMany = async () => [];
    prisma.lessonProgress.findMany = async () => [
      { lessonId: "lsn-started", watchedSeconds: 30, durationSeconds: 100, updatedAt: new Date(now - 1000) },
    ];
    prisma.assessmentAttempt.findMany = async () => [];
    prisma.assessment.findMany = async () => [];
    prisma.lesson.findMany = async () => [
      {
        id: "lsn-started",
        courseId: "c1",
        title: "Free 1",
        isFree: true,
        requiredWatchPercentage: 75,
        availableFrom: new Date(now - 3600_000),
        availableUntil: new Date(now + 3600_000),
        video: null,
        course: {
          id: "c1",
          teacherId: "t-started",
          teacher: {
            id: "t-started",
            name: "Mr. A",
            teacherProfile: { profileImage: { url: "https://res.cloudinary.com/noldg/teacher.jpg" } },
          },
        },
      },
      {
        id: "lsn-unstarted",
        courseId: "c2",
        title: "Free 2",
        isFree: true,
        requiredWatchPercentage: 75,
        availableFrom: new Date(now - 3600_000),
        availableUntil: new Date(now + 3600_000),
        video: null,
        course: { id: "c2", teacherId: "t-unstarted", teacher: { id: "t-unstarted", name: "Mr. B", teacherProfile: null } },
      },
    ];
    const res = mockRes();
    const payload = await getStudentDashboard({ authUser: { id: "stu1", name: "Omar" } }, res);
    assert.deepEqual(
      payload.myTeachers.map((t) => ({ id: t.id, photoUrl: t.photoUrl })),
      [{ id: "t-started", photoUrl: "https://res.cloudinary.com/noldg/teacher.jpg" }]
    );
  } finally {
    prisma.user.findUnique = saved.userFindUnique;
    prisma.platformSettings.findUnique = saved.settingsFindUnique;
    prisma.productAccess.findMany = saved.accessFindMany;
    prisma.order.findMany = saved.orderFindMany;
    prisma.lessonProgress.findMany = saved.progressFindMany;
    prisma.assessmentAttempt.findMany = saved.attemptFindMany;
    prisma.lesson.findMany = saved.lessonFindMany;
    prisma.assessment.findMany = saved.assessmentFindMany;
  }
});

test("teacher dashboard hides ratingAverage below 3 ratings and strips PII from latestSales", async () => {
  const saved = {
    profileFindUnique: prisma.teacherProfile.findUnique,
    courseFindMany: prisma.course.findMany,
    settingsFindUnique: prisma.platformSettings.findUnique,
    ratingAggregate: prisma.teacherRating.aggregate,
    accessFindMany: prisma.productAccess.findMany,
    ledgerFindMany: prisma.ledgerEntry.findMany,
    orderFindMany: prisma.order.findMany,
    lessonFindMany: prisma.lesson.findMany,
    assessmentFindMany: prisma.assessment.findMany,
  };
  try {
    prisma.teacherProfile.findUnique = async () => ({ approvalStatus: "approved" });
    prisma.course.findMany = async () => [
      { id: "crs1", subject: { id: "s1", name: "Math" }, track: { id: "t1", name: "Sec 1" } },
    ];
    prisma.platformSettings.findUnique = async () => ({ videoRetentionDays: 30, quizUnlockWatchPercentage: 75 });
    prisma.teacherRating.aggregate = async () => ({ _count: { _all: 2 }, _avg: { stars: 4.5 } });
    prisma.productAccess.findMany = async () => [];
    prisma.ledgerEntry.findMany = async () => [{
      id: "led1",
      orderId: "ord1",
      student: { name: "Nour" },
      productName: "Math Lesson 1",
      amount: "300.00",
      platformAmount: "60.00",
      teacherAmount: "240.00",
      occurredAt: new Date("2026-12-01T10:00:00.000Z"),
    }];
    prisma.order.findMany = async () => [];
    prisma.lesson.findMany = async () => [];
    prisma.assessment.findMany = async () => [];

    const res = mockRes();
    const payload = await getTeacherDashboard(
      { authUser: { id: "tch1" }, validatedQuery: { period: "7d" } },
      res,
      (err) => { if (err) throw err; }
    );
    assert.equal(payload.stats.ratingCount, 2);
    assert.equal(payload.stats.ratingAverage, null);
    assert.equal(payload.stats.grossSales, 300);
    assert.equal(payload.latestSales.length, 1);
    assert.deepEqual(Object.keys(payload.latestSales[0]).sort(), [
      "amount",
      "createdAt",
      "fee",
      "net",
      "orderId",
      "productName",
      "studentDisplayName",
    ]);
    assert.equal("phone" in payload.latestSales[0], false);
  } finally {
    prisma.teacherProfile.findUnique = saved.profileFindUnique;
    prisma.course.findMany = saved.courseFindMany;
    prisma.platformSettings.findUnique = saved.settingsFindUnique;
    prisma.teacherRating.aggregate = saved.ratingAggregate;
    prisma.productAccess.findMany = saved.accessFindMany;
    prisma.ledgerEntry.findMany = saved.ledgerFindMany;
    prisma.order.findMany = saved.orderFindMany;
    prisma.lesson.findMany = saved.lessonFindMany;
    prisma.assessment.findMany = saved.assessmentFindMany;
  }
});

test("finance endpoints project 3-way immutable ledger, strict summary/series/breakdown, and teacher earnings", async () => {
  const saved = {
    ledgerFindMany: prisma.ledgerEntry.findMany,
    ledgerCount: prisma.ledgerEntry.count,
    ledgerAggregate: prisma.ledgerEntry.aggregate,
    approvalCount: prisma.orderApproval.count,
    userFindFirst: prisma.user.findFirst,
    courseFindMany: prisma.course.findMany,
    profileFindUnique: prisma.teacherProfile.findUnique,
    settingsFindUnique: prisma.platformSettings.findUnique,
  };
  try {
    const sampleSale = {
      id: "led1",
      orderId: "ord1",
      referenceNumber: "ORD-2026-0009",
      productName: "Algebra Pack",
      amount: "500.00",
      platformAmount: "75.00",
      teacherAmount: "425.00",
      studentId: "stu1",
      teacherId: "tch1",
      occurredAt: new Date("2026-12-01T10:00:00.000Z"),
      teacher: { id: "tch1", name: "Mr. Khaled" },
      student: { id: "stu1", name: "Sara" },
      product: { name: "Algebra Pack", course: { track: { system: "general" } } },
    };

    prisma.ledgerEntry.findMany = async () => [sampleSale];
    prisma.ledgerEntry.count = async () => 1;
    prisma.ledgerEntry.aggregate = async () => ({
      _sum: { amount: "500.00", platformAmount: "75.00", teacherAmount: "425.00" },
    });
    prisma.orderApproval.count = async () => 1;

    const summary = await getFinanceSummary(
      { validatedQuery: { from: "2026-11-30", to: "2026-12-01" } },
      mockRes()
    );
    assert.equal(summary.grossSales, 500);
    assert.equal(summary.platformFee, 75);
    assert.equal(summary.teachersShare, 425);
    assert.equal(summary.ordersCount, 1);
    assert.equal(summary.approvalRatePercent, 100);
    assert.equal("heldBalance" in summary, false);

    const series = await getFinanceSeries(
      { validatedQuery: { metric: "sales", from: "2026-11-30", to: "2026-12-01" } },
      mockRes()
    );
    assert.deepEqual(series.points, [
      { date: "2026-11-30", value: 0 },
      { date: "2026-12-01", value: 500 },
    ]);

    const bySystem = await getFinanceBreakdown(
      { validatedQuery: { by: "system", from: "2026-11-30", to: "2026-12-01" } },
      mockRes()
    );
    assert.deepEqual(bySystem, { by: "system", rows: [{ system: "general", amount: 500 }] });

    const ledgerAll = await getFinanceLedger(
      { validatedQuery: { page: 1, pageSize: 20 } },
      mockRes()
    );
    assert.equal(ledgerAll.total, 3);
    assert.deepEqual(ledgerAll.items.map((i) => i.type), ["sale", "platform_fee", "teacher_share"]);
    assert.deepEqual(ledgerAll.items.map((i) => i.amount), [500, 75, 425]);

    const ledgerFee = await getFinanceLedger(
      { validatedQuery: { type: "platform_fee", page: 1, pageSize: 20 } },
      mockRes()
    );
    assert.equal(ledgerFee.total, 1);
    assert.equal(ledgerFee.items[0].amount, 75);

    // Finance ledger student filter supports both 24-hex ObjectId and student name/phone search
    assert.equal(financeLedgerQuerySchema.validate({ studentId: "سارة" }).error, undefined);
    assert.equal(financeLedgerQuerySchema.validate({ studentId: "01012345678" }).error, undefined);
    const ledgerWheres = [];
    prisma.ledgerEntry.findMany = async ({ where }) => {
      ledgerWheres.push(where);
      return [sampleSale];
    };
    await getFinanceLedger(
      { validatedQuery: { studentId: "سارة", type: "sale", page: 1, pageSize: 20 } },
      mockRes()
    );
    assert.equal(ledgerWheres[0].studentId, undefined);
    assert.ok(Array.isArray(ledgerWheres[0].student.is.OR));
    assert.equal(ledgerWheres[0].student.is.OR[0].name.contains, "سارة");

    await getFinanceLedger(
      { validatedQuery: { studentId: "507f1f77bcf86cd799439011", type: "sale", page: 1, pageSize: 20 } },
      mockRes()
    );
    assert.equal(ledgerWheres[1].studentId, "507f1f77bcf86cd799439011");
    assert.equal(ledgerWheres[1].student, undefined);
    prisma.ledgerEntry.findMany = async () => [sampleSale];

    prisma.user.findFirst = async () => null;
    let notFoundErr;
    await getFinanceTeacherStatement(
      { validatedParams: { teacherId: "missing" }, validatedQuery: {} },
      mockRes(),
      (err) => { notFoundErr = err; }
    );
    assert.equal(notFoundErr.statusCode, 404);

    prisma.course.findMany = async () => [
      { id: "crs1", subject: { id: "s1", name: "Math" }, track: { id: "t1", name: "Sec 1" } },
    ];
    prisma.teacherProfile.findUnique = async () => ({ approvalStatus: "pending", commissionPercentage: 15 });
    prisma.platformSettings.findUnique = async () => ({ commissionPercentage: 20 });

    let pendingTeacherErr;
    await getTeacherEarnings(
      { authUser: { id: "tch1" }, validatedQuery: { page: 1, pageSize: 20 } },
      mockRes(),
      (err) => { pendingTeacherErr = err; }
    );
    assert.equal(pendingTeacherErr?.statusCode, 403);

    prisma.teacherProfile.findUnique = async () => ({ approvalStatus: "approved", commissionPercentage: 15 });

    const earnings = await getTeacherEarnings(
      { authUser: { id: "tch1" }, validatedQuery: { page: 1, pageSize: 20 } },
      mockRes(),
      (err) => { if (err) throw err; }
    );
    assert.equal(earnings.summary.commissionPercentApplied, 15);
    assert.equal(earnings.summary.netAmount, 425);
    assert.equal(earnings.sales.items[0].studentDisplayName, "Sara");
    assert.equal("phone" in earnings.sales.items[0], false);
  } finally {
    prisma.ledgerEntry.findMany = saved.ledgerFindMany;
    prisma.ledgerEntry.count = saved.ledgerCount;
    prisma.ledgerEntry.aggregate = saved.ledgerAggregate;
    prisma.orderApproval.count = saved.approvalCount;
    prisma.user.findFirst = saved.userFindFirst;
    prisma.course.findMany = saved.courseFindMany;
    prisma.teacherProfile.findUnique = saved.profileFindUnique;
    prisma.platformSettings.findUnique = saved.settingsFindUnique;
  }
});

test("audit detail normalizes legacy details into strict { before, after } shape", async () => {
  const oldFindUnique = prisma.auditLog.findUnique;
  const oldUserFindMany = prisma.user.findMany;
  try {
    prisma.auditLog.findUnique = async () => ({
      id: "aud1",
      actorId: "sup1",
      action: "order_reviewed",
      entityType: "order",
      entityId: "ord1",
      details: { status: "approved", reason: "" },
      createdAt: new Date("2026-12-01T10:00:00.000Z"),
    });
    prisma.user.findMany = async () => [{ id: "sup1", name: "Boss", roles: "super_admin" }];

    const payload = await getAuditLog(
      { validatedParams: { auditId: "aud1" } },
      mockRes(),
      (err) => { if (err) throw err; }
    );
    assert.deepEqual(payload, {
      id: "aud1",
      actor: { id: "sup1", name: "Boss", role: "super_admin" },
      action: "order_reviewed",
      entityType: "order",
      entityId: "ord1",
      createdAt: "2026-12-01T10:00:00.000Z",
      details: { before: null, after: { status: "approved", reason: "" } },
    });
  } finally {
    prisma.auditLog.findUnique = oldFindUnique;
    prisma.user.findMany = oldUserFindMany;
  }
});

test("SSE stream replays missed notifications via Last-Event-ID using id + event: notification frames", async () => {
  const saved = {
    tx: prisma.$transaction,
    notifFindFirst: prisma.notification.findFirst,
    notifFindMany: prisma.notification.findMany,
    connDeleteMany: prisma.notificationConnection.deleteMany,
  };
  try {
    prisma.$transaction = async () => ({ id: "lease1" });
    prisma.notification.findFirst = async () => ({
      id: "n1",
      createdAt: new Date("2026-12-01T10:00:00.000Z"),
    });
    prisma.notification.findMany = async () => [
      {
        id: "n2",
        type: "order_completed",
        title: "Approved",
        body: "ORD-2",
        data: { orderId: "ord2" },
        entityId: "ord2",
        readAt: null,
        createdAt: new Date("2026-12-01T10:01:00.000Z"),
      },
    ];
    prisma.notificationConnection.deleteMany = async () => ({ count: 1 });

    const chunks = [];
    const headers = {};
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      flushHeaders() {},
      write(chunk) { chunks.push(chunk); return true; },
      end() { this.writableEnded = true; },
    });

    await streamNotifications(
      { authUser: { id: "stu1" }, headers: { "last-event-id": "n1" }, query: {} },
      res
    );
    res.emit("close");

    assert.equal(headers["content-type"], "text/event-stream; charset=utf-8");
    const output = chunks.join("");
    assert.match(output, /id: n2\nevent: notification\ndata: /);
    assert.match(output, /"orderId":"ord2"/);
  } finally {
    prisma.$transaction = saved.tx;
    prisma.notification.findFirst = saved.notifFindFirst;
    prisma.notification.findMany = saved.notifFindMany;
    prisma.notificationConnection.deleteMany = saved.connDeleteMany;
  }
});
