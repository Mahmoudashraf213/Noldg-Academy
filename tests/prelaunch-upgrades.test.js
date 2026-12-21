import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import {
  evaluateStudentTrackChangeEligibility,
  getEgyptianAcademicYearWindow,
} from "../src/modules/auth/academic-year.utils.js";
import { optimizeCloudinaryImageUrl } from "../src/utils/cloud.js";
import { memoryRateLimit } from "../src/middleware/rate-limit.js";
import { deleteLesson } from "../src/modules/lesson/lesson.controller.js";
import { updateUserProfile } from "../src/modules/auth/auth.controller.js";
import { formatTargetOrder } from "../src/modules/order/order.controller.js";
import { roles, lessonStatuses, teacherApprovalStatuses } from "../src/utils/constant/enum.js";

const mockRes = () => {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

test("Egyptian academic year track-change eligibility allows once per year (Sep 1 -> Aug 31 Cairo)", () => {
  const dec2026 = new Date("2026-12-21T12:00:00.000Z");
  const window = getEgyptianAcademicYearWindow(dec2026);
  assert.equal(window.academicYear, "2026-2027");
  assert.ok(window.startUtc < dec2026);
  assert.ok(window.nextStartUtc > dec2026);

  // Never changed -> allowed
  assert.deepEqual(
    evaluateStudentTrackChangeEligibility({ trackId: "t1", trackChangedAt: null }, dec2026),
    { allowed: true, nextAllowedAt: null }
  );

  // Changed in Oct 2026 (same academic year) -> locked until Sep 1, 2027 Cairo
  const locked = evaluateStudentTrackChangeEligibility(
    { trackId: "t1", trackChangedAt: new Date("2026-10-15T10:00:00.000Z") },
    dec2026
  );
  assert.equal(locked.allowed, false);
  assert.equal(locked.nextAllowedAt, window.nextStartUtc.toISOString());

  // Changed in May 2026 (previous academic year 2025-2026) -> allowed in Dec 2026!
  const allowedNextYear = evaluateStudentTrackChangeEligibility(
    { trackId: "t1", trackChangedAt: new Date("2026-05-10T10:00:00.000Z") },
    dec2026
  );
  assert.deepEqual(allowedNextYear, { allowed: true, nextAllowedAt: null });
});

test("updateUserProfile rejects a second student track change in the same academic year with 409 TRACK_CHANGE_LIMIT_REACHED", async () => {
  const origFindUser = prisma.user.findUnique;
  const origFindTrack = prisma.studyTrack.findFirst;
  try {
    prisma.user.findUnique = async () => ({
      id: "student-1",
      roles: roles.STUDENT,
      trackId: "track-old",
      trackChangedAt: new Date(),
      phone: "+201012345678",
    });
    prisma.studyTrack.findFirst = async () => ({ id: "track-new", isActive: true });

    let capturedError = null;
    await updateUserProfile(
      { authUser: { id: "student-1" }, body: { trackId: "track-new" } },
      mockRes(),
      (err) => {
        capturedError = err;
      }
    );
    assert.ok(capturedError);
    assert.equal(capturedError.statusCode, 409);
    assert.equal(capturedError.code, "TRACK_CHANGE_LIMIT_REACHED");
    assert.ok(capturedError.details?.nextTrackChangeAt);
  } finally {
    prisma.user.findUnique = origFindUser;
    prisma.studyTrack.findFirst = origFindTrack;
  }
});

test("deleteLesson rejects lessons with purchases/orders/bundle links with 409 LESSON_HAS_DEPENDENCIES and deletes unused lessons", async () => {
  const origLessonFind = prisma.lesson.findUnique;
  const origTeacherFind = prisma.teacherProfile.findFirst;
  const origCourseFind = prisma.course.findFirst;
  const origTx = prisma.$transaction;

  try {
    prisma.teacherProfile.findFirst = async () => ({
      userId: "teacher-1",
      approvalStatus: teacherApprovalStatuses.APPROVED,
    });
    prisma.course.findFirst = async () => ({ id: "course-1", teacherId: "teacher-1" });
    prisma.lesson.findUnique = async () => ({
      id: "lesson-1",
      courseId: "course-1",
      title: "Lesson 1",
      status: lessonStatuses.PUBLISHED,
      video: { provider: "bunny", publicId: "vid-1" },
      attachments: [],
    });

    // Case 1: has purchases -> 409 LESSON_HAS_DEPENDENCIES
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [],
        lesson: {
          findUnique: async () => ({
            id: "lesson-1",
            courseId: "course-1",
            title: "Lesson 1",
            status: lessonStatuses.PUBLISHED,
          }),
          count: async () => 0,
        },
        product: { findUnique: async () => ({ id: "prod-1" }) },
        productLesson: { count: async () => 0 },
        productAccess: { count: async () => 2 },
        order: { count: async () => 1 },
        assessment: { findMany: async () => [] },
      });

    await assert.rejects(
      () =>
        deleteLesson(
          { authUser: { id: "teacher-1" }, validatedParams: { lessonId: "lesson-1" } },
          mockRes(),
          (err) => {
            throw err;
          }
        ),
      (err) => err.statusCode === 409 && err.code === "LESSON_HAS_DEPENDENCIES" && err.details?.canArchive === true
    );

    // Case 2: unused lesson -> permanently deleted & media cleanup queued
    let deletedLessonId = null;
    let queuedCleanupCount = 0;
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [],
        lesson: {
          findUnique: async () => ({
            id: "lesson-1",
            courseId: "course-1",
            title: "Draft mistake",
            status: lessonStatuses.DRAFT,
            video: { provider: "bunny", publicId: "vid-1" },
            attachments: [{ publicId: "att-1" }],
          }),
          count: async () => 0,
          delete: async ({ where }) => {
            deletedLessonId = where.id;
          },
        },
        product: { findUnique: async () => null },
        productLesson: { count: async () => 0 },
        productAccess: { count: async () => 0 },
        order: { count: async () => 0 },
        assessment: { findMany: async () => [] },
        mediaCleanupTask: {
          create: async () => {
            queuedCleanupCount += 1;
          },
        },
        auditLog: { create: async () => ({}) },
      });

    const res = mockRes();
    await deleteLesson(
      { authUser: { id: "teacher-1" }, validatedParams: { lessonId: "lesson-1" } },
      res,
      (err) => {
        throw err;
      }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.deleted, true);
    assert.equal(deletedLessonId, "lesson-1");
    assert.equal(queuedCleanupCount, 2);
  } finally {
    prisma.lesson.findUnique = origLessonFind;
    prisma.teacherProfile.findFirst = origTeacherFind;
    prisma.course.findFirst = origCourseFind;
    prisma.$transaction = origTx;
  }
});

test("optimizeCloudinaryImageUrl injects f_auto/q_auto/width idempotently and preserves non-Cloudinary URLs", () => {
  const raw = "https://res.cloudinary.com/demo/image/upload/v123/noldg_academy/teachers/pic.jpg";
  const opt = optimizeCloudinaryImageUrl(raw, 600);
  assert.equal(
    opt,
    "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto:good,w_600,c_limit/v123/noldg_academy/teachers/pic.jpg"
  );
  assert.equal(optimizeCloudinaryImageUrl(opt, 600), opt);
  assert.equal(optimizeCloudinaryImageUrl("https://example.com/avatar.png"), "https://example.com/avatar.png");
});

test("memoryRateLimit allows requests up to limit and returns 429 with Retry-After above limit", () => {
  const mw = memoryRateLimit({ scope: "unit-test-burst", limit: 2, windowMs: 60_000, key: () => "ip-1" });
  const req = {};
  const res = mockRes();
  let calls = 0;
  let lastErr = null;
  const next = (err) => {
    if (err) lastErr = err;
    else calls += 1;
  };
  mw(req, res, next);
  mw(req, res, next);
  mw(req, res, next);
  assert.equal(calls, 2);
  assert.equal(lastErr?.statusCode, 429);
  assert.ok(Number(res.headers["retry-after"]) >= 1);
});

test("formatTargetOrder exposes courseName for WhatsApp order receipts", () => {
  const formatted = formatTargetOrder({
    id: "ord-1",
    referenceNumber: "ORD-2026-000042",
    status: "pending_review",
    fullPrice: 120,
    announcedLessonCount: 1,
    remainingLessonCount: 1,
    salePrice: 120,
    productId: "prod-1",
    productName: "الدرس الأول",
    productType: "lesson",
    teacherId: "t-1",
    teacher: { id: "t-1", name: "أ. هشام رمضان" },
    student: { id: "s-1", name: "أحمد علي", phone: "+201012345678" },
    product: { course: { subject: { name: "الفيزياء" }, track: { name: "الثاني الثانوي - عام" } } },
    payment: { method: "instapay", notes: "ahmed@instapay", status: "submitted", createdAt: new Date() },
    createdAt: new Date(),
  });
  assert.equal(formatted.courseName, "الفيزياء — الثاني الثانوي - عام");
  assert.equal(formatted.product.courseName, "الفيزياء — الثاني الثانوي - عام");
});
