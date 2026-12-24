import { Prisma } from "@prisma/client";
import { fanoutNotification, notificationManagers, notifyCourseStudents } from "../notification/notification.utils.js";
import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import {
  assessmentStatuses,
  assessmentTypes,
  attemptStatuses,
  questionTypes,
  roles,
} from "../../utils/constant/enum.js";
import { assertAssessmentManager, isResultsVisibleForAttempt } from "../assessment/assessment.utils.js";
import { normalizeQuestionOptions } from "../question/question.validation.js";
import { validateAttemptAnswer } from "./attempt.validation.js";

export const attemptInclude = {
  student: { select: { id: true, name: true } },
  assessment: {
    include: {
      lesson: true,
      course: {
        select: {
          id: true,
          teacherId: true,
          teacher: { select: { id: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      },
    },
  },
  answers: { include: { question: true }, orderBy: { question: { position: "asc" } } },
};

const fisherYates = (items) => {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

// Build the per-attempt frozen snapshot: random pool sampling + optional question/option shuffling.
export const buildFrozenAttemptQuestions = (assessment) => {
  const sourceQuestions = [...(assessment.questions ?? [])].sort((a, b) => a.position - b.position);
  let selected = sourceQuestions;
  if (assessment.randomCount && assessment.randomCount < sourceQuestions.length) {
    selected = fisherYates(sourceQuestions).slice(0, assessment.randomCount);
  }
  const shouldShuffle = assessment.shuffle !== false;
  if (shouldShuffle) {
    selected = fisherYates(selected);
  }
  return selected.map((question, position) => {
    const baseOptions = normalizeQuestionOptions(question.options);
    const isSingleChoice =
      question.type === questionTypes.SINGLE_CHOICE && typeof question.correctAnswer === "number";
    let options = baseOptions;
    let correctIndex = isSingleChoice ? question.correctAnswer : null;
    if (shouldShuffle && isSingleChoice && baseOptions.length >= 2) {
      const indexed = baseOptions.map((option, originalIndex) => ({ option, originalIndex }));
      const shuffled = fisherYates(indexed);
      options = shuffled.map((entry) => entry.option);
      correctIndex = shuffled.findIndex((entry) => entry.originalIndex === question.correctAnswer);
    }
    return {
      id: question.id,
      sourceQuestionId: question.sourceQuestionId ?? question.id,
      position,
      text: question.text,
      ...(question.imageUrl ? { imageUrl: question.imageUrl } : {}),
      type: question.type,
      options,
      correctIndex,
      ...(question.explanation ? { explanation: question.explanation } : {}),
      points: question.points,
    };
  });
};

export const getAttemptFrozenQuestions = (attempt) => {
  if (Array.isArray(attempt.frozenQuestions) && attempt.frozenQuestions.length > 0) {
    return attempt.frozenQuestions;
  }
  return (attempt.answers ?? []).map((row, idx) => ({
    id: row.assessmentQuestionId,
    sourceQuestionId: row.question?.sourceQuestionId ?? row.assessmentQuestionId,
    position: row.question?.position ?? idx,
    text: row.question?.text ?? "",
    ...(row.question?.imageUrl ? { imageUrl: row.question.imageUrl } : {}),
    type: row.question?.type ?? questionTypes.SINGLE_CHOICE,
    options: normalizeQuestionOptions(row.question?.options),
    correctIndex: typeof row.question?.correctAnswer === "number" ? row.question.correctAnswer : null,
    ...(row.question?.explanation ? { explanation: row.question.explanation } : {}),
    points: row.question?.points ?? 1,
  }));
};

export const toPublicSubmitReason = (reason) => {
  if (!reason) return null;
  return reason === "manual" ? "manual" : "auto";
};

export const getAttemptDeadline = (attempt) => {
  if (attempt.assessment?.type === assessmentTypes.QUIZ) {
    return attempt.assessment.lesson?.availableUntil ?? null;
  }
  const dates = [
    attempt.expiresAt,
    attempt.assessment?.closesAt,
    attempt.assessment?.status === assessmentStatuses.CLOSED ? attempt.assessment.closedAt : null,
  ];
  return dates.filter(Boolean).sort((left, right) => left - right)[0] ?? null;
};

export const objectiveAnswerMatches = (type, answer, correctAnswer) => {
  if (type === questionTypes.MULTIPLE_CHOICE) {
    return (
      Array.isArray(answer) &&
      Array.isArray(correctAnswer) &&
      answer.length === correctAnswer.length &&
      correctAnswer.every((index) => answer.includes(index))
    );
  }
  return answer !== null && answer === correctAnswer;
};

const toStrictOpenQuestion = (q) => ({
  id: q.id,
  position: q.position,
  text: q.text,
  ...(q.imageUrl ? { imageUrl: q.imageUrl } : {}),
  options: normalizeQuestionOptions(q.options),
});

const toSelectedIndex = (answer) =>
  typeof answer === "number" && Number.isInteger(answer) && answer >= 0 ? answer : null;

// Finalization is shared by explicit submission, late requests, tab-leave enforcement, and cleanup worker.
export const finalizeAttempt = async (
  attempt,
  transaction,
  now = new Date(),
  manual = false,
  overrideReason = null
) => {
  if (attempt.status !== attemptStatuses.IN_PROGRESS) return attempt;
  const deadline = getAttemptDeadline(attempt);
  const closed =
    attempt.assessment.status === assessmentStatuses.CLOSED ||
    attempt.assessment.status === assessmentStatuses.ARCHIVED;
  if (!manual && !overrideReason && !closed && (!deadline || deadline > now)) return attempt;
  const timedOut = !overrideReason && deadline && deadline <= now;
  const submittedAt = timedOut ? deadline : now;
  const timedDeadline = [attempt.expiresAt, attempt.assessment.closesAt]
    .filter(Boolean)
    .sort((left, right) => left - right)[0];
  const manuallyClosed =
    !overrideReason &&
    closed &&
    attempt.assessment.closedAt &&
    (!timedDeadline || attempt.assessment.closedAt < timedDeadline);
  const submissionReason =
    overrideReason || (manuallyClosed ? "assessment_closed" : timedOut ? "timeout" : "manual");

  const lock = await transaction.assessmentAttempt.updateMany({
    where: { id: attempt.id, status: attemptStatuses.IN_PROGRESS, lastSequence: attempt.lastSequence },
    data: {
      status: attemptStatuses.SUBMITTED,
      submittedAt,
      submissionReason,
      ...(overrideReason === "auto_tab_leaves" ? { suspicious: true } : {}),
    },
  });
  if (!lock.count) throw new AppError(messages.assessment.conflict, 409, "CONFLICT");

  const frozenById = new Map(getAttemptFrozenQuestions(attempt).map((q) => [q.id, q]));
  let autoScore = 0;
  let pending = false;
  for (const answer of attempt.answers) {
    const frozen = frozenById.get(answer.assessmentQuestionId);
    const qType = frozen?.type ?? answer.question.type;
    const essay = qType === questionTypes.ESSAY;
    const needsGrading = essay && typeof answer.answer === "string" && answer.answer.trim().length > 0;
    const expectedAnswer =
      qType === questionTypes.SINGLE_CHOICE && typeof frozen?.correctIndex === "number"
        ? frozen.correctIndex
        : answer.question.correctAnswer;
    const points = frozen?.points ?? answer.question.points;
    const pointsAwarded = needsGrading
      ? null
      : !essay && objectiveAnswerMatches(qType, answer.answer, expectedAnswer)
        ? points
        : 0;
    if (needsGrading) pending = true;
    if (!essay) autoScore += pointsAwarded;
    await transaction.assessmentAnswer.update({
      where: { id: answer.id },
      data: { pointsAwarded, gradedAt: needsGrading ? null : now },
    });
  }
  autoScore = Number(autoScore.toFixed(2));
  await transaction.assessmentAttempt.update({
    where: { id: attempt.id },
    data: {
      autoScore,
      ...(pending ? {} : { status: attemptStatuses.GRADED, score: autoScore, gradedAt: now }),
    },
  });
  await fanoutNotification(
    {
      userIds: [attempt.studentId, attempt.assessment.teacherId],
      managerRoles: notificationManagers,
      type: "attempt_submitted",
      title: "Assessment submitted",
      body: attempt.assessment.title,
      entityId: attempt.id,
      eventKey: `attempt_submitted:${attempt.id}`,
    },
    transaction
  );
  if (!pending && isResultsVisibleForAttempt(attempt.assessment, attemptStatuses.GRADED, now)) {
    await fanoutNotification(
      {
        userIds: [attempt.studentId],
        type: "attempt_graded",
        title: "Assessment result available",
        body: attempt.assessment.title,
        entityId: attempt.id,
        eventKey: `attempt_graded:${attempt.id}`,
      },
      transaction
    );
  }
  return transaction.assessmentAttempt.findUnique({ where: { id: attempt.id }, include: attemptInclude });
};

export const loadAccessibleAttempt = async (attemptId, authUser, transaction) => {
  const attempt = await transaction.assessmentAttempt.findUnique({
    where: { id: attemptId },
    include: attemptInclude,
  });
  if (!attempt) throw new AppError(messages.attempt.notExist, 404, "NOT_FOUND");
  if (authUser.roles === roles.STUDENT) {
    if (attempt.studentId !== authUser.id) throw new AppError(messages.attempt.notExist, 404, "NOT_FOUND");
  } else {
    await assertAssessmentManager(authUser, attempt.assessment.teacherId, transaction);
  }
  return attempt;
};

const normalizeIncomingAnswers = (rawAnswers = []) =>
  rawAnswers.map((item) => ({
    assessmentQuestionId: item.assessmentQuestionId ?? item.questionId,
    answer: "answer" in item ? item.answer : item.selectedIndex,
  }));

// Save partial answers monotonically; idempotent on <= lastSequence, 409 SEQUENCE_CONFLICT on gaps, and enforces tab-leave limits.
export const saveAttemptAnswers = async (attempt, body, transaction, now = new Date()) => {
  if (body.sequence <= attempt.lastSequence) {
    return { attempt, idempotent: true, autoSubmitted: false };
  }
  if (body.sequence > attempt.lastSequence + 1) {
    throw new AppError(messages.attempt.sequenceConflict, 409, "SEQUENCE_CONFLICT");
  }
  const frozenById = new Map(getAttemptFrozenQuestions(attempt).map((q) => [q.id, q]));
  const incoming = normalizeIncomingAnswers(body.answers ?? []);
  const changes = incoming.map((item) => {
    const row = attempt.answers.find((answer) => answer.assessmentQuestionId === item.assessmentQuestionId);
    if (!row) throw new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR");
    const frozen = frozenById.get(item.assessmentQuestionId);
    const snapshotQuestion = frozen
      ? { type: frozen.type, options: frozen.options }
      : row.question;
    const { error, value } = validateAttemptAnswer(snapshotQuestion, item.answer);
    if (error) throw new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR");
    return { id: row.id, answer: value ?? Prisma.DbNull };
  });

  const nextTabLeaves =
    typeof body.tabLeaves === "number" ? Math.max(attempt.tabLeaves ?? 0, body.tabLeaves) : (attempt.tabLeaves ?? 0);
  const maxTabLeaves = attempt.assessment.maxTabLeaves;
  const reachedTabLimit =
    maxTabLeaves != null && maxTabLeaves >= 0 && nextTabLeaves > 0 && nextTabLeaves >= maxTabLeaves;
  const nextSuspicious = Boolean(
    attempt.suspicious ||
      reachedTabLimit ||
      (nextTabLeaves > 0 && maxTabLeaves != null && nextTabLeaves >= Math.max(1, Math.ceil(maxTabLeaves / 2)))
  );

  const lock = await transaction.assessmentAttempt.updateMany({
    where: { id: attempt.id, status: attemptStatuses.IN_PROGRESS, lastSequence: attempt.lastSequence },
    data: {
      lastSequence: body.sequence,
      tabLeaves: nextTabLeaves,
      suspicious: nextSuspicious,
    },
  });
  if (!lock.count) throw new AppError(messages.attempt.sequenceConflict, 409, "SEQUENCE_CONFLICT");
  for (const change of changes) {
    await transaction.assessmentAnswer.update({ where: { id: change.id }, data: { answer: change.answer } });
  }
  let updated = await transaction.assessmentAttempt.findUnique({ where: { id: attempt.id }, include: attemptInclude });
  if (reachedTabLimit) {
    updated = await finalizeAttempt(updated, transaction, now, false, "auto_tab_leaves");
    return { attempt: updated, idempotent: false, autoSubmitted: true };
  }
  return { attempt: updated, idempotent: false, autoSubmitted: false };
};

export const formatOpenStudentAttempt = (attempt, now = new Date()) => {
  const frozen = getAttemptFrozenQuestions(attempt);
  const answerByQ = new Map(attempt.answers.map((a) => [a.assessmentQuestionId, toSelectedIndex(a.answer)]));
  const deadline = getAttemptDeadline(attempt);
  return {
    id: attempt.id,
    assessmentId: attempt.assessmentId,
    assessmentTitle: attempt.assessment.title,
    type: attempt.assessment.type,
    status: attempt.status,
    startedAt: attempt.startedAt.toISOString(),
    ...(deadline ? { deadlineAt: deadline.toISOString() } : {}),
    serverNow: now.toISOString(),
    questions: frozen.map(toStrictOpenQuestion),
    answers: frozen.map((q) => ({ questionId: q.id, selectedIndex: answerByQ.get(q.id) ?? null })),
    lastSequence: attempt.lastSequence,
    tabLeaves: attempt.tabLeaves ?? 0,
    ...(attempt.assessment.maxTabLeaves != null ? { maxTabLeaves: attempt.assessment.maxTabLeaves } : {}),
  };
};

export const formatAutosaveResponse = (attempt, now = new Date()) => {
  const deadline = getAttemptDeadline(attempt);
  const nowIso = now.toISOString();
  return {
    lastSequence: attempt.lastSequence,
    savedAt: nowIso,
    ...(deadline ? { deadlineAt: deadline.toISOString() } : {}),
    serverNow: nowIso,
    status: attempt.status,
  };
};

export const formatSubmitResponse = (attempt, now = new Date()) => {
  const resultsVisible = isResultsVisibleForAttempt(attempt.assessment, attempt.status, now);
  const resultsAvailableAt =
    attempt.assessment.showResults === "after_close" && attempt.assessment.closesAt
      ? attempt.assessment.closesAt.toISOString()
      : undefined;
  return {
    id: attempt.id,
    status: attempt.status === attemptStatuses.GRADED ? "graded" : "submitted",
    submittedAt: (attempt.submittedAt ?? now).toISOString(),
    submitReason: toPublicSubmitReason(attempt.submissionReason) ?? "manual",
    resultsVisible,
    ...(resultsAvailableAt ? { resultsAvailableAt } : {}),
    ...(resultsVisible && attempt.score !== null && attempt.score !== undefined
      ? { score: attempt.score, total: attempt.totalPoints }
      : {}),
  };
};

export const formatStudentAttemptDetail = (attempt, now = new Date()) => {
  const open = attempt.status === attemptStatuses.IN_PROGRESS;
  const resultsVisible = isResultsVisibleForAttempt(attempt.assessment, attempt.status, now);
  const canExposeReview = !open && resultsVisible;
  const deadline = getAttemptDeadline(attempt);
  const resultsAvailableAt =
    attempt.assessment.showResults === "after_close" && attempt.assessment.closesAt
      ? attempt.assessment.closesAt.toISOString()
      : undefined;
  const frozen = getAttemptFrozenQuestions(attempt);
  const answerByQ = new Map(attempt.answers.map((a) => [a.assessmentQuestionId, toSelectedIndex(a.answer)]));

  return {
    id: attempt.id,
    assessmentId: attempt.assessmentId,
    assessmentTitle: attempt.assessment.title,
    type: attempt.assessment.type,
    status: attempt.status,
    startedAt: attempt.startedAt.toISOString(),
    ...(deadline ? { deadlineAt: deadline.toISOString() } : {}),
    submittedAt: attempt.submittedAt ? attempt.submittedAt.toISOString() : null,
    submitReason: toPublicSubmitReason(attempt.submissionReason),
    serverNow: now.toISOString(),
    lastSequence: attempt.lastSequence,
    tabLeaves: attempt.tabLeaves ?? 0,
    ...(attempt.assessment.maxTabLeaves != null ? { maxTabLeaves: attempt.assessment.maxTabLeaves } : {}),
    resultsVisible,
    ...(resultsAvailableAt ? { resultsAvailableAt } : {}),
    ...(canExposeReview && attempt.score !== null && attempt.score !== undefined
      ? { score: attempt.score, total: attempt.totalPoints }
      : {}),
    ...(open
      ? {
          questions: frozen.map(toStrictOpenQuestion),
          answers: frozen.map((q) => ({ questionId: q.id, selectedIndex: answerByQ.get(q.id) ?? null })),
        }
      : {}),
    ...(canExposeReview
      ? {
          review: frozen.map((q) => ({
            question: toStrictOpenQuestion(q),
            selectedIndex: answerByQ.get(q.id) ?? null,
            correctIndex: typeof q.correctIndex === "number" ? q.correctIndex : 0,
            ...(q.explanation ? { explanation: q.explanation } : {}),
          })),
        }
      : {}),
  };
};

export const formatTeacherAttemptSummary = (attempt) => ({
  id: attempt.id,
  student: { id: attempt.student?.id ?? attempt.studentId, name: attempt.student?.name ?? "Student" },
  score: attempt.score ?? null,
  total: attempt.totalPoints,
  startedAt: attempt.startedAt.toISOString(),
  submittedAt: attempt.submittedAt ? attempt.submittedAt.toISOString() : null,
  submitReason: toPublicSubmitReason(attempt.submissionReason),
  tabLeaves: attempt.tabLeaves ?? 0,
  suspicious: Boolean(attempt.suspicious),
});

export const formatTeacherAttemptDetail = (attempt) => {
  const frozen = getAttemptFrozenQuestions(attempt);
  const answerByQ = new Map(attempt.answers.map((a) => [a.assessmentQuestionId, toSelectedIndex(a.answer)]));
  return {
    id: attempt.id,
    assessmentId: attempt.assessmentId,
    student: { id: attempt.student?.id ?? attempt.studentId, name: attempt.student?.name ?? "Student" },
    score: attempt.score ?? null,
    total: attempt.totalPoints,
    startedAt: attempt.startedAt.toISOString(),
    submittedAt: attempt.submittedAt ? attempt.submittedAt.toISOString() : null,
    submitReason: toPublicSubmitReason(attempt.submissionReason),
    tabLeaves: attempt.tabLeaves ?? 0,
    suspicious: Boolean(attempt.suspicious),
    questions: frozen.map((q) => ({
      question: {
        id: q.id,
        type: "multiple_choice",
        text: q.text,
        ...(q.imageUrl ? { imageUrl: q.imageUrl } : {}),
        options: normalizeQuestionOptions(q.options),
        correctIndex: typeof q.correctIndex === "number" ? q.correctIndex : 0,
        ...(q.explanation ? { explanation: q.explanation } : {}),
        status: "active",
      },
      selectedIndex: answerByQ.get(q.id) ?? null,
    })),
  };
};

// Keep exported formatAttempt for backward compatibility.
export const formatAttempt = (attempt, student = false, now = new Date()) =>
  student ? formatStudentAttemptDetail(attempt, now) : attempt;

// A periodic pass completes saved answers even when the student closes the browser.
export const cleanupExpiredAssessmentAttempts = async () => {
  const now = new Date();
  try {
    await prisma.$transaction(
      async (transaction) => {
        const closed = await transaction.assessment.updateManyAndReturn({
          where: { status: assessmentStatuses.PUBLISHED, closesAt: { lte: now } },
          data: { status: assessmentStatuses.CLOSED, closedAt: now },
        });
        for (const assessment of closed) {
          const lesson = assessment.lessonId
            ? await transaction.lesson.findUnique({ where: { id: assessment.lessonId } })
            : null;
          await notifyCourseStudents(
            {
              courseId: assessment.courseId,
              lessonId: assessment.lessonId,
              packagesOnly: false,
              isFree: assessment.type !== assessmentTypes.EXAM && Boolean(lesson?.isFree),
              type: "assessment_closed",
              title: "Assessment closed",
              body: assessment.title,
              entityId: assessment.id,
              eventKey: `assessment_closed:${assessment.id}`,
            },
            transaction
          );
        }
      },
      { maxWait: 15000, timeout: 60000 }
    );
  } catch (error) {
    console.error(messages.assessment.cleanupFailed, "assessment closure", error.code || error.name);
  }
  let cursor;
  while (true) {
    const attempts = await prisma.assessmentAttempt.findMany({
      where: {
        status: attemptStatuses.IN_PROGRESS,
        AND: [
          {
            OR: [
              { expiresAt: { lte: now } },
              { assessment: { is: { status: { in: [assessmentStatuses.CLOSED, assessmentStatuses.ARCHIVED] } } } },
            ],
          },
          ...(cursor
            ? [{ OR: [{ startedAt: { gt: cursor.startedAt } }, { startedAt: cursor.startedAt, id: { gt: cursor.id } }] }]
            : []),
        ],
      },
      select: { id: true, startedAt: true },
      take: 50,
      orderBy: [{ startedAt: "asc" }, { id: "asc" }],
    });
    for (const { id } of attempts) {
      try {
        await prisma.$transaction(
          async (transaction) => {
            const attempt = await transaction.assessmentAttempt.findUnique({ where: { id }, include: attemptInclude });
            if (attempt) await finalizeAttempt(attempt, transaction);
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 15000, timeout: 60000 }
        );
      } catch (error) {
        if (error.code !== "P2034" && !(error instanceof AppError && error.statusCode === 409)) {
          console.error(messages.assessment.cleanupFailed, id, error.code || error.name);
        }
      }
    }
    if (attempts.length < 50) break;
    cursor = attempts.at(-1);
  }
};

export const startAssessmentAttemptCleanup = () => {
  let running = false;
  const runCleanup = () => {
    if (running) return;
    running = true;
    cleanupExpiredAssessmentAttempts()
      .catch((error) => {
        console.error(messages.assessment.cleanupFailed, error.message);
      })
      .finally(() => {
        running = false;
      });
  };
  runCleanup();
  const interval = setInterval(runCleanup, 15000);
  interval.unref();
};
