import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { savePlaybackHeartbeat } from "../src/modules/learning/learning.controller.js";
import {
  getTeacherStudentDetail,
  listTeacherStudents,
} from "../src/modules/teacher-students/teacher-students.controller.js";
import {
  hasAssessmentEntitlement,
  validateAssessmentSettings,
} from "../src/modules/assessment/assessment.utils.js";
import { getStudentDashboard } from "../src/modules/dashboard/dashboard.controller.js";
import { updateAssessment } from "../src/modules/assessment/assessment.controller.js";
import { createLessonInquiry } from "../src/modules/inquiry/inquiry.controller.js";
import { formatPublicFaqDto } from "../src/modules/inquiry/inquiry.utils.js";
import {
  assessmentStatuses,
  assessmentTargetModes,
  assessmentTypes,
  inquiryStatuses,
  lessonStatuses,
  teacherApprovalStatuses,
} from "../src/utils/constant/enum.js";

const mockRes = () => ({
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

test("savePlaybackHeartbeat credits 2x speed, mid-interval speed change, final onEnded, and custom quiz threshold while blocking skips", async () => {
  const oldTx = prisma.$transaction;
  const now = Date.now();
  const lesson = {
    id: "lsn-2x",
    courseId: "crs-1",
    status: lessonStatuses.PUBLISHED,
    isFree: true,
    prerequisiteLessonId: null,
    availableFrom: new Date(now - 60_000),
    availableUntil: new Date(now + 3600_000),
    video: { publicId: "vid-2x", duration: 100 },
  };
  let storedProgress = { durationSeconds: 100, watchedSeconds: 0, lastPosition: 0, watchedRanges: [] };
  let storedSession = {
    id: "sess-2x",
    studentId: "stu-1",
    lessonId: "lsn-2x",
    videoPublicId: "vid-2x",
    durationSeconds: 100,
    authSessionVersion: 1,
    deviceId: "dev-1",
    status: "active",
    lastSequence: 0,
    lastPosition: 0,
    playbackRate: 1,
    isPlaying: true,
    timeBudgetSeconds: 0,
    lastHeartbeatAt: new Date(now - 10_000),
    expiresAt: new Date(now + 120_000),
  };

  try {
    prisma.$transaction = async (cb) =>
      cb({
        playbackSession: {
          findFirst: async () => ({ ...storedSession }),
          updateMany: async ({ data }) => {
            storedSession = { ...storedSession, ...data };
            return { count: 1 };
          },
        },
        lesson: { findUnique: async () => lesson },
        user: { findUnique: async () => ({ trackId: "trk-1" }) },
        course: { findUnique: async () => ({ trackId: "trk-1" }) },
        assessment: { findFirst: async () => ({ requiredWatchPercentage: 50 }) },
        lessonProgress: {
          findUnique: async () => ({ ...storedProgress }),
          update: async ({ data }) => {
            storedProgress = { ...storedProgress, ...data };
            return { ...storedProgress };
          },
        },
      });

    // 1. Mid-interval speed switch from 1x -> 2x with 1.0s network jitter (21s in 10s wall clock) MUST credit!
    const res1 = mockRes();
    await savePlaybackHeartbeat(
      {
        authUser: { id: "stu-1", sessionVersion: 1, activeDeviceId: "dev-1" },
        validatedParams: { sessionId: "sess-2x" },
        body: { sequence: 1, positionSeconds: 21, playbackRate: 2, isPlaying: true },
      },
      res1,
    );
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.data.creditedSeconds, 21);
    assert.equal(res1.body.watchedPercent, 21);
    assert.equal(res1.body.thresholdReached, false);

    // 2. Scrubbing/skipping ahead (+40s in 10s wall clock at 2x = impossible) MUST NOT credit!
    storedSession.lastHeartbeatAt = new Date(Date.now() - 10_000);
    const resSkip = mockRes();
    await savePlaybackHeartbeat(
      {
        authUser: { id: "stu-1", sessionVersion: 1, activeDeviceId: "dev-1" },
        validatedParams: { sessionId: "sess-2x" },
        body: { sequence: 2, positionSeconds: 61, playbackRate: 2, isPlaying: true },
      },
      resSkip,
    );
    assert.equal(resSkip.body.data.creditedSeconds, 0);
    assert.equal(resSkip.body.watchedPercent, 21);

    // 3. Normal 2x chunk (+20s in 10s) + short final onEnded heartbeat (isPlaying: false after 1.5s) unlocks 50% custom quiz!
    storedSession.lastPosition = 21;
    storedSession.lastHeartbeatAt = new Date(Date.now() - 14_000);
    const res2 = mockRes();
    await savePlaybackHeartbeat(
      {
        authUser: { id: "stu-1", sessionVersion: 1, activeDeviceId: "dev-1" },
        validatedParams: { sessionId: "sess-2x" },
        body: { sequence: 3, positionSeconds: 48, playbackRate: 2, isPlaying: true },
      },
      res2,
    );
    assert.equal(res2.body.watchedPercent, 48);
    assert.equal(res2.body.thresholdReached, false);

    // Final onEnded heartbeat only 1.5s after previous heartbeat (would have been 429 before!)
    storedSession.lastHeartbeatAt = new Date(Date.now() - 1500);
    const resEnd = mockRes();
    await savePlaybackHeartbeat(
      {
        authUser: { id: "stu-1", sessionVersion: 1, activeDeviceId: "dev-1" },
        validatedParams: { sessionId: "sess-2x" },
        body: { sequence: 4, positionSeconds: 51, playbackRate: 2, isPlaying: false },
      },
      resEnd,
    );
    assert.equal(resEnd.statusCode, 200);
    assert.equal(resEnd.body.watchedPercent, 51);
    assert.equal(resEnd.body.thresholdReached, true);
  } finally {
    prisma.$transaction = oldTx;
  }
});

test("teacher students list and detail include free-lesson students (progress / attempts / inquiries) with zero PII", async () => {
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
    prisma.lessonInquiry.findMany,
  ];
  const now = new Date();
  let capturedWhere = null;
  try {
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.platformSettings.findUnique = async () => ({ quizUnlockWatchPercentage: 75 });
    prisma.course.findMany = async () => [
      {
        id: "crs1",
        subject: { name: "Social Studies" },
        track: { name: "Prep 1" },
        lessons: [{ id: "lsn-free", isFree: true, video: { publicId: "vf1", duration: 100 } }],
      },
    ];
    prisma.user.findMany = async ({ where }) => {
      capturedWhere = where;
      return [
        {
          id: "stu-free",
          name: "Farah",
          track: { id: "trk1", name: "Prep 1" },
          studentProductAccess: [],
          studentOrders: [],
          lessonProgress: [{ updatedAt: now, lesson: { courseId: "crs1" } }],
          playbackSessions: [],
          assessmentAttempts: [],
          studentInquiries: [],
        },
      ];
    };

    const listRes = mockRes();
    await listTeacherStudents(
      { authUser: { id: "tch1", roles: "teacher" }, validatedQuery: { page: 1, pageSize: 20 } },
      listRes,
    );
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.total, 1);
    assert.equal(listRes.body.items[0].displayName, "Farah");
    assert.equal(listRes.body.items[0].courses[0].id, "crs1");
    assert.equal(capturedWhere.OR.length, 5);
    assert.equal("phone" in listRes.body.items[0], false);

    prisma.user.findFirst = async () => ({ id: "stu-free", name: "Farah", track: { id: "trk1", name: "Prep 1" } });
    prisma.productAccess.findMany = async () => [];
    prisma.order.findMany = async () => [];
    prisma.lessonProgress.findMany = async () => [
      {
        lessonId: "lsn-free",
        videoPublicId: "vf1",
        durationSeconds: 100,
        watchedSeconds: 80,
        updatedAt: now,
        lesson: { courseId: "crs1" },
      },
    ];
    prisma.playbackSession.findMany = async () => [];
    prisma.assessmentAttempt.findMany = async () => [];
    prisma.lessonInquiry.findMany = async () => [];

    const detailRes = mockRes();
    await getTeacherStudentDetail(
      { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { studentId: "stu-free" } },
      detailRes,
      (err) => {
        if (err) throw err;
      },
    );
    assert.equal(detailRes.statusCode, 200);
    assert.equal(detailRes.body.courses.length, 1);
    assert.equal(detailRes.body.courses[0].lessonsWatched, 1);
    assert.equal(detailRes.body.courses[0].progressPercent, 100);
    assert.equal(detailRes.body.purchases.length, 0);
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
      prisma.lessonInquiry.findMany,
    ] = originals;
  }
});

test("all_track_students grants free track exam access while paid course exam is hidden from free student dashboard", async () => {
  const tx = {
    course: { findUnique: async () => ({ trackId: "trk1" }) },
    user: { findUnique: async ({ where }) => ({ trackId: where.id === "stu-same" ? "trk1" : "trk2" }) },
    productAccess: { findFirst: async () => null },
  };
  const freeExam = {
    id: "ex-free",
    courseId: "crs1",
    type: assessmentTypes.EXAM,
    targetMode: assessmentTargetModes.ALL_TRACK_STUDENTS,
    opensAt: new Date("2026-01-01T00:00:00Z"),
    closesAt: new Date("2026-01-02T00:00:00Z"),
    durationMinutes: 30,
  };
  await validateAssessmentSettings(freeExam, tx, 5);
  assert.equal(await hasAssessmentEntitlement("stu-same", freeExam, tx), true);
  assert.equal(await hasAssessmentEntitlement("stu-other", freeExam, tx), false);

  // Dashboard hides paid-only exam for free-lesson student while showing all_track_students free exam!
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
    prisma.user.findUnique = async () => ({ id: "stu-same", name: "Ali", trackId: "trk1", track: { id: "trk1", name: "Prep 1" } });
    prisma.platformSettings.findUnique = async () => ({ quizUnlockWatchPercentage: 75 });
    prisma.productAccess.findMany = async () => [];
    prisma.order.findMany = async () => [];
    prisma.lessonProgress.findMany = async () => [];
    prisma.assessmentAttempt.findMany = async () => [];
    prisma.lesson.findMany = async () => [
      {
        id: "lsn-free",
        courseId: "crs1",
        title: "Free Lesson",
        isFree: true,
        requiredWatchPercentage: 75,
        availableFrom: new Date(now - 3600_000),
        availableUntil: new Date(now + 3600_000),
        video: null,
        course: { id: "crs1", teacherId: "t1", teacher: { id: "t1", name: "Mr A", teacherProfile: null } },
      },
    ];
    prisma.assessment.findMany = async () => [
      {
        id: "ex-paid",
        courseId: "crs1",
        lessonId: null,
        title: "Paid Course Exam",
        type: assessmentTypes.EXAM,
        targetMode: assessmentTargetModes.ALL_COURSE_STUDENTS,
        opensAt: new Date(now - 1000),
        closesAt: new Date(now + 3600_000),
        createdAt: new Date(now - 2000),
      },
      {
        id: "ex-free",
        courseId: "crs1",
        lessonId: null,
        title: "Free Track Exam",
        type: assessmentTypes.EXAM,
        targetMode: assessmentTargetModes.ALL_TRACK_STUDENTS,
        opensAt: new Date(now - 1000),
        closesAt: new Date(now + 3600_000),
        createdAt: new Date(now - 2000),
      },
    ];
    const dashRes = mockRes();
    const payload = await getStudentDashboard({ authUser: { id: "stu-same", name: "Ali" } }, dashRes);
    assert.deepEqual(
      payload.upcomingAssessments.map((item) => item.id),
      ["ex-free"],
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

test("createLessonInquiry continues open thread per student+lesson and formatPublicFaqDto pairs pinned reply with preceding student message", async () => {
  const faq = formatPublicFaqDto({
    id: "inq-thread",
    lessonId: "lsn-1",
    faqAnswerMessageId: "m-4",
    messages: [
      { id: "m-1", senderRole: "student", body: "First question", images: [], createdAt: new Date("2026-12-30T10:00:00Z") },
      { id: "m-2", senderRole: "teacher", body: "First answer", images: [], createdAt: new Date("2026-12-30T10:01:00Z") },
      { id: "m-3", senderRole: "student", body: "Second question about equations", images: [], createdAt: new Date("2026-12-30T10:05:00Z") },
      { id: "m-4", senderRole: "teacher", body: "Second answer explaining equations", images: [], createdAt: new Date("2026-12-30T10:06:00Z") },
    ],
  });
  assert.equal(faq.questionBody, "Second question about equations");
  assert.equal(faq.answerBody, "Second answer explaining equations");

  const originals = [
    prisma.user.findUnique,
    prisma.lesson.findFirst,
    prisma.$transaction,
  ];
  let createdNewThread = false;
  let appendedToId = null;
  try {
    const now = new Date();
    prisma.user.findUnique = async () => ({ id: "stu-1", name: "Farah", trackId: "trk-1" });
    prisma.lesson.findFirst = async () => ({
      id: "lsn-1",
      courseId: "crs-1",
      title: "Lesson 1",
      isFree: true,
      availableFrom: new Date(now.getTime() - 60_000),
      availableUntil: new Date(now.getTime() + 60_000),
      course: {
        id: "crs-1",
        trackId: "trk-1",
        teacherId: "tch-1",
        subject: { id: "sub-1", name: "History" },
        track: { id: "trk-1", name: "Prep 1" },
        teacher: {
          id: "tch-1",
          name: "Mr Ahmed",
          teacherProfile: { approvalStatus: teacherApprovalStatuses.APPROVED, inquiriesAvailable: true },
        },
      },
    });
    prisma.$transaction = async (cb) =>
      cb({
        lessonInquiry: {
          findFirst: async () => ({ id: "inq-open-1" }),
          create: async () => {
            createdNewThread = true;
            return null;
          },
          update: async ({ where }) => {
            appendedToId = where.id;
            return {
              id: where.id,
              lessonId: "lsn-1",
              courseId: "crs-1",
              teacherId: "tch-1",
              studentId: "stu-1",
              status: inquiryStatuses.PENDING,
              isPublicFaq: false,
              faqAnswerMessageId: null,
              studentReadAt: now,
              teacherReadAt: null,
              lastMessageAt: now,
              createdAt: now,
              updatedAt: now,
              lesson: { id: "lsn-1", title: "Lesson 1" },
              course: { id: "crs-1", subject: { id: "sub-1", name: "History" }, track: { id: "trk-1", name: "Prep 1" } },
              student: { id: "stu-1", name: "Farah", profileImage: null },
              teacher: { id: "tch-1", name: "Mr Ahmed", teacherProfile: { profileImage: null } },
              messages: [
                { id: "m-1", inquiryId: where.id, senderId: "stu-1", senderRole: "student", body: "Old q", images: [], createdAt: now },
                { id: "m-2", inquiryId: where.id, senderId: "stu-1", senderRole: "student", body: "Follow up q", images: [], createdAt: now },
              ],
            };
          },
        },
        lessonInquiryMessage: {
          create: async ({ data }) => ({ id: "m-2", ...data, createdAt: now }),
        },
        user: { findMany: async () => [] },
      });

    const res = mockRes();
    await createLessonInquiry(
      {
        authUser: { id: "stu-1", roles: "student" },
        validatedParams: { lessonId: "lsn-1" },
        body: { body: "Follow up q" },
        files: [],
      },
      res,
      (err) => {
        if (err) throw err;
      },
    );
    assert.equal(res.statusCode, 200);
    assert.equal(createdNewThread, false);
    assert.equal(appendedToId, "inq-open-1");
    assert.equal(res.body.data.inquiry.id, "inq-open-1");
    assert.equal(res.body.data.messages.length, 2);
  } finally {
    [prisma.user.findUnique, prisma.lesson.findFirst, prisma.$transaction] = originals;
  }
});

test("updateAssessment allows full edit on published exam/homework/quiz with 0 attempts and locks once started or closed", async () => {
  const oldTx = prisma.$transaction;
  let current = null;
  let queuedFanout = null;
  const futureStart = new Date(Date.now() + 60 * 60 * 1000);
  const futureEnd = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const laterEnd = new Date(Date.now() + 5 * 60 * 60 * 1000);
  try {
    prisma.$transaction = async (cb) =>
      cb({
        assessment: {
          findUnique: async () => current,
          update: async ({ data }) => {
            current = {
              ...current,
              ...data,
              questions: data.questions?.create
                ? data.questions.create.map((q, idx) => ({ id: `aq-${idx}`, ...q }))
                : current.questions,
            };
            return current;
          },
        },
        teacherProfile: { findFirst: async () => ({ id: "tp1" }) },
        question: {
          findMany: async ({ where }) =>
            where.id.in.map((id) => ({
              id,
              text: `Question ${id}`,
              type: "multiple_choice",
              options: [{ text: "A" }, { text: "B" }],
              correctAnswer: 0,
              explanation: "",
              imageUrl: null,
            })),
        },
        lesson: { findFirst: async () => ({ id: "lsn1", courseId: "crs1" }) },
        course: { findUnique: async () => ({ teacherId: "tch1" }) },
        user: { findMany: async () => [] },
        notification: { createMany: async () => ({ count: 0 }) },
        notificationFanout: {
          upsert: async ({ create }) => {
            queuedFanout = create;
            return create;
          },
        },
      });

    // 1. Published exam with 0 attempts -> full edit allowed (title + targetMode=all_track_students + questions) + triggers free fanout
    current = {
      id: "ex-pub-0",
      teacherId: "tch1",
      courseId: "crs1",
      lessonId: null,
      type: assessmentTypes.EXAM,
      title: "Original Published Exam",
      status: assessmentStatuses.PUBLISHED,
      opensAt: futureStart,
      closesAt: futureEnd,
      durationMinutes: 45,
      maxAttempts: 1,
      shuffle: true,
      showResults: "immediate",
      targetMode: assessmentTargetModes.ALL_COURSE_STUDENTS,
      targetStudentIds: [],
      questions: [{ id: "aq1", sourceQuestionId: "q1" }],
      _count: { attempts: 0 },
    };
    const examRes = mockRes();
    await updateAssessment(
      {
        authUser: { id: "tch1", roles: "teacher" },
        validatedParams: { assessmentId: "ex-pub-0" },
        body: {
          title: "Updated Free Exam",
          targetMode: assessmentTargetModes.ALL_TRACK_STUDENTS,
          studentIds: [],
          questionIds: ["q1", "q2"],
        },
      },
      examRes,
    );
    assert.equal(examRes.statusCode, 200);
    assert.equal(examRes.body.data.title, "Updated Free Exam");
    assert.equal(examRes.body.data.targetMode, assessmentTargetModes.ALL_TRACK_STUDENTS);
    assert.deepEqual(examRes.body.data.questionIds, ["q1", "q2"]);
    assert.equal(queuedFanout?.eventKey, "assessment_opened_free:ex-pub-0");
    assert.equal(queuedFanout?.payload?.isFree, true);

    // 2. Published homework with 0 attempts -> full edit allowed
    queuedFanout = null;
    current = {
      id: "hw-pub-0",
      teacherId: "tch1",
      courseId: "crs1",
      lessonId: null,
      type: assessmentTypes.HOMEWORK,
      title: "Original HW",
      status: assessmentStatuses.PUBLISHED,
      opensAt: futureStart,
      closesAt: futureEnd,
      durationMinutes: null,
      maxAttempts: 1,
      shuffle: true,
      showResults: "immediate",
      targetMode: assessmentTargetModes.ALL_COURSE_STUDENTS,
      targetStudentIds: [],
      questions: [{ id: "aq1", sourceQuestionId: "q1" }],
      _count: { attempts: 0 },
    };
    const hwRes = mockRes();
    await updateAssessment(
      {
        authUser: { id: "tch1", roles: "teacher" },
        validatedParams: { assessmentId: "hw-pub-0" },
        body: { title: "Free Track HW", targetMode: assessmentTargetModes.ALL_TRACK_STUDENTS, studentIds: [] },
      },
      hwRes,
    );
    assert.equal(hwRes.statusCode, 200);
    assert.equal(hwRes.body.data.targetMode, assessmentTargetModes.ALL_TRACK_STUDENTS);
    assert.equal(queuedFanout?.eventKey, "assessment_opened_free:hw-pub-0");

    // 3. Published quiz with 0 attempts -> full edit allowed
    current = {
      id: "qz-pub-0",
      teacherId: "tch1",
      courseId: "crs1",
      lessonId: "lsn1",
      type: assessmentTypes.QUIZ,
      title: "Original Quiz",
      status: assessmentStatuses.PUBLISHED,
      opensAt: null,
      closesAt: null,
      durationMinutes: null,
      maxAttempts: 1,
      requiredWatchPercentage: 75,
      shuffle: true,
      showResults: "immediate",
      targetMode: assessmentTargetModes.ALL_COURSE_STUDENTS,
      targetStudentIds: [],
      questions: [{ id: "aq1", sourceQuestionId: "q1" }],
      _count: { attempts: 0 },
    };
    const qzRes = mockRes();
    await updateAssessment(
      {
        authUser: { id: "tch1", roles: "teacher" },
        validatedParams: { assessmentId: "qz-pub-0" },
        body: { title: "Edited Quiz", requiredWatchPercentage: 60 },
      },
      qzRes,
    );
    assert.equal(qzRes.statusCode, 200);
    assert.equal(qzRes.body.data.title, "Edited Quiz");
    assert.equal(qzRes.body.data.requiredWatchPercentage, 60);

    // 4. Published exam with >=1 attempts -> rejects title/targetMode edit, allows extending windowEnd only
    current = {
      ...current,
      id: "ex-started",
      lessonId: null,
      type: assessmentTypes.EXAM,
      opensAt: futureStart,
      closesAt: futureEnd,
      durationMinutes: 45,
      _count: { attempts: 2 },
    };
    await assert.rejects(
      updateAssessment(
        {
          authUser: { id: "tch1", roles: "teacher" },
          validatedParams: { assessmentId: "ex-started" },
          body: { title: "Blocked Rename" },
        },
        mockRes(),
      ),
      (err) => err.code === "ASSESSMENT_LOCKED" && err.statusCode === 409,
    );
    const extRes = mockRes();
    await updateAssessment(
      {
        authUser: { id: "tch1", roles: "teacher" },
        validatedParams: { assessmentId: "ex-started" },
        body: { windowEnd: laterEnd.toISOString() },
      },
      extRes,
    );
    assert.equal(extRes.statusCode, 200);
    assert.equal(extRes.body.data.windowEnd, laterEnd.toISOString());

    // 5. Closed exam with 0 attempts -> remains locked
    current = { ...current, status: assessmentStatuses.CLOSED, _count: { attempts: 0 } };
    await assert.rejects(
      updateAssessment(
        {
          authUser: { id: "tch1", roles: "teacher" },
          validatedParams: { assessmentId: "ex-started" },
          body: { title: "Cannot edit closed" },
        },
        mockRes(),
      ),
      (err) => err.code === "ASSESSMENT_LOCKED" && err.statusCode === 409,
    );
  } finally {
    prisma.$transaction = oldTx;
  }
});
