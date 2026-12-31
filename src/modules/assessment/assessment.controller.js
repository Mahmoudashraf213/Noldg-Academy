import { Prisma } from "@prisma/client";
import { notifyCourseStudents } from "../notification/notification.utils.js";
import { Assessment, Course, prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import {
  assessmentShowResults,
  assessmentStatuses,
  assessmentTargetModes,
  assessmentTypes,
  attemptStatuses,
  roles,
} from "../../utils/constant/enum.js";
import {
  assessmentDetailInclude,
  assertAssessmentManager,
  assertAssessmentStudentAccess,
  formatAssessment,
  formatTeacherAssessment,
  getCourseEnrolledStudentIds,
  getPlatformQuizThreshold,
  hasAssessmentEntitlement,
  loadStudentEntitlementCourseSet,
  snapshotAssessmentQuestions,
  validateAssessmentSettings,
} from "./assessment.utils.js";
import {
  attemptInclude,
  finalizeAttempt,
  formatTeacherAttemptDetail,
  formatTeacherAttemptSummary,
} from "../attempt/attempt.utils.js";

const normalizeAssessmentBody = async (body, transaction, existing = null) => {
  const type = body.type ?? existing?.type;
  const opensAt =
    body.windowStart !== undefined
      ? body.windowStart
      : body.opensAt !== undefined
        ? body.opensAt
        : existing?.opensAt ?? null;
  const closesAt =
    body.windowEnd !== undefined
      ? body.windowEnd
      : body.closesAt !== undefined
        ? body.closesAt
        : existing?.closesAt ?? null;
  const targetMode = body.targetMode ?? existing?.targetMode ?? assessmentTargetModes.ALL_COURSE_STUDENTS;
  const targetStudentIds =
    body.studentIds !== undefined
      ? body.studentIds
      : existing?.targetStudentIds ?? [];
  const defaultQuizThreshold =
    type === assessmentTypes.QUIZ ? await getPlatformQuizThreshold(transaction) : 75;

  const isQuiz = type === assessmentTypes.QUIZ;
  const isHomework = type === assessmentTypes.HOMEWORK;

  return {
    ...(body.title !== undefined ? { title: body.title } : {}),
    ...(body.courseId !== undefined ? { courseId: body.courseId } : {}),
    ...(body.type !== undefined ? { type: body.type } : {}),
    ...(body.instructions !== undefined ? { instructions: body.instructions } : {}),
    ...(body.lessonId !== undefined ? { lessonId: isQuiz || isHomework ? body.lessonId : null } : {}),
    ...(body.watchLessonId !== undefined ? { watchLessonId: body.watchLessonId } : {}),
    opensAt: isQuiz ? null : opensAt ? new Date(opensAt) : null,
    closesAt: isQuiz ? null : closesAt ? new Date(closesAt) : null,
    durationMinutes:
      isQuiz || isHomework
        ? null
        : body.durationMinutes !== undefined
          ? body.durationMinutes
          : existing?.durationMinutes ?? null,
    maxAttempts:
      isQuiz || isHomework
        ? 1
        : body.maxAttempts !== undefined
          ? body.maxAttempts
          : existing?.maxAttempts ?? 1,
    requiredWatchPercentage:
      body.requiredWatchPercentage !== undefined
        ? body.requiredWatchPercentage
        : existing?.requiredWatchPercentage ?? defaultQuizThreshold,
    randomCount:
      body.randomCount !== undefined
        ? body.randomCount
        : existing?.randomCount ?? null,
    shuffle: body.shuffle !== undefined ? body.shuffle : existing?.shuffle ?? true,
    showResults: body.showResults ?? existing?.showResults ?? assessmentShowResults.IMMEDIATE,
    maxTabLeaves:
      body.maxTabLeaves !== undefined
        ? body.maxTabLeaves
        : existing?.maxTabLeaves ?? null,
    targetMode,
    targetStudentIds:
      targetMode === assessmentTargetModes.SELECTED_STUDENTS ? targetStudentIds : [],
  };
};

const isLockedWindowExtensionOnly = (existing, body) => {
  const keys = Object.keys(body);
  if (keys.length !== 1) return false;
  const key = keys[0];
  if (key !== "windowEnd" && key !== "closesAt") return false;
  const nextEnd = body[key] ? new Date(body[key]) : null;
  if (!nextEnd || !existing.closesAt) return false;
  return nextEnd.getTime() > new Date(existing.closesAt).getTime();
};

export const createAssessment = async (req, res) => {
  const assessment = await prisma.$transaction(
    async (transaction) => {
      const course = await transaction.course.findUnique({ where: { id: req.body.courseId } });
      if (!course) throw new AppError(messages.course.notFound, 404, "NOT_FOUND");
      await assertAssessmentManager(req.authUser, course.teacherId, transaction);
      const rawSelections = req.body.questions ?? req.body.questionIds;
      if (!Array.isArray(rawSelections) || rawSelections.length === 0) {
        throw new AppError(messages.assessment.noQuestions, 400, "NO_QUESTIONS");
      }
      const settings = await normalizeAssessmentBody(req.body, transaction);
      await validateAssessmentSettings(
        { ...settings, courseId: req.body.courseId, type: req.body.type, lessonId: req.body.lessonId ?? null },
        transaction,
        rawSelections.length
      );
      const snapshots = await snapshotAssessmentQuestions(rawSelections, course.teacherId, transaction);
      return transaction.assessment.create({
        data: {
          ...settings,
          courseId: req.body.courseId,
          type: req.body.type,
          title: req.body.title,
          lessonId: req.body.lessonId ?? null,
          teacherId: course.teacherId,
          totalPoints: Number(snapshots.reduce((sum, question) => sum + question.points, 0).toFixed(2)),
          questions: { create: snapshots },
        },
        include: assessmentDetailInclude,
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 }
  );
  return res.status(201).json({
    message: messages.assessment.created,
    success: true,
    data: formatTeacherAssessment(assessment),
  });
};

export const updateAssessment = async (req, res) => {
  const assessment = await prisma.$transaction(
    async (transaction) => {
      const existing = await transaction.assessment.findUnique({
        where: { id: req.validatedParams.assessmentId },
        include: assessmentDetailInclude,
      });
      if (!existing) throw new AppError(messages.assessment.notExist, 404, "NOT_FOUND");
      await assertAssessmentManager(req.authUser, existing.teacherId, transaction);
      const attemptCount = existing._count?.attempts ?? 0;

      if (
        existing.status === assessmentStatuses.CLOSED ||
        existing.status === assessmentStatuses.ARCHIVED
      ) {
        throw new AppError(messages.assessment.locked, 409, "ASSESSMENT_LOCKED");
      }

      if (attemptCount > 0) {
        if (
          existing.status === assessmentStatuses.PUBLISHED &&
          isLockedWindowExtensionOnly(existing, req.body)
        ) {
          const nextClose = new Date(req.body.windowEnd ?? req.body.closesAt);
          return transaction.assessment.update({
            where: { id: existing.id },
            data: { closesAt: nextClose },
            include: assessmentDetailInclude,
          });
        }
        throw new AppError(messages.assessment.locked, 409, "ASSESSMENT_LOCKED");
      }

      const rawSelections = req.body.questions ?? req.body.questionIds;
      const poolSize =
        rawSelections !== undefined ? rawSelections.length : existing.questions.length;
      if (rawSelections !== undefined && (!Array.isArray(rawSelections) || rawSelections.length === 0)) {
        throw new AppError(messages.assessment.noQuestions, 400, "NO_QUESTIONS");
      }

      const settings = await normalizeAssessmentBody(req.body, transaction, existing);
      await validateAssessmentSettings(
        {
          ...existing,
          ...settings,
          courseId: existing.courseId,
          type: req.body.type ?? existing.type,
          lessonId: req.body.lessonId !== undefined ? req.body.lessonId : existing.lessonId,
        },
        transaction,
        poolSize
      );
      if (
        existing.status === assessmentStatuses.PUBLISHED &&
        settings.closesAt &&
        settings.closesAt <= new Date()
      ) {
        throw new AppError(messages.assessment.windowInvalid, 400, "ASSESSMENT_WINDOW_INVALID");
      }
      const snapshots = rawSelections
        ? await snapshotAssessmentQuestions(rawSelections, existing.teacherId, transaction)
        : null;
      const updated = await transaction.assessment.update({
        where: { id: existing.id },
        data: {
          ...settings,
          ...(snapshots && {
            totalPoints: Number(snapshots.reduce((sum, question) => sum + question.points, 0).toFixed(2)),
            questions: { deleteMany: {}, create: snapshots },
          }),
        },
        include: assessmentDetailInclude,
      });
      if (
        existing.status === assessmentStatuses.PUBLISHED &&
        existing.targetMode !== assessmentTargetModes.ALL_TRACK_STUDENTS &&
        updated.targetMode === assessmentTargetModes.ALL_TRACK_STUDENTS
      ) {
        await notifyCourseStudents(
          {
            courseId: existing.courseId,
            lessonId: existing.lessonId,
            packagesOnly: false,
            isFree: true,
            type: "assessment_published",
            title: `New ${updated.type}`,
            body: updated.title,
            entityId: existing.id,
            eventKey: `assessment_opened_free:${existing.id}`,
          },
          transaction
        );
      }
      return updated;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 }
  );
  return res.status(200).json({
    message: messages.assessment.updated,
    success: true,
    data: formatTeacherAssessment(assessment),
  });
};

export const publishAssessment = async (req, res) => {
  const assessment = await prisma.$transaction(
    async (transaction) => {
      const existing = await transaction.assessment.findUnique({
        where: { id: req.validatedParams.assessmentId },
        include: assessmentDetailInclude,
      });
      if (!existing) throw new AppError(messages.assessment.notExist, 404, "NOT_FOUND");
      await assertAssessmentManager(req.authUser, existing.teacherId, transaction);
      if (existing.status !== assessmentStatuses.DRAFT) {
        throw new AppError(messages.assessment.draftOnly, 409, "ASSESSMENT_LOCKED");
      }
      if (existing.questions.length === 0) {
        throw new AppError(messages.assessment.noQuestions, 400, "NO_QUESTIONS");
      }
      if (existing.randomCount != null && existing.randomCount > existing.questions.length) {
        throw new AppError(messages.assessment.poolTooSmall, 400, "POOL_TOO_SMALL");
      }
      if (existing.opensAt && existing.closesAt && existing.closesAt <= existing.opensAt) {
        throw new AppError(messages.assessment.windowInvalid, 400, "ASSESSMENT_WINDOW_INVALID");
      }
      if (existing.closesAt && existing.closesAt <= new Date()) {
        throw new AppError(messages.assessment.notOpen, 409, "ASSESSMENT_WINDOW_INVALID");
      }
      const published = await transaction.assessment.update({
        where: { id: existing.id },
        data: { status: assessmentStatuses.PUBLISHED, publishedAt: new Date() },
        include: assessmentDetailInclude,
      });
      const lesson = existing.lessonId
        ? await transaction.lesson.findUnique({ where: { id: existing.lessonId } })
        : null;
      await notifyCourseStudents(
        {
          courseId: existing.courseId,
          lessonId: existing.lessonId,
          packagesOnly: false,
          isFree:
            existing.targetMode === assessmentTargetModes.ALL_TRACK_STUDENTS ||
            (existing.type !== assessmentTypes.EXAM && Boolean(lesson?.isFree)),
          type: "assessment_published",
          title: `New ${existing.type}`,
          body: existing.title,
          entityId: existing.id,
          eventKey: `assessment_published:${existing.id}`,
        },
        transaction
      );
      return published;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
  );
  return res.status(200).json({
    message: messages.assessment.published,
    success: true,
    data: formatTeacherAssessment(assessment),
  });
};

export const closeAssessment = async (req, res) => {
  const assessment = await prisma.$transaction(
    async (transaction) => {
      const existing = await transaction.assessment.findUnique({
        where: { id: req.validatedParams.assessmentId },
      });
      if (!existing) throw new AppError(messages.assessment.notExist, 404, "NOT_FOUND");
      await assertAssessmentManager(req.authUser, existing.teacherId, transaction);
      if (existing.status !== assessmentStatuses.PUBLISHED) {
        throw new AppError(messages.assessment.notOpen, 409, "ASSESSMENT_NOT_OPEN");
      }
      const closed = await transaction.assessment.update({
        where: { id: existing.id },
        data: { status: assessmentStatuses.CLOSED, closedAt: new Date() },
        include: assessmentDetailInclude,
      });
      const lesson = existing.lessonId
        ? await transaction.lesson.findUnique({ where: { id: existing.lessonId } })
        : null;
      await notifyCourseStudents(
        {
          courseId: existing.courseId,
          lessonId: existing.lessonId,
          packagesOnly: false,
          isFree:
            existing.targetMode === assessmentTargetModes.ALL_TRACK_STUDENTS ||
            (existing.type !== assessmentTypes.EXAM && Boolean(lesson?.isFree)),
          type: "assessment_closed",
          title: "Assessment closed",
          body: existing.title,
          entityId: existing.id,
          eventKey: `assessment_closed:${existing.id}`,
        },
        transaction
      );
      return closed;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
  );
  return res.status(200).json({
    message: messages.assessment.closed,
    success: true,
    data: formatTeacherAssessment(assessment),
  });
};

export const archiveAssessment = async (req, res) => {
  const assessment = await prisma.$transaction(
    async (transaction) => {
      const existing = await transaction.assessment.findUnique({
        where: { id: req.validatedParams.assessmentId },
        include: assessmentDetailInclude,
      });
      if (!existing) throw new AppError(messages.assessment.notExist, 404, "NOT_FOUND");
      await assertAssessmentManager(req.authUser, existing.teacherId, transaction);
      if ((existing._count?.attempts ?? 0) > 0) {
        throw new AppError(messages.assessment.locked, 409, "ASSESSMENT_LOCKED");
      }
      return transaction.assessment.update({
        where: { id: existing.id },
        data: { status: assessmentStatuses.ARCHIVED, archivedAt: new Date() },
        include: assessmentDetailInclude,
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
  );
  return res.status(200).json({
    message: messages.assessment.archived,
    success: true,
    data: formatTeacherAssessment(assessment),
  });
};

export const getAssessmentById = async (req, res, next) => {
  const assessment = await Assessment.findUnique({
    where: { id: req.validatedParams.assessmentId },
    include: assessmentDetailInclude,
  });
  if (!assessment) return next(new AppError(messages.assessment.notExist, 404, "NOT_FOUND"));
  const student = req.authUser.roles === roles.STUDENT;
  if (student) {
    if (
      assessment.status === assessmentStatuses.DRAFT ||
      assessment.status === assessmentStatuses.ARCHIVED
    ) {
      return next(new AppError(messages.assessment.notExist, 404, "NOT_FOUND"));
    }
    await assertAssessmentStudentAccess(req.authUser.id, assessment);
  } else {
    await assertAssessmentManager(req.authUser, assessment.teacherId);
  }
  return res.status(200).json({
    message: messages.assessment.fetchedSuccessfully,
    success: true,
    data: formatAssessment(assessment, student),
  });
};

export const getAssessments = async (req, res) => {
  await assertAssessmentManager(req.authUser, req.authUser.id);
  const { page, courseId, teacherId, lessonId, type, status, q } = req.validatedQuery;
  const pageSize = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const where = {
    ...(req.authUser.roles === roles.TEACHER ? { teacherId: req.authUser.id } : teacherId && { teacherId }),
    ...(courseId && { courseId }),
    ...(lessonId && { lessonId }),
    ...(type && { type }),
    ...(status && { status }),
    ...(q && { title: { contains: q, mode: "insensitive" } }),
  };
  const [assessments, total] = await Promise.all([
    Assessment.findMany({
      where,
      include: assessmentDetailInclude,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    Assessment.count({ where }),
  ]);
  const items = assessments.map(formatTeacherAssessment);
  return res.status(200).json({
    message: messages.assessment.fetchedSuccessfully,
    success: true,
    items,
    page,
    pageSize,
    total,
    count: total,
    data: items,
    pagination: { page, limit: pageSize, total, pages: Math.ceil(total / pageSize) },
  });
};

export const getCourseAssessments = async (req, res, next) => {
  const course = await Course.findUnique({ where: { id: req.validatedParams.courseId } });
  if (!course) return next(new AppError(messages.course.notFound, 404, "NOT_FOUND"));
  const student = req.authUser.roles === roles.STUDENT;
  if (!student) await assertAssessmentManager(req.authUser, course.teacherId);
  const query = req.validatedQuery ?? {};
  const rawQuery = req.query ?? {};
  const wantsTeacherPagination =
    !student &&
    Boolean(
      rawQuery.page !== undefined ||
      rawQuery.pageSize !== undefined ||
      rawQuery.limit !== undefined ||
      query.type ||
      query.status ||
      query.q
    );

  if (wantsTeacherPagination) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? query.limit ?? 20;
    const where = {
      courseId: course.id,
      ...(query.type && { type: query.type }),
      ...(query.status && { status: query.status }),
      ...(query.q && { title: { contains: query.q, mode: "insensitive" } }),
    };
    const [assessments, total] = await Promise.all([
      Assessment.findMany({
        where,
        include: assessmentDetailInclude,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      Assessment.count({ where }),
    ]);
    const items = assessments.map(formatTeacherAssessment);
    return res.status(200).json({
      message: messages.assessment.fetchedSuccessfully,
      success: true,
      items,
      page,
      pageSize,
      total,
      count: total,
      data: items,
      pagination: { page, limit: pageSize, total, pages: Math.ceil(total / pageSize) },
    });
  }

  const assessments = await Assessment.findMany({
    where: {
      courseId: course.id,
      ...(student && { status: { in: [assessmentStatuses.PUBLISHED, assessmentStatuses.CLOSED] } }),
    },
    include: assessmentDetailInclude,
    orderBy: { createdAt: "desc" },
  });
  let visible = assessments;
  if (student) {
    const accessibleCourseIds = await loadStudentEntitlementCourseSet(req.authUser.id, [course.id]);
    const checked = await Promise.all(
      assessments.map(async (assessment) =>
        (await hasAssessmentEntitlement(req.authUser.id, assessment, prisma, new Date(), accessibleCourseIds))
          ? assessment
          : null
      )
    );
    visible = checked.filter(Boolean);
  }
  const items = visible.map((assessment) => formatAssessment(assessment, student));
  return res.status(200).json({
    message: messages.assessment.fetchedSuccessfully,
    success: true,
    items,
    page: 1,
    pageSize: Math.max(1, items.length),
    total: items.length,
    count: items.length,
    data: items,
  });
};

// GET /api/assessments/courses/:courseId/students (strictly { id, name } — ZERO contact PII)
export const getCourseAssessmentStudents = async (req, res, next) => {
  const course = await Course.findUnique({ where: { id: req.validatedParams.courseId } });
  if (!course) return next(new AppError(messages.course.notFound, 404, "NOT_FOUND"));
  await assertAssessmentManager(req.authUser, course.teacherId);
  const studentIds = await getCourseEnrolledStudentIds(course.id);
  const students = studentIds.length
    ? await prisma.user.findMany({
        where: { id: { in: studentIds }, roles: roles.STUDENT },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      })
    : [];
  return res.status(200).json({ items: students });
};

// GET /api/assessments/:assessmentId/attempts (SQL-filtered, paginated teacher results + DB-aggregated summary)
export const getAssessmentAttempts = async (req, res, next) => {
  const { assessmentId } = req.validatedParams;
  const { page, q, suspicious } = req.validatedQuery;
  const pageSize = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const now = new Date();

  const assessment = await Assessment.findUnique({ where: { id: assessmentId } });
  if (!assessment) return next(new AppError(messages.assessment.notExist, 404, "NOT_FOUND"));
  await assertAssessmentManager(req.authUser, assessment.teacherId);

  // Only inspect & finalize still-open attempts instead of pulling all historical attempts into memory.
  const openAttempts = await prisma.assessmentAttempt.findMany({
    where: { assessmentId, status: attemptStatuses.IN_PROGRESS },
    include: attemptInclude,
  });
  for (const attempt of openAttempts) {
    await prisma.$transaction(
      (tx) => finalizeAttempt(attempt, tx, now),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 }
    );
  }

  const trimmedQ = q ? q.trim() : "";
  const filteredWhere = {
    assessmentId,
    ...(suspicious !== undefined ? { suspicious } : {}),
    ...(trimmedQ ? { student: { is: { name: { contains: trimmedQ, mode: "insensitive" } } } } : {}),
  };

  const [pagedRows, total, scoreAgg, manualCount, autoCount, suspiciousCount] = await Promise.all([
    prisma.assessmentAttempt.findMany({
      where: filteredWhere,
      select: {
        id: true,
        studentId: true,
        student: { select: { id: true, name: true } },
        score: true,
        totalPoints: true,
        startedAt: true,
        submittedAt: true,
        submissionReason: true,
        tabLeaves: true,
        suspicious: true,
      },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.assessmentAttempt.count({ where: filteredWhere }),
    prisma.assessmentAttempt.aggregate({
      where: { assessmentId, score: { not: null } },
      _avg: { score: true },
    }),
    prisma.assessmentAttempt.count({ where: { assessmentId, submissionReason: "manual" } }),
    prisma.assessmentAttempt.count({
      where: {
        assessmentId,
        submissionReason: { not: null },
        NOT: { submissionReason: "manual" },
      },
    }),
    prisma.assessmentAttempt.count({ where: { assessmentId, suspicious: true } }),
  ]);

  const rawAvg = scoreAgg?._avg?.score;
  const averageScore = typeof rawAvg === "number" ? Number(rawAvg.toFixed(2)) : null;

  return res.status(200).json({
    items: pagedRows.map(formatTeacherAttemptSummary),
    page,
    pageSize,
    total,
    summary: { averageScore, manualCount, autoCount, suspiciousCount },
  });
};

// GET /api/assessments/:assessmentId/attempts/:attemptId (teacher frozen attempt review)
export const getAssessmentAttemptDetail = async (req, res, next) => {
  const { assessmentId, attemptId } = req.validatedParams;
  const now = new Date();
  const assessment = await Assessment.findUnique({ where: { id: assessmentId } });
  if (!assessment) return next(new AppError(messages.assessment.notExist, 404, "NOT_FOUND"));
  await assertAssessmentManager(req.authUser, assessment.teacherId);

  const attempt = await prisma.assessmentAttempt.findFirst({
    where: { id: attemptId, assessmentId },
    include: attemptInclude,
  });
  if (!attempt) return next(new AppError(messages.attempt.notExist, 404, "NOT_FOUND"));

  const resolved =
    attempt.status === attemptStatuses.IN_PROGRESS
      ? await prisma.$transaction(
          (tx) => finalizeAttempt(attempt, tx, now),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 }
        )
      : attempt;

  return res.status(200).json(formatTeacherAttemptDetail(resolved));
};
