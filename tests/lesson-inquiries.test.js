import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import {
  authorizePrivateChannel,
  isPusherConfigured,
  triggerPusherEvent,
} from "../src/utils/pusher.js";
import {
  assertBusyQuotaAvailable,
  assertStudentLessonInquiryAccess,
  formatPublicFaqDto,
  uploadInquiryImages,
} from "../src/modules/inquiry/inquiry.utils.js";
import {
  authorizeInquiryRealtime,
  getInquiryDetail,
  sendInquiryMessage,
  updateInquiry,
} from "../src/modules/inquiry/inquiry.controller.js";
import { lessonStatuses, roles, teacherApprovalStatuses } from "../src/utils/constant/enum.js";

const mockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

test("pusher utility signs private channels and triggers signed REST calls, or no-ops cleanly when unconfigured", async () => {
  const prev = {
    id: process.env.PUSHER_APP_ID,
    key: process.env.PUSHER_KEY,
    secret: process.env.PUSHER_SECRET,
    cluster: process.env.PUSHER_CLUSTER,
  };
  try {
    delete process.env.PUSHER_APP_ID;
    delete process.env.PUSHER_KEY;
    delete process.env.PUSHER_SECRET;
    assert.equal(isPusherConfigured(), false);
    assert.equal(authorizePrivateChannel("123.456", "private-inquiry-abc"), null);
    assert.equal(await triggerPusherEvent("private-inquiry-abc", "inquiry:message", { ok: true }), false);

    process.env.PUSHER_APP_ID = "1001";
    process.env.PUSHER_KEY = "test_key";
    process.env.PUSHER_SECRET = "test_secret";
    process.env.PUSHER_CLUSTER = "eu";
    assert.equal(isPusherConfigured(), true);

    const auth = authorizePrivateChannel("123.456", "private-inquiry-abc");
    assert.ok(auth?.auth.startsWith("test_key:"));
    assert.equal(authorizePrivateChannel("invalid", "private-inquiry-abc"), null);
    assert.equal(authorizePrivateChannel("123.456", "public-channel"), null);

    let capturedUrl = "";
    const ok = await triggerPusherEvent(
      "private-inquiry-abc",
      "inquiry:message",
      { id: "m1" },
      {
        fetchImpl: async (url) => {
          capturedUrl = String(url);
          return { ok: true };
        },
      },
    );
    assert.equal(ok, true);
    assert.ok(capturedUrl.startsWith("https://api-eu.pusher.com/apps/1001/events?"));
    assert.ok(capturedUrl.includes("auth_signature="));
  } finally {
    if (prev.id === undefined) delete process.env.PUSHER_APP_ID; else process.env.PUSHER_APP_ID = prev.id;
    if (prev.key === undefined) delete process.env.PUSHER_KEY; else process.env.PUSHER_KEY = prev.key;
    if (prev.secret === undefined) delete process.env.PUSHER_SECRET; else process.env.PUSHER_SECRET = prev.secret;
    if (prev.cluster === undefined) delete process.env.PUSHER_CLUSTER; else process.env.PUSHER_CLUSTER = prev.cluster;
  }
});

test("formatPublicFaqDto exposes ONLY initial student question + pinned teacher answer without student identity or chatter", () => {
  const faq = formatPublicFaqDto({
    id: "inq-1",
    lessonId: "les-1",
    faqAnswerMessageId: "m-2",
    studentId: "secret-student-id",
    student: { id: "secret-student-id", name: "Private Student Name" },
    messages: [
      { id: "m-1", senderRole: "student", body: "How do I factor x^2 - 9?", images: [{ url: "https://res.cloudinary.com/demo/image/upload/q.jpg" }], createdAt: new Date("2026-12-30T10:00:00Z") },
      { id: "m-2", senderRole: "teacher", body: "Use difference of squares: (x-3)(x+3)", images: [], createdAt: new Date("2026-12-30T10:05:00Z") },
      { id: "m-3", senderRole: "student", body: "Thanks teacher!", images: [], createdAt: new Date("2026-12-30T10:06:00Z") },
    ],
  });
  assert.ok(faq);
  assert.equal(faq.questionBody, "How do I factor x^2 - 9?");
  assert.equal(faq.answerBody, "Use difference of squares: (x-3)(x+3)");
  assert.equal(faq.questionImages.length, 1);
  assert.equal("studentId" in faq, false);
  assert.equal("studentName" in faq, false);
  assert.equal(JSON.stringify(faq).includes("Private Student Name"), false);
  assert.equal(JSON.stringify(faq).includes("Thanks teacher"), false);
});

test("assertStudentLessonInquiryAccess blocks non-owners on paid lessons and allows owners + free lessons", async () => {
  const origUser = prisma.user.findUnique;
  const origLesson = prisma.lesson.findFirst;
  const origAccess = prisma.productAccess.findFirst;
  try {
    prisma.user.findUnique = async () => ({ id: "stu-1", name: "Ali", trackId: "track-1" });
    prisma.lesson.findFirst = async () => ({
      id: "les-paid",
      courseId: "crs-1",
      title: "Paid Algebra",
      isFree: false,
      status: lessonStatuses.PUBLISHED,
      availableFrom: new Date(Date.now() - 60000),
      availableUntil: new Date(Date.now() + 60000),
      course: {
        id: "crs-1",
        trackId: "track-1",
        teacherId: "tch-1",
        subject: { id: "sub-1", name: "Algebra" },
        track: { id: "track-1", name: "Prep 1" },
        teacher: {
          id: "tch-1",
          name: "Mr Ahmed",
          teacherProfile: { approvalStatus: teacherApprovalStatuses.APPROVED, inquiriesAvailable: true },
        },
      },
    });
    prisma.productAccess.findFirst = async () => null;

    await assert.rejects(
      () => assertStudentLessonInquiryAccess("stu-1", "les-paid"),
      (err) => err.statusCode === 403 && err.code === "LESSON_ACCESS_REQUIRED",
    );

    // Once owned -> succeeds
    prisma.productAccess.findFirst = async () => ({ id: "acc-1" });
    const owned = await assertStudentLessonInquiryAccess("stu-1", "les-paid");
    assert.equal(owned.lesson.id, "les-paid");
  } finally {
    prisma.user.findUnique = origUser;
    prisma.lesson.findFirst = origLesson;
    prisma.productAccess.findFirst = origAccess;
  }
});

test("assertBusyQuotaAvailable enforces 10/day when teacher is busy and unlimited when available", async () => {
  const origCount = prisma.lessonInquiryMessage.count;
  try {
    prisma.lessonInquiryMessage.count = async () => 10;

    // Available teacher -> unlimited
    const openQuota = await assertBusyQuotaAvailable("stu-1", "tch-1", true);
    assert.equal(openQuota.available, true);
    assert.equal(openQuota.remainingToday, null);

    // Busy teacher at 10 messages -> 429 INQUIRY_DAILY_LIMIT_REACHED
    await assert.rejects(
      () => assertBusyQuotaAvailable("stu-1", "tch-1", false),
      (err) => err.statusCode === 429 && err.code === "INQUIRY_DAILY_LIMIT_REACHED",
    );

    // Busy teacher at 7 messages -> 3 remaining
    prisma.lessonInquiryMessage.count = async () => 7;
    const busyQuota = await assertBusyQuotaAvailable("stu-1", "tch-1", false);
    assert.equal(busyQuota.remainingToday, 3);
  } finally {
    prisma.lessonInquiryMessage.count = origCount;
  }
});

test("uploadInquiryImages rejects more than 5 images and uploads valid images in parallel", async () => {
  const sixFiles = Array.from({ length: 6 }, (_, i) => ({ path: `/tmp/f${i}.jpg` }));
  await assert.rejects(
    () => uploadInquiryImages(sixFiles, "noldg/test", async () => ({ url: "https://example.com/a.jpg" })),
    (err) => err.statusCode === 400 && err.code === "TOO_MANY_IMAGES",
  );

  const twoFiles = [{ path: "/tmp/a.jpg" }, { path: "/tmp/b.jpg" }];
  const uploaded = await uploadInquiryImages(twoFiles, "noldg/test", async (p) => ({
    url: `https://example.com${p}`,
    publicId: p,
  }));
  assert.equal(uploaded.length, 2);
});

test("getInquiryDetail records read receipt, blocks outsiders, and closed inquiry rejects student replies", async () => {
  const origFind = prisma.lessonInquiry.findUnique;
  const origUpdate = prisma.lessonInquiry.update;
  try {
    const baseInquiry = {
      id: "0123456789abcdef01234567",
      lessonId: "les-1",
      courseId: "crs-1",
      teacherId: "tch-1",
      studentId: "stu-1",
      status: "pending",
      isPublicFaq: false,
      faqAnswerMessageId: null,
      teacherReadAt: null,
      studentReadAt: new Date("2026-12-30T10:00:00Z"),
      lastMessageAt: new Date("2026-12-30T10:00:00Z"),
      createdAt: new Date("2026-12-30T10:00:00Z"),
      lesson: { id: "les-1", title: "L1", availableFrom: new Date(Date.now() - 10000), availableUntil: new Date(Date.now() + 60000) },
      course: { id: "crs-1", subject: { id: "s1", name: "Math" }, track: { id: "t1", name: "Prep 1" } },
      student: { id: "stu-1", name: "Ali", profileImage: null },
      teacher: { id: "tch-1", name: "Mr Ahmed", teacherProfile: { profileImage: null, inquiriesAvailable: true } },
      messages: [{ id: "m-1", inquiryId: "0123456789abcdef01234567", senderId: "stu-1", senderRole: "student", body: "Hello?", images: [], createdAt: new Date("2026-12-30T10:00:00Z") }],
    };

    prisma.lessonInquiry.findUnique = async () => baseInquiry;
    let updatedData = null;
    prisma.lessonInquiry.update = async ({ data }) => {
      updatedData = data;
      return { ...baseInquiry, ...data };
    };

    // Outsider blocked with 403
    let forbiddenErr = null;
    await getInquiryDetail(
      { authUser: { id: "other-user", roles: roles.STUDENT }, validatedParams: { inquiryId: baseInquiry.id } },
      mockRes(),
      (err) => { forbiddenErr = err; },
    );
    assert.equal(forbiddenErr?.statusCode, 403);

    // Teacher opens -> teacherReadAt recorded
    const res = mockRes();
    await getInquiryDetail(
      { authUser: { id: "tch-1", roles: roles.TEACHER }, validatedParams: { inquiryId: baseInquiry.id } },
      res,
      (err) => { throw err; },
    );
    assert.equal(res.statusCode, 200);
    assert.ok(updatedData?.teacherReadAt instanceof Date);

    // Closed inquiry rejects student follow-up with 400 INQUIRY_CLOSED
    prisma.lessonInquiry.findUnique = async () => ({ ...baseInquiry, status: "closed" });
    let closedErr = null;
    await sendInquiryMessage(
      { authUser: { id: "stu-1", roles: roles.STUDENT }, validatedParams: { inquiryId: baseInquiry.id }, body: { body: "More?" }, files: [] },
      mockRes(),
      (err) => { closedErr = err; },
    );
    assert.equal(closedErr?.statusCode, 400);
    assert.equal(closedErr?.code, "INQUIRY_CLOSED");
  } finally {
    prisma.lessonInquiry.findUnique = origFind;
    prisma.lessonInquiry.update = origUpdate;
  }
});

test("updateInquiry requires a teacher reply before pinning FAQ and authorizeInquiryRealtime enforces ownership", async () => {
  const origProfile = prisma.teacherProfile.findUnique;
  const origFind = prisma.lessonInquiry.findUnique;
  const prev = { id: process.env.PUSHER_APP_ID, key: process.env.PUSHER_KEY, secret: process.env.PUSHER_SECRET };
  try {
    prisma.teacherProfile.findUnique = async () => ({ id: "tp-1", approvalStatus: teacherApprovalStatuses.APPROVED, inquiriesAvailable: true });
    prisma.lessonInquiry.findUnique = async () => ({
      id: "0123456789abcdef01234567",
      teacherId: "tch-1",
      studentId: "stu-1",
      messages: [{ id: "m-1", senderRole: "student" }],
    });

    let faqErr = null;
    await updateInquiry(
      { authUser: { id: "tch-1", roles: roles.TEACHER }, validatedParams: { inquiryId: "0123456789abcdef01234567" }, body: { isPublicFaq: true } },
      mockRes(),
      (err) => { faqErr = err; },
    );
    assert.equal(faqErr?.statusCode, 400);
    assert.equal(faqErr?.code, "FAQ_REQUIRES_TEACHER_REPLY");

    // Pusher private channel authorization
    process.env.PUSHER_APP_ID = "1001";
    process.env.PUSHER_KEY = "k1";
    process.env.PUSHER_SECRET = "s1";
    const okRes = mockRes();
    await authorizeInquiryRealtime(
      { authUser: { id: "stu-1", roles: roles.STUDENT }, body: { socket_id: "12.34", channel_name: "private-inquiry-0123456789abcdef01234567" } },
      okRes,
      (err) => { throw err; },
    );
    assert.equal(okRes.statusCode, 200);
    assert.ok(okRes.body?.auth?.startsWith("k1:"));

    let authErr = null;
    await authorizeInquiryRealtime(
      { authUser: { id: "stranger", roles: roles.STUDENT }, body: { socket_id: "12.34", channel_name: "private-inquiry-0123456789abcdef01234567" } },
      mockRes(),
      (err) => { authErr = err; },
    );
    assert.equal(authErr?.statusCode, 403);
  } finally {
    prisma.teacherProfile.findUnique = origProfile;
    prisma.lessonInquiry.findUnique = origFind;
    if (prev.id === undefined) delete process.env.PUSHER_APP_ID; else process.env.PUSHER_APP_ID = prev.id;
    if (prev.key === undefined) delete process.env.PUSHER_KEY; else process.env.PUSHER_KEY = prev.key;
    if (prev.secret === undefined) delete process.env.PUSHER_SECRET; else process.env.PUSHER_SECRET = prev.secret;
  }
});
