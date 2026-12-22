import { Prisma } from "@prisma/client";
import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import {
  assessmentShowResults,
  assessmentStatuses,
  assessmentTypes,
  attemptStatuses,
  roles,
} from "../../utils/constant/enum.js";
import {
  assertAssessmentManager,
  assertAssessmentStudentAccess,
  getPlatformQuizThreshold,
  hasAssessmentEntitlement,
  isResultsVisibleForAttempt,
  isStudentTargeted,
  loadStudentEntitlementCourseSet,
} from "../assessment/assessment.utils.js";
import { getWatchRequirement } from "../learning/learning.utils.js";
import {
  attemptInclude,
  buildFrozenAttemptQuestions,
  finalizeAttempt,
  formatAutosaveResponse,
  formatOpenStudentAttempt,
  formatStudentAttemptDetail,
  formatSubmitResponse,
  getAttemptDeadline,
  loadAccessibleAttempt,
  saveAttemptAnswers,
  toPublicSubmitReason,
} from "./attempt.utils.js";

const buildStudentAssessmentSummary = async (assessment, studentAttempts, studentId, now, transaction = prisma) => {
  const openAttempt = studentAttempts.find((a) => a.status === attemptStatuses.IN_PROGRESS);
  const attemptsUsed = studentAttempts.length;
  const questionCount = Math.max(
    1,
    assessment.randomCount
      ? Math.min(assessment.randomCount, assessment.questions?.length ?? assessment._count?.questions ?? 1)
      : (assessment.questions?.length ?? assessment._count?.questions ?? 1)
  );
  const notOpenedYet = assessment.opensAt && assessment.opensAt > now;
  const closedByStatus =
    assessment.status === assessmentStatuses.CLOSED || assessment.status === assessmentStatuses.ARCHIVED;
  const closedByWindow = assessment.closesAt && assessment.closesAt <= now;
  const reachedLimit = !openAttempt && attemptsUsed >= assessment.maxAttempts;

  let availability = "open";
  let blockReason;
  if (!isStudentTargeted(studentId, assessment)) {
    availability = "closed";
    blockReason = "ASSESSMENT_NOT_TARGETED";
  } else if (notOpenedYet) {
    availability = "upcoming";
    blockReason = "ASSESSMENT_NOT_OPEN";
  } else if (closedByStatus || closedByWindow) {
    availability = attemptsUsed > 0 && !openAttempt ? "submitted" : "closed";
    blockReason = "ASSESSMENT_NOT_OPEN";
  } else if (reachedLimit) {
    availability = "submitted";
    blockReason = "ATTEMPT_LIMIT_REACHED";
  }

  if (!blockReason && assessment.type === assessmentTypes.QUIZ && assessment.lessonId) {
    const threshold =
      typeof assessment.requiredWatchPercentage === "number"
        ? assessment.requiredWatchPercentage
        : await getPlatformQuizThreshold(transaction);
    const reqWatch = await getWatchRequirement(
      studentId,
      { prerequisiteLessonId: assessment.lessonId, requiredWatchPercentage: threshold },
      transaction
    );
    if (!reqWatch.isMet) {
      blockReason = "QUIZ_NOT_UNLOCKED";
    }
  }

  const showResults = assessment.showResults || assessmentShowResults.IMMEDIATE;
  const resultsVisible =
    showResults === assessmentShowResults.IMMEDIATE ||
    closedByStatus ||
    Boolean(closedByWindow);
  const resultsAvailableAt =
    showResults === assessmentShowResults.AFTER_CLOSE && assessment.closesAt
      ? assessment.closesAt.toISOString()
      : undefined;

  const canStart = Boolean(openAttempt) || !blockReason;

  return {
    summary: {
      id: assessment.id,
      title: assessment.title,
      type: assessment.type,
      course: {
        id: assessment.course.id,
        name: assessment.course.subject?.name ?? "Course",
      },
      teacher: {
        id: assessment.course.teacher?.id ?? assessment.teacherId,
        name: assessment.course.teacher?.name ?? "Teacher",
      },
      ...(assessment.opensAt ? { windowStart: assessment.opensAt.toISOString() } : {}),
      ...(assessment.closesAt ? { windowEnd: assessment.closesAt.toISOString() } : {}),
      ...(assessment.durationMinutes != null ? { durationMinutes: assessment.durationMinutes } : {}),
      questionCount,
      availability,
      attemptsUsed,
      maxAttempts: assessment.maxAttempts,
      currentAttemptId: openAttempt?.id ?? null,
      resultsVisible,
      ...(resultsAvailableAt ? { resultsAvailableAt } : {}),
      ...(assessment.maxTabLeaves != null ? { maxTabLeaves: assessment.maxTabLeaves } : {}),
      showResults,
      serverNow: now.toISOString(),
    },
    canStart,
    blockReason,
  };
};

// GET /api/me/assessments (student list of eligible exams & homework)
export const getMyAssessments = async (req, res, next) => {
  const student = await prisma.user.findUnique({ where: { id: req.authUser.id }, select: { trackId: true } });
  if (!student?.trackId) {
    return next(new AppError(messages.academic.studentTrackRequired, 400, "TRACK_REQUIRED"));
  }
  const { page, pageSize, type, status, courseId, q } = req.validatedQuery;
  const now = new Date();

  const where = {
    status: { in: [assessmentStatuses.PUBLISHED, assessmentStatuses.CLOSED] },
    type: type ? type : { in: [assessmentTypes.EXAM, assessmentTypes.HOMEWORK] },
    course: { is: { trackId: student.trackId } },
    ...(courseId ? { courseId } : {}),
    ...(q ? { title: { contains: q, mode: "insensitive" } } : {}),
  };

  const assessments = await prisma.assessment.findMany({
    where,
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
      _count: { select: { questions: true } },
      attempts: {
        where: { studentId: req.authUser.id },
        orderBy: { attemptNumber: "desc" },
        include: attemptInclude,
      },
    },
    orderBy: [{ opensAt: "asc" }, { createdAt: "desc" }],
  });

  // Single batched course-access query replaces N+1 entitlement checks across all assessments.
  const accessibleCourseIds = await loadStudentEntitlementCourseSet(
    req.authUser.id,
    assessments.map((item) => item.courseId),
    prisma
  );

  const visibleItems = [];
  for (const assessment of assessments) {
    if (!isStudentTargeted(req.authUser.id, assessment)) continue;
    if (!(await hasAssessmentEntitlement(req.authUser.id, assessment, prisma, now, accessibleCourseIds))) continue;
    const finalizedAttempts = [];
    for (const attempt of assessment.attempts) {
      if (attempt.status === attemptStatuses.IN_PROGRESS) {
        const refreshed = await prisma.$transaction(
          (tx) => finalizeAttempt(attempt, tx, now),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 }
        );
        finalizedAttempts.push(refreshed);
      } else {
        finalizedAttempts.push(attempt);
      }
    }
    const { summary } = await buildStudentAssessmentSummary(assessment, finalizedAttempts, req.authUser.id, now, prisma);
    if (status && summary.availability !== status) continue;
    visibleItems.push(summary);
  }

  const total = visibleItems.length;
  const items = visibleItems.slice((page - 1) * pageSize, page * pageSize);

  return res.status(200).json({
    items,
    page,
    pageSize,
    total,
    serverNow: now.toISOString(),
  });
};

// GET /api/me/assessments/:assessmentId (student intro, eligibility, rules, past attempts — supports quiz/homework/exam)
export const getMyAssessmentDetail = async (req, res, next) => {
  const now = new Date();
  const assessment = await prisma.assessment.findUnique({
    where: { id: req.validatedParams.assessmentId },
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
      _count: { select: { questions: true } },
      attempts: {
        where: { studentId: req.authUser.id },
        orderBy: { attemptNumber: "desc" },
        include: attemptInclude,
      },
    },
  });
  if (
    !assessment ||
    assessment.status === assessmentStatuses.DRAFT ||
    assessment.status === assessmentStatuses.ARCHIVED
  ) {
    return next(new AppError(messages.assessment.notExist, 404, "NOT_FOUND"));
  }
  if (!(await hasAssessmentEntitlement(req.authUser.id, assessment, prisma, now))) {
    return next(new AppError(messages.assessment.accessDenied, 403, "FORBIDDEN"));
  }

  const finalizedAttempts = [];
  for (const attempt of assessment.attempts) {
    if (attempt.status === attemptStatuses.IN_PROGRESS) {
      const refreshed = await prisma.$transaction(
        (tx) => finalizeAttempt(attempt, tx, now),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 }
      );
      finalizedAttempts.push(refreshed);
    } else {
      finalizedAttempts.push(attempt);
    }
  }

  const { summary, canStart, blockReason } = await buildStudentAssessmentSummary(
    assessment,
    finalizedAttempts,
    req.authUser.id,
    now,
    prisma
  );

  const rules = [];
  if (assessment.instructions) rules.push(assessment.instructions);
  if (assessment.durationMinutes) rules.push(`Time limit: ${assessment.durationMinutes} minutes`);
  if (assessment.maxTabLeaves != null) rules.push(`Maximum tab switches: ${assessment.maxTabLeaves}`);

  const pastAttempts = finalizedAttempts.map((item) => {
    const visible = isResultsVisibleForAttempt(assessment, item.status, now);
    const resultsAvailableAt =
      assessment.showResults === assessmentShowResults.AFTER_CLOSE && assessment.closesAt
        ? assessment.closesAt.toISOString()
        : undefined;
    return {
      id: item.id,
      status: item.status,
      startedAt: item.startedAt.toISOString(),
      submittedAt: item.submittedAt ? item.submittedAt.toISOString() : null,
      submitReason: toPublicSubmitReason(item.submissionReason),
      resultsVisible: visible,
      ...(resultsAvailableAt ? { resultsAvailableAt } : {}),
      ...(visible && item.score !== null && item.score !== undefined
        ? { score: item.score, total: item.totalPoints }
        : {}),
    };
  });

  return res.status(200).json({
    ...summary,
    rules,
    canStart,
    ...(blockReason ? { blockReason } : {}),
    pastAttempts,
  });
};

// GET /api/me/attempts (student finalized attempts history with visibility-gated scores)
export const getMyAttempts = async (req, res) => {
  const { page, pageSize, type, courseId, q } = req.validatedQuery;
  const now = new Date();

  const openAttempts = await prisma.assessmentAttempt.findMany({
    where: {
      studentId: req.authUser.id,
      status: attemptStatuses.IN_PROGRESS,
      OR: [
        { expiresAt: { lte: now } },
        { assessment: { is: { status: { in: [assessmentStatuses.CLOSED, assessmentStatuses.ARCHIVED] } } } },
      ],
    },
    include: attemptInclude,
  });
  for (const open of openAttempts) {
    await prisma.$transaction(
      (tx) => finalizeAttempt(open, tx, now),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 }
    );
  }

  const where = {
    studentId: req.authUser.id,
    status: { in: [attemptStatuses.SUBMITTED, attemptStatuses.GRADED] },
    assessment: {
      is: {
        ...(type ? { type } : {}),
        ...(courseId ? { courseId } : {}),
        ...(q ? { title: { contains: q, mode: "insensitive" } } : {}),
      },
    },
  };

  const [attempts, total] = await Promise.all([
    prisma.assessmentAttempt.findMany({
      where,
      include: attemptInclude,
      orderBy: [{ submittedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.assessmentAttempt.count({ where }),
  ]);

  const items = attempts.map((attempt) => {
    const visible = isResultsVisibleForAttempt(attempt.assessment, attempt.status, now);
    const resultsAvailableAt =
      attempt.assessment.showResults === assessmentShowResults.AFTER_CLOSE && attempt.assessment.closesAt
        ? attempt.assessment.closesAt.toISOString()
        : undefined;
    return {
      id: attempt.id,
      assessmentId: attempt.assessmentId,
      assessmentTitle: attempt.assessment.title,
      type: attempt.assessment.type,
      course: {
        id: attempt.assessment.course.id,
        name: attempt.assessment.course.subject?.name ?? "Course",
      },
      teacher: {
        id: attempt.assessment.course.teacher?.id ?? attempt.assessment.teacherId,
        name: attempt.assessment.course.teacher?.name ?? "Teacher",
      },
      status: attempt.status === attemptStatuses.GRADED ? "graded" : "submitted",
      startedAt: attempt.startedAt.toISOString(),
      submittedAt: (attempt.submittedAt ?? attempt.updatedAt).toISOString(),
      submitReason: toPublicSubmitReason(attempt.submissionReason) ?? "manual",
      resultsVisible: visible,
      ...(resultsAvailableAt ? { resultsAvailableAt } : {}),
      ...(visible && attempt.score !== null && attempt.score !== undefined
        ? { score: attempt.score, total: attempt.totalPoints }
        : {}),
    };
  });

  return res.status(200).json({
    items,
    page,
    pageSize,
    total,
    serverNow: now.toISOString(),
  });
};

// POST /api/attempts (start or resume open attempt with frozen random/shuffled snapshot)
export const startAttempt = async (req, res, next) => {
  const result = await prisma.$transaction(
    async (transaction) => {
      const now = new Date();
      const assessment = await transaction.assessment.findUnique({
        where: { id: req.body.assessmentId },
        include: { questions: { orderBy: { position: "asc" } }, lesson: true },
      });
      if (!assessment) throw new AppError(messages.assessment.notExist, 404, "NOT_FOUND");
      let latest = await transaction.assessmentAttempt.findFirst({
        where: { assessmentId: assessment.id, studentId: req.authUser.id },
        orderBy: { attemptNumber: "desc" },
        include: attemptInclude,
      });
      if (latest) latest = await finalizeAttempt(latest, transaction, now);
      if (
        assessment.status !== assessmentStatuses.PUBLISHED ||
        (assessment.opensAt && assessment.opensAt > now) ||
        (assessment.closesAt && assessment.closesAt <= now)
      ) {
        return { error: new AppError(messages.assessment.notOpen, 409, "ASSESSMENT_NOT_OPEN") };
      }
      await assertAssessmentStudentAccess(req.authUser.id, assessment, transaction, now, {
        quizErrorCode: "QUIZ_NOT_UNLOCKED",
      });
      if (latest?.status === attemptStatuses.IN_PROGRESS) return { attempt: latest, created: false, now };
      if ((latest?.attemptNumber ?? 0) >= assessment.maxAttempts) {
        return { error: new AppError(messages.attempt.limitReached, 409, "ATTEMPT_LIMIT_REACHED") };
      }
      const frozenQuestions = buildFrozenAttemptQuestions(assessment);
      const totalPoints = Number(
        frozenQuestions.reduce((sum, question) => sum + (question.points ?? 1), 0).toFixed(2)
      );
      const dates =
        assessment.type === assessmentTypes.QUIZ
          ? [assessment.lesson?.availableUntil].filter(Boolean)
          : [
              assessment.closesAt,
              assessment.lesson?.availableUntil,
              assessment.durationMinutes ? new Date(now.getTime() + assessment.durationMinutes * 60000) : null,
            ].filter(Boolean);
      const expiresAt = dates.sort((left, right) => left - right)[0] ?? null;
      const attempt = await transaction.assessmentAttempt.create({
        data: {
          assessmentId: assessment.id,
          studentId: req.authUser.id,
          attemptNumber: (latest?.attemptNumber ?? 0) + 1,
          totalPoints,
          frozenQuestions,
          startedAt: now,
          expiresAt,
          answers: { create: frozenQuestions.map((question) => ({ assessmentQuestionId: question.id })) },
        },
        include: attemptInclude,
      });
      return { attempt, created: true, now };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 }
  );
  if (result.error) return next(result.error);
  const formatted = formatOpenStudentAttempt(result.attempt, result.now);
  return res.status(result.created ? 201 : 200).json({
    message: messages.attempt.started,
    success: true,
    data: formatted,
  });
};

// PATCH /api/attempts/:attemptId/answers (ordered autosave + tabLeaves enforcement)
export const saveAnswers = async (req, res, next) => {
  const result = await prisma.$transaction(
    async (transaction) => {
      const now = new Date();
      let attempt = await loadAccessibleAttempt(req.validatedParams.attemptId, req.authUser, transaction);
      if (attempt.status !== attemptStatuses.IN_PROGRESS) {
        return { error: new AppError(messages.attempt.alreadySubmitted, 409, "ATTEMPT_CLOSED") };
      }
      const deadline = getAttemptDeadline(attempt);
      const expired = deadline && deadline <= now;
      attempt = await finalizeAttempt(attempt, transaction, now);
      if (attempt.status !== attemptStatuses.IN_PROGRESS) {
        return {
          error: new AppError(
            expired ? messages.attempt.deadlinePassed : messages.attempt.alreadySubmitted,
            409,
            expired ? "DEADLINE_PASSED" : "ATTEMPT_CLOSED"
          ),
        };
      }
      await assertAssessmentStudentAccess(req.authUser.id, attempt.assessment, transaction, now, {
        quizErrorCode: "QUIZ_NOT_UNLOCKED",
      });
      const saved = await saveAttemptAnswers(attempt, req.body, transaction, now);
      if (saved.autoSubmitted) {
        return { error: new AppError(messages.attempt.autoSubmitted, 409, "ATTEMPT_AUTO_SUBMITTED") };
      }
      return { attempt: saved.attempt, now };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 }
  );
  if (result.error) return next(result.error);
  return res.status(200).json({
    message: messages.attempt.answersSaved,
    success: true,
    data: formatAutosaveResponse(result.attempt, result.now),
  });
};

// POST /api/attempts/:attemptId/submit (idempotent submission)
export const submitAttempt = async (req, res, next) => {
  const result = await prisma.$transaction(
    async (transaction) => {
      const now = new Date();
      let attempt = await loadAccessibleAttempt(req.validatedParams.attemptId, req.authUser, transaction);
      attempt = await finalizeAttempt(attempt, transaction, now);
      if (attempt.status !== attemptStatuses.IN_PROGRESS) return { attempt, now };
      await assertAssessmentStudentAccess(req.authUser.id, attempt.assessment, transaction, now, {
        quizErrorCode: "QUIZ_NOT_UNLOCKED",
      });
      if (req.body.answers?.length && req.body.sequence) {
        const saved = await saveAttemptAnswers(attempt, req.body, transaction, now);
        attempt = saved.attempt;
        if (attempt.status !== attemptStatuses.IN_PROGRESS) return { attempt, now };
      }
      return { attempt: await finalizeAttempt(attempt, transaction, now, true), now };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 }
  );
  if (result.error) return next(result.error);
  return res.status(200).json({
    message: messages.attempt.submitted,
    success: true,
    data: formatSubmitResponse(result.attempt, result.now),
  });
};

export const getAttemptById = async (req, res) => {
  const now = new Date();
  const attempt = await prisma.$transaction(
    async (transaction) => {
      const loaded = await loadAccessibleAttempt(req.validatedParams.attemptId, req.authUser, transaction);
      return finalizeAttempt(loaded, transaction, now);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 }
  );
  const data =
    req.authUser.roles === roles.STUDENT ? formatStudentAttemptDetail(attempt, now) : attempt;
  return res.status(200).json({
    message: messages.attempt.fetchedSuccessfully,
    success: true,
    data,
  });
};

export const getMyLatestAttempt = async (req, res) => {
  const now = new Date();
  const attempt = await prisma.$transaction(
    async (transaction) => {
      const found = await transaction.assessmentAttempt.findFirst({
        where: { assessmentId: req.validatedParams.assessmentId, studentId: req.authUser.id },
        orderBy: { attemptNumber: "desc" },
        include: attemptInclude,
      });
      if (!found) throw new AppError(messages.attempt.notExist, 404, "NOT_FOUND");
      return finalizeAttempt(found, transaction, now);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 }
  );
  return res.status(200).json({
    message: messages.attempt.fetchedSuccessfully,
    success: true,
    data: formatStudentAttemptDetail(attempt, now),
  });
};

export const getAttempts = async (req, res) => {
  const { assessmentId, studentId, status, page } = req.validatedQuery;
  const limit = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const result = await prisma.$transaction(
    async (transaction) => {
      const assessment = await transaction.assessment.findUnique({ where: { id: assessmentId } });
      if (!assessment) throw new AppError(messages.assessment.notExist, 404, "NOT_FOUND");
      await assertAssessmentManager(req.authUser, assessment.teacherId, transaction);
      const where = { assessmentId, ...(studentId && { studentId }), ...(status && { status }) };
      if (status === attemptStatuses.IN_PROGRESS) {
        const now = new Date();
        where.AND = [
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          {
            assessment: {
              is: { status: assessmentStatuses.PUBLISHED, OR: [{ closesAt: null }, { closesAt: { gt: now } }] },
            },
          },
        ];
      }
      const total = await transaction.assessmentAttempt.count({ where });
      const attempts = await transaction.assessmentAttempt.findMany({
        where,
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
        include: attemptInclude,
      });
      const data = [];
      for (const attempt of attempts) data.push(await finalizeAttempt(attempt, transaction));
      return { data, total };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 }
  );
  return res.status(200).json({
    message: messages.attempt.fetchedSuccessfully,
    success: true,
    count: result.total,
    data: result.data,
    pagination: { page, limit, total: result.total, pages: Math.ceil(result.total / limit) },
  });
};
