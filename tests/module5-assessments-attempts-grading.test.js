import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import {
  archiveQuestion,
  createQuestion,
  deleteQuestion,
  formatQuestion,
  restoreQuestion,
} from "../src/modules/question/question.controller.js";
import {
  archiveAssessment,
  createAssessment,
  getAssessmentAttempts,
  getCourseAssessmentStudents,
  updateAssessment,
} from "../src/modules/assessment/assessment.controller.js";
import { hasAssessmentEntitlement, loadStudentEntitlementCourseSet } from "../src/modules/assessment/assessment.utils.js";
import {
  buildFrozenAttemptQuestions,
  finalizeAttempt,
  formatStudentAttemptDetail,
  formatSubmitResponse,
  formatTeacherAttemptDetail,
  saveAttemptAnswers,
} from "../src/modules/attempt/attempt.utils.js";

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

test("question bank supports target MCQ images, metadata, archive/restore, and blocks deleting used questions", async () => {
  const originals = [
    prisma.teacherProfile.findFirst,
    prisma.user.findFirst,
    prisma.question.create,
    prisma.question.findFirst,
    prisma.question.update,
    prisma.question.delete,
    prisma.assessmentQuestion.findFirst,
  ];
  let stored;
  let usedRow = null;
  try {
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.user.findFirst = async () => ({ id: "tch1" });
    prisma.question.create = async ({ data }) => {
      stored = { id: "q1", ...data };
      return stored;
    };
    prisma.question.findFirst = async () => stored;
    prisma.question.update = async ({ data }) => {
      stored = { ...stored, ...data };
      return stored;
    };
    prisma.question.delete = async () => stored;
    prisma.assessmentQuestion.findFirst = async () => usedRow;

    const createRes = makeRes();
    await createQuestion(
      {
        authUser: { id: "tch1", roles: "teacher" },
        body: {
          type: "multiple_choice",
          text: "Which number is prime?",
          imageUrl: "https://res.cloudinary.com/demo/image/upload/q.png",
          options: [
            { text: "4" },
            { text: "7", imageUrl: "https://res.cloudinary.com/demo/image/upload/opt.png" },
          ],
          correctIndex: 1,
          explanation: "7 has only two positive divisors.",
          subjectId: "1234567890abcdef12345678",
          difficulty: "easy",
          status: "active",
        },
      },
      createRes,
      nextThrow
    );
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.data.type, "multiple_choice");
    assert.equal(createRes.body.data.correctIndex, 1);
    assert.equal(createRes.body.data.difficulty, "easy");
    assert.equal(createRes.body.data.status, "active");
    assert.equal(createRes.body.data.imageUrl, "https://res.cloudinary.com/demo/image/upload/q.png");
    assert.equal(createRes.body.data.options[1].imageUrl, "https://res.cloudinary.com/demo/image/upload/opt.png");

    const archiveRes = makeRes();
    await archiveQuestion(
      { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { questionId: "q1" } },
      archiveRes,
      nextThrow
    );
    assert.equal(archiveRes.body.data.status, "archived");

    const restoreRes = makeRes();
    await restoreQuestion(
      { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { questionId: "q1" } },
      restoreRes,
      nextThrow
    );
    assert.equal(restoreRes.body.data.status, "active");

    usedRow = { id: "aq1" };
    await assert.rejects(
      deleteQuestion(
        { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { questionId: "q1" } },
        makeRes(),
        nextThrow
      ),
      (err) => err.code === "QUESTION_IN_USE" && err.statusCode === 409
    );

    const legacyEssay = formatQuestion({ id: "q-essay", text: "Explain", type: "essay", options: [], correctAnswer: null });
    assert.equal(legacyEssay.supported, false);
    assert.equal(legacyEssay.legacyType, "essay");
  } finally {
    [
      prisma.teacherProfile.findFirst,
      prisma.user.findFirst,
      prisma.question.create,
      prisma.question.findFirst,
      prisma.question.update,
      prisma.question.delete,
      prisma.assessmentQuestion.findFirst,
    ] = originals;
  }
});

test("assessment validation emits NO_QUESTIONS, POOL_TOO_SMALL, ASSESSMENT_WINDOW_INVALID, TARGET_STUDENT_INVALID, and ASSESSMENT_LOCKED", async () => {
  const oldTx = prisma.$transaction;
  const start = new Date("2026-12-10T08:00:00.000Z");
  const end = new Date("2026-12-10T10:00:00.000Z");
  let existingAssessment;
  try {
    prisma.$transaction = async (cb) =>
      cb({
        course: { findUnique: async () => ({ id: "crs1", teacherId: "tch1" }) },
        teacherProfile: { findFirst: async () => ({ id: "tp1" }) },
        platformSettings: { findUnique: async () => ({ quizUnlockWatchPercentage: 75 }) },
        productAccess: { findMany: async () => [{ studentId: "stu-enrolled" }] },
        question: { findMany: async () => [{ id: "q1", text: "T", type: "single_choice", options: [{ text: "A" }, { text: "B" }], correctAnswer: 0 }] },
        assessment: {
          findUnique: async () => existingAssessment,
          update: async ({ data }) => ({ ...existingAssessment, ...data }),
        },
      });

    await assert.rejects(
      createAssessment(
        {
          authUser: { id: "tch1", roles: "teacher" },
          body: {
            type: "exam",
            courseId: "crs1",
            title: "Exam",
            questionIds: [],
            windowStart: start.toISOString(),
            windowEnd: end.toISOString(),
            durationMinutes: 60,
            maxAttempts: 1,
          },
        },
        makeRes()
      ),
      (err) => err.code === "NO_QUESTIONS" && err.statusCode === 400
    );

    await assert.rejects(
      createAssessment(
        {
          authUser: { id: "tch1", roles: "teacher" },
          body: {
            type: "exam",
            courseId: "crs1",
            title: "Exam",
            questionIds: ["q1"],
            randomCount: 5,
            windowStart: start.toISOString(),
            windowEnd: end.toISOString(),
            durationMinutes: 60,
            maxAttempts: 1,
          },
        },
        makeRes()
      ),
      (err) => err.code === "POOL_TOO_SMALL" && err.statusCode === 400
    );

    await assert.rejects(
      createAssessment(
        {
          authUser: { id: "tch1", roles: "teacher" },
          body: {
            type: "exam",
            courseId: "crs1",
            title: "Exam",
            questionIds: ["q1"],
            windowStart: end.toISOString(),
            windowEnd: start.toISOString(),
            durationMinutes: 60,
            maxAttempts: 1,
          },
        },
        makeRes()
      ),
      (err) => err.code === "ASSESSMENT_WINDOW_INVALID" && err.statusCode === 400
    );

    await assert.rejects(
      createAssessment(
        {
          authUser: { id: "tch1", roles: "teacher" },
          body: {
            type: "exam",
            courseId: "crs1",
            title: "Exam",
            questionIds: ["q1"],
            windowStart: start.toISOString(),
            windowEnd: end.toISOString(),
            durationMinutes: 60,
            maxAttempts: 1,
            targetMode: "selected_students",
            studentIds: ["stu-not-in-course"],
          },
        },
        makeRes()
      ),
      (err) => err.code === "TARGET_STUDENT_INVALID" && err.statusCode === 400
    );

    // Locked assessment after first attempt: rejects title edit, allows extending windowEnd, blocks archive
    existingAssessment = {
      id: "ass1",
      teacherId: "tch1",
      courseId: "crs1",
      type: "exam",
      title: "Locked Exam",
      status: "published",
      opensAt: start,
      closesAt: end,
      durationMinutes: 60,
      maxAttempts: 1,
      questions: [{ id: "aq1", sourceQuestionId: "q1" }],
      _count: { attempts: 1 },
    };

    await assert.rejects(
      updateAssessment(
        { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { assessmentId: "ass1" }, body: { title: "New Title" } },
        makeRes()
      ),
      (err) => err.code === "ASSESSMENT_LOCKED" && err.statusCode === 409
    );

    const extRes = makeRes();
    await updateAssessment(
      {
        authUser: { id: "tch1", roles: "teacher" },
        validatedParams: { assessmentId: "ass1" },
        body: { windowEnd: "2026-12-10T12:00:00.000Z" },
      },
      extRes
    );
    assert.equal(extRes.statusCode, 200);
    assert.equal(extRes.body.data.windowEnd, "2026-12-10T12:00:00.000Z");

    await assert.rejects(
      archiveAssessment(
        { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { assessmentId: "ass1" } },
        makeRes()
      ),
      (err) => err.code === "ASSESSMENT_LOCKED" && err.statusCode === 409
    );
  } finally {
    prisma.$transaction = oldTx;
  }
});

test("course students endpoint returns strictly { id, name } without contact PII", async () => {
  const originals = [prisma.course.findUnique, prisma.teacherProfile.findFirst, prisma.productAccess.findMany, prisma.user.findMany];
  try {
    prisma.course.findUnique = async () => ({ id: "crs1", teacherId: "tch1" });
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.productAccess.findMany = async () => [{ studentId: "stu1" }];
    prisma.user.findMany = async ({ select }) => {
      assert.deepEqual(select, { id: true, name: true });
      return [{ id: "stu1", name: "Salma" }];
    };
    const res = makeRes();
    await getCourseAssessmentStudents(
      { authUser: { id: "tch1", roles: "teacher" }, validatedParams: { courseId: "crs1" } },
      res,
      nextThrow
    );
    assert.deepEqual(res.body, { items: [{ id: "stu1", name: "Salma" }] });
  } finally {
    [prisma.course.findUnique, prisma.teacherProfile.findFirst, prisma.productAccess.findMany, prisma.user.findMany] = originals;
  }
});

test("frozen attempt snapshot samples randomCount, preserves valid correctIndex after shuffle, and enforces resultsVisible gating", () => {
  const assessment = {
    id: "ass1",
    title: "Midterm",
    type: "exam",
    status: "published",
    randomCount: 2,
    shuffle: true,
    showResults: "after_close",
    closesAt: new Date("2026-12-20T10:00:00.000Z"),
    maxTabLeaves: 2,
    questions: [
      { id: "aq1", position: 0, text: "Q1", type: "single_choice", options: [{ text: "A1" }, { text: "B1" }], correctAnswer: 1, explanation: "B1 is right", points: 1 },
      { id: "aq2", position: 1, text: "Q2", type: "single_choice", options: [{ text: "A2" }, { text: "B2" }], correctAnswer: 0, explanation: "A2 is right", points: 1 },
      { id: "aq3", position: 2, text: "Q3", type: "single_choice", options: [{ text: "A3" }, { text: "B3" }], correctAnswer: 1, explanation: "B3 is right", points: 1 },
    ],
  };

  const frozen = buildFrozenAttemptQuestions(assessment);
  assert.equal(frozen.length, 2);
  for (const item of frozen) {
    assert.ok(item.correctIndex >= 0 && item.correctIndex < item.options.length);
    const original = assessment.questions.find((q) => q.id === item.id);
    assert.equal(item.options[item.correctIndex].text, original.options[original.correctAnswer].text);
  }

  const nowBeforeClose = new Date("2026-12-19T10:00:00.000Z");
  const nowAfterClose = new Date("2026-12-21T10:00:00.000Z");
  const attempt = {
    id: "att1",
    assessmentId: "ass1",
    studentId: "stu1",
    student: { id: "stu1", name: "Mona" },
    status: "graded",
    score: 2,
    totalPoints: 2,
    lastSequence: 1,
    tabLeaves: 1,
    suspicious: false,
    startedAt: new Date("2026-12-19T09:00:00.000Z"),
    submittedAt: new Date("2026-12-19T09:30:00.000Z"),
    submissionReason: "manual",
    assessment,
    frozenQuestions: frozen,
    answers: frozen.map((q) => ({ assessmentQuestionId: q.id, answer: q.correctIndex })),
  };

  // Before close: score, total, and review MUST be omitted
  const hiddenSubmit = formatSubmitResponse(attempt, nowBeforeClose);
  assert.equal(hiddenSubmit.resultsVisible, false);
  assert.equal(hiddenSubmit.score, undefined);
  assert.equal(hiddenSubmit.total, undefined);
  assert.equal(hiddenSubmit.resultsAvailableAt, "2026-12-20T10:00:00.000Z");

  const hiddenDetail = formatStudentAttemptDetail(attempt, nowBeforeClose);
  assert.equal(hiddenDetail.resultsVisible, false);
  assert.equal(hiddenDetail.score, undefined);
  assert.equal(hiddenDetail.review, undefined);

  // After close: score, total, and review with correctIndex + explanation are visible
  const visibleDetail = formatStudentAttemptDetail(attempt, nowAfterClose);
  assert.equal(visibleDetail.resultsVisible, true);
  assert.equal(visibleDetail.score, 2);
  assert.equal(visibleDetail.total, 2);
  assert.equal(visibleDetail.review.length, 2);
  assert.ok(typeof visibleDetail.review[0].correctIndex === "number");
  assert.equal("correctIndex" in visibleDetail.review[0].question, false);

  // Teacher frozen detail exposes full QuestionSchema + selectedIndex
  const teacherDetail = formatTeacherAttemptDetail(attempt);
  assert.equal(teacherDetail.questions.length, 2);
  assert.equal(teacherDetail.questions[0].question.type, "multiple_choice");
  assert.equal(teacherDetail.questions[0].selectedIndex, teacherDetail.questions[0].question.correctIndex);
});

test("saveAttemptAnswers is idempotent on duplicate sequence, rejects gaps with SEQUENCE_CONFLICT, and auto-submits on maxTabLeaves", async () => {
  const baseAttempt = {
    id: "att1",
    assessmentId: "ass1",
    studentId: "stu1",
    status: "in_progress",
    lastSequence: 2,
    tabLeaves: 1,
    suspicious: false,
    startedAt: new Date(),
    expiresAt: new Date(Date.now() + 3600000),
    assessment: {
      id: "ass1",
      teacherId: "tch1",
      title: "Exam",
      status: "published",
      maxTabLeaves: 2,
      showResults: "immediate",
    },
    frozenQuestions: [
      { id: "aq1", position: 0, text: "Q1", type: "single_choice", options: [{ text: "A" }, { text: "B" }], correctIndex: 1, points: 1 },
    ],
    answers: [{ id: "ans1", assessmentQuestionId: "aq1", answer: 0, question: { id: "aq1", type: "single_choice", options: [{ text: "A" }, { text: "B" }], correctAnswer: 1, points: 1 } }],
  };

  // Duplicate sequence (<= lastSequence) returns idempotently without DB write
  const dup = await saveAttemptAnswers(baseAttempt, { sequence: 2, answers: [{ questionId: "aq1", selectedIndex: 1 }] }, {});
  assert.equal(dup.idempotent, true);
  assert.equal(dup.autoSubmitted, false);

  // Gap sequence (> lastSequence + 1) throws SEQUENCE_CONFLICT
  await assert.rejects(
    saveAttemptAnswers(baseAttempt, { sequence: 4, answers: [{ questionId: "aq1", selectedIndex: 1 }] }, {}),
    (err) => err.code === "SEQUENCE_CONFLICT" && err.statusCode === 409
  );

  // Reaching maxTabLeaves auto-submits attempt and marks suspicious
  let finalStatus = "in_progress";
  let finalReason = null;
  const mockTx = {
    assessmentAttempt: {
      updateMany: async ({ data }) => {
        if (data.status) finalStatus = data.status;
        if (data.submissionReason) finalReason = data.submissionReason;
        return { count: 1 };
      },
      update: async ({ data }) => {
        if (data.status) finalStatus = data.status;
        return data;
      },
      findUnique: async () => ({
        ...baseAttempt,
        lastSequence: 3,
        tabLeaves: 2,
        suspicious: true,
        status: finalStatus,
        submissionReason: finalReason,
      }),
    },
    assessmentAnswer: { update: async () => ({}) },
    notification: { createMany: async () => ({}) },
    notificationFanout: { upsert: async () => ({}) },
    user: { findMany: async () => [] },
  };
  const autoRes = await saveAttemptAnswers(
    baseAttempt,
    { sequence: 3, answers: [{ questionId: "aq1", selectedIndex: 1 }], tabLeaves: 2 },
    mockTx
  );
  assert.equal(autoRes.autoSubmitted, true);
  assert.equal(finalReason, "auto_tab_leaves");
});

test("course exams allow any enrolled course student (lesson or package) and support batched entitlement sets", async () => {
  let seenWhere;
  const fakeTx = {
    productAccess: {
      findFirst: async ({ where }) => {
        seenWhere = where;
        return { id: "pa1" };
      },
      findMany: async () => [{ product: { courseId: "crs1" } }],
    },
  };
  const exam = { id: "ex1", type: "exam", courseId: "crs1", targetMode: "all_course_students" };
  const allowed = await hasAssessmentEntitlement("stu1", exam, fakeTx);
  assert.equal(allowed, true);
  assert.equal(seenWhere.product.is.type, undefined);

  const courseSet = await loadStudentEntitlementCourseSet("stu1", ["crs1", "crs2"], fakeTx);
  assert.equal(await hasAssessmentEntitlement("stu1", exam, fakeTx, new Date(), courseSet), true);
  assert.equal(
    await hasAssessmentEntitlement("stu1", { ...exam, courseId: "crs2" }, fakeTx, new Date(), courseSet),
    false
  );
});

test("getAssessmentAttempts filters, paginates, and aggregates in SQL without loading graded attempts into memory", async () => {
  const originals = [
    prisma.assessment.findUnique,
    prisma.teacherProfile.findFirst,
    prisma.assessmentAttempt.findMany,
    prisma.assessmentAttempt.count,
    prisma.assessmentAttempt.aggregate,
  ];
  const findManyCalls = [];
  try {
    prisma.assessment.findUnique = async () => ({ id: "ass1", teacherId: "tch1" });
    prisma.teacherProfile.findFirst = async () => ({ id: "tp1" });
    prisma.assessmentAttempt.findMany = async (args) => {
      findManyCalls.push(args);
      if (args.where?.status === "in_progress") return [];
      return [
        {
          id: "att1",
          studentId: "stu1",
          student: { id: "stu1", name: "Omar" },
          score: 8,
          totalPoints: 10,
          startedAt: new Date("2026-12-20T10:00:00.000Z"),
          submittedAt: new Date("2026-12-20T10:25:00.000Z"),
          submissionReason: "manual",
          tabLeaves: 1,
          suspicious: true,
        },
      ];
    };
    let countCall = 0;
    prisma.assessmentAttempt.count = async () => {
      countCall += 1;
      return countCall === 1 ? 1 : countCall === 2 ? 3 : countCall === 3 ? 2 : 1;
    };
    prisma.assessmentAttempt.aggregate = async () => ({ _avg: { score: 8.5 } });

    const res = makeRes();
    await getAssessmentAttempts(
      {
        authUser: { id: "tch1", roles: "teacher" },
        validatedParams: { assessmentId: "ass1" },
        validatedQuery: { page: 1, pageSize: 10, q: "Omar", suspicious: true },
      },
      res,
      nextThrow
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.total, 1);
    assert.equal(res.body.items[0].student.name, "Omar");
    assert.deepEqual(res.body.summary, {
      averageScore: 8.5,
      manualCount: 3,
      autoCount: 2,
      suspiciousCount: 1,
    });
    assert.equal(findManyCalls[0].where.status, "in_progress");
    assert.equal(findManyCalls[1].take, 10);
    assert.equal(findManyCalls[1].where.suspicious, true);
  } finally {
    [
      prisma.assessment.findUnique,
      prisma.teacherProfile.findFirst,
      prisma.assessmentAttempt.findMany,
      prisma.assessmentAttempt.count,
      prisma.assessmentAttempt.aggregate,
    ] = originals;
  }
});

test("saveAttemptAnswers with maxTabLeaves=0 allows zero-leave saves and auto-submits only on first leave", async () => {
  const zeroToleranceAttempt = {
    id: "att-zero",
    assessmentId: "ass-zero",
    studentId: "stu1",
    status: "in_progress",
    lastSequence: 0,
    tabLeaves: 0,
    suspicious: false,
    startedAt: new Date(),
    expiresAt: new Date(Date.now() + 3600000),
    assessment: {
      id: "ass-zero",
      teacherId: "tch1",
      title: "Strict Exam",
      type: "exam",
      status: "published",
      maxTabLeaves: 0,
      showResults: "immediate",
      closesAt: new Date(Date.now() + 3600000),
    },
    frozenQuestions: [
      { id: "aq1", position: 0, text: "Q1", type: "single_choice", options: [{ text: "A" }, { text: "B" }], correctIndex: 0, points: 1 },
    ],
    answers: [
      { id: "ans1", assessmentQuestionId: "aq1", answer: null, question: { id: "aq1", type: "single_choice", options: [{ text: "A" }, { text: "B" }], correctAnswer: 0, points: 1 } },
    ],
  };

  let state = { status: "in_progress", tabLeaves: 0, lastSequence: 0, suspicious: false, submissionReason: null };
  const tx = {
    assessmentAttempt: {
      updateMany: async ({ data }) => {
        state = { ...state, ...data };
        return { count: 1 };
      },
      update: async ({ data }) => {
        state = { ...state, ...data };
        return state;
      },
      findUnique: async () => ({ ...zeroToleranceAttempt, ...state }),
    },
    assessmentAnswer: { update: async () => ({}) },
    notification: { createMany: async () => ({}) },
    user: { findMany: async () => [] },
  };

  const firstSave = await saveAttemptAnswers(
    zeroToleranceAttempt,
    { sequence: 1, answers: [{ questionId: "aq1", selectedIndex: 0 }], tabLeaves: 0 },
    tx
  );
  assert.equal(firstSave.autoSubmitted, false);
  assert.equal(state.status, "in_progress");
  assert.equal(state.suspicious, false);

  const leaveSave = await saveAttemptAnswers(
    { ...zeroToleranceAttempt, lastSequence: 1 },
    { sequence: 2, answers: [], tabLeaves: 1 },
    tx
  );
  assert.equal(leaveSave.autoSubmitted, true);
  assert.equal(state.submissionReason, "auto_tab_leaves");
  assert.equal(state.suspicious, true);
});

test("finalizeAttempt suppresses attempt_graded notification while after_close results are hidden", async () => {
  const createdNotificationTypes = [];
  const hiddenExamAttempt = {
    id: "att-hidden",
    assessmentId: "ass-hidden",
    studentId: "stu1",
    status: "in_progress",
    lastSequence: 1,
    tabLeaves: 0,
    suspicious: false,
    startedAt: new Date("2026-12-19T09:00:00.000Z"),
    expiresAt: new Date("2026-12-20T10:00:00.000Z"),
    assessment: {
      id: "ass-hidden",
      teacherId: "tch1",
      title: "Hidden Exam",
      type: "exam",
      status: "published",
      showResults: "after_close",
      closesAt: new Date("2026-12-20T10:00:00.000Z"),
    },
    frozenQuestions: [
      { id: "aq1", position: 0, text: "Q1", type: "single_choice", options: [{ text: "A" }, { text: "B" }], correctIndex: 0, points: 1 },
    ],
    answers: [
      { id: "ans1", assessmentQuestionId: "aq1", answer: 0, question: { id: "aq1", type: "single_choice", options: [{ text: "A" }, { text: "B" }], correctAnswer: 0, points: 1 } },
    ],
  };

  const tx = {
    assessmentAttempt: {
      updateMany: async () => ({ count: 1 }),
      update: async () => ({}),
      findUnique: async () => ({ ...hiddenExamAttempt, status: "graded", score: 1, totalPoints: 1 }),
    },
    assessmentAnswer: { update: async () => ({}) },
    user: { findMany: async () => [{ id: "stu1" }] },
    notification: {
      createMany: async ({ data }) => {
        for (const row of data) createdNotificationTypes.push(row.type);
        return { count: data.length };
      },
    },
  };

  await finalizeAttempt(hiddenExamAttempt, tx, new Date("2026-12-19T09:30:00.000Z"), true);
  assert.ok(createdNotificationTypes.includes("attempt_submitted"));
  assert.equal(createdNotificationTypes.includes("attempt_graded"), false);
});
