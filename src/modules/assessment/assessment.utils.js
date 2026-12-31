import { Prisma } from "@prisma/client";
import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import {
  assessmentShowResults,
  assessmentStatuses,
  assessmentTargetModes,
  assessmentTypes,
  questionStatuses,
  roles,
  teacherApprovalStatuses,
} from "../../utils/constant/enum.js";
import { hasLessonAccess } from "../lesson/lesson-access.utils.js";
import { getWatchRequirement } from "../learning/learning.utils.js";

export const assessmentDetailInclude = {
  questions: { orderBy: { position: "asc" } },
  _count: { select: { attempts: true } },
};

export const assertAssessmentManager = async (authUser, teacherId, transaction = prisma) => {
  if (authUser.roles !== roles.TEACHER) return;
  if (authUser.id !== teacherId) throw new AppError(messages.user.unauthorized, 403, "FORBIDDEN");
  const profile = await transaction.teacherProfile.findFirst({
    where: { userId: authUser.id, approvalStatus: teacherApprovalStatuses.APPROVED },
    select: { id: true },
  });
  if (!profile) throw new AppError(messages.teacher.approvalRequired, 403, "FORBIDDEN");
};

export const getPlatformQuizThreshold = async (transaction = prisma) => {
  if (!transaction?.platformSettings?.findUnique) return 75;
  const settings = await transaction.platformSettings.findUnique({
    where: { settingsKey: "platform" },
    select: { quizUnlockWatchPercentage: true },
  });
  return settings?.quizUnlockWatchPercentage ?? 75;
};

export const getCourseEnrolledStudentIds = async (courseId, transaction = prisma) => {
  const accesses = await transaction.productAccess.findMany({
    where: { product: { is: { courseId } } },
    select: { studentId: true },
    distinct: ["studentId"],
  });
  return accesses.map((row) => row.studentId);
};

export const isStudentTargeted = (studentId, assessment) => {
  if (assessment.targetMode !== assessmentTargetModes.SELECTED_STUDENTS) return true;
  return Array.isArray(assessment.targetStudentIds) && assessment.targetStudentIds.includes(studentId);
};

// Bank edits and deletion must not change an assessment's saved question content.
export const snapshotAssessmentQuestions = async (selections, teacherId, transaction) => {
  if (!Array.isArray(selections) || selections.length === 0) {
    throw new AppError(messages.assessment.noQuestions, 400, "NO_QUESTIONS");
  }
  const normalized = selections.map((entry) =>
    typeof entry === "string" ? { questionId: entry, points: 1 } : entry
  );
  const questions = await transaction.question.findMany({
    where: {
      teacherId,
      status: { not: questionStatuses.ARCHIVED },
      id: { in: normalized.map(({ questionId }) => questionId) },
    },
  });
  if (questions.length !== normalized.length) {
    throw new AppError(messages.assessment.invalidQuestions, 400, "QUESTION_INVALID");
  }
  const byId = new Map(questions.map((question) => [question.id, question]));
  return normalized.map(({ questionId, points }, position) => {
    const question = byId.get(questionId);
    return {
      sourceQuestionId: question.id,
      position,
      text: question.text,
      imageUrl: question.imageUrl ?? null,
      type: question.type,
      options: question.options,
      correctAnswer: question.correctAnswer ?? Prisma.DbNull,
      explanation: question.explanation ?? "",
      points,
    };
  });
};

export const validateAssessmentSettings = async (settings, transaction, poolSize = null) => {
  const opensAt = settings.opensAt ? new Date(settings.opensAt) : null;
  const closesAt = settings.closesAt ? new Date(settings.closesAt) : null;
  if (opensAt && closesAt && closesAt <= opensAt) {
    throw new AppError(messages.assessment.windowInvalid, 400, "ASSESSMENT_WINDOW_INVALID");
  }
  if (settings.type === assessmentTypes.EXAM) {
    if (!opensAt || !closesAt) {
      throw new AppError(messages.assessment.windowInvalid, 400, "ASSESSMENT_WINDOW_INVALID");
    }
    if (!settings.durationMinutes || settings.durationMinutes < 1) {
      throw new AppError(messages.error.invalidRequest, 400, "QUESTION_INVALID");
    }
  }
  if (settings.type === assessmentTypes.HOMEWORK) {
    if (!opensAt || !closesAt) {
      throw new AppError(messages.assessment.windowInvalid, 400, "ASSESSMENT_WINDOW_INVALID");
    }
  }
  if (settings.type === assessmentTypes.QUIZ && !settings.lessonId) {
    throw new AppError(messages.assessment.invalidLesson, 400, "QUESTION_INVALID");
  }
  if (
    settings.randomCount != null &&
    poolSize !== null &&
    settings.randomCount > poolSize
  ) {
    throw new AppError(messages.assessment.poolTooSmall, 400, "POOL_TOO_SMALL");
  }
  const targetMode = settings.targetMode || assessmentTargetModes.ALL_COURSE_STUDENTS;
  const studentIds = Array.isArray(settings.targetStudentIds) ? settings.targetStudentIds : [];
  if (targetMode !== assessmentTargetModes.SELECTED_STUDENTS && studentIds.length > 0) {
    throw new AppError(messages.assessment.targetStudentInvalid, 400, "TARGET_STUDENT_INVALID");
  }
  if (targetMode === assessmentTargetModes.SELECTED_STUDENTS) {
    if (studentIds.length === 0) {
      throw new AppError(messages.assessment.targetStudentInvalid, 400, "TARGET_STUDENT_INVALID");
    }
    const enrolled = new Set(await getCourseEnrolledStudentIds(settings.courseId, transaction));
    if (studentIds.some((id) => !enrolled.has(id))) {
      throw new AppError(messages.assessment.targetStudentInvalid, 400, "TARGET_STUDENT_INVALID");
    }
  }
  for (const lessonId of [settings.lessonId, settings.watchLessonId].filter(Boolean)) {
    const lesson = await transaction.lesson.findFirst({ where: { id: lessonId, courseId: settings.courseId } });
    if (!lesson) throw new AppError(messages.assessment.invalidLesson, 400, "QUESTION_INVALID");
    if (
      lessonId === settings.watchLessonId &&
      (!lesson.video?.publicId || !Number.isFinite(Number(lesson.video.duration)) || Number(lesson.video.duration) <= 0)
    ) {
      throw new AppError(messages.learning.videoUnavailable, 400, "VIDEO_UNAVAILABLE");
    }
  }
};

// Any active course product access (single lesson or package) grants course exam & course-wide homework entitlement.
export const loadStudentEntitlementCourseSet = async (studentId, courseIds, transaction = prisma) => {
  const uniqueIds = [...new Set((courseIds ?? []).filter(Boolean))];
  if (uniqueIds.length === 0) return new Set();
  const rows = await transaction.productAccess.findMany({
    where: { studentId, product: { is: { courseId: { in: uniqueIds } } } },
    select: { product: { select: { courseId: true } } },
  });
  return new Set(rows.map((row) => row.product?.courseId).filter(Boolean));
};

export const hasAssessmentEntitlement = async (
  studentId,
  assessment,
  transaction = prisma,
  now = new Date(),
  accessibleCourseIds = null
) => {
  if (assessment.targetMode === assessmentTargetModes.ALL_TRACK_STUDENTS) {
    const courseTrackId =
      assessment.course?.trackId ??
      (await transaction.course.findUnique({ where: { id: assessment.courseId }, select: { trackId: true } }))?.trackId;
    if (!courseTrackId) return false;
    const student = await transaction.user.findUnique({ where: { id: studentId }, select: { trackId: true } });
    return Boolean(student?.trackId && student.trackId === courseTrackId);
  }
  if (assessment.type === assessmentTypes.EXAM) {
    if (accessibleCourseIds) return accessibleCourseIds.has(assessment.courseId);
    return Boolean(
      await transaction.productAccess.findFirst({
        where: { studentId, product: { is: { courseId: assessment.courseId } } },
        select: { id: true },
      })
    );
  }
  if (assessment.lessonId) {
    const lesson =
      assessment.lesson ?? (await transaction.lesson.findUnique({ where: { id: assessment.lessonId } }));
    return lesson ? hasLessonAccess(studentId, lesson, now, transaction) : false;
  }
  if (accessibleCourseIds) return accessibleCourseIds.has(assessment.courseId);
  return Boolean(
    await transaction.productAccess.findFirst({
      where: { studentId, product: { is: { courseId: assessment.courseId } } },
      select: { id: true },
    })
  );
};

export const assertAssessmentStudentAccess = async (
  studentId,
  assessment,
  transaction = prisma,
  now = new Date(),
  { quizErrorCode = "ASSESSMENT_LOCKED" } = {}
) => {
  if (!(await hasAssessmentEntitlement(studentId, assessment, transaction, now))) {
    throw new AppError(messages.assessment.accessDenied, 403, "FORBIDDEN");
  }
  if (!isStudentTargeted(studentId, assessment)) {
    throw new AppError(messages.assessment.notTargeted, 403, "ASSESSMENT_NOT_TARGETED");
  }
  if (assessment.lessonId) {
    const lesson = await transaction.lesson.findUnique({ where: { id: assessment.lessonId } });
    const requirement = await getWatchRequirement(studentId, lesson, transaction);
    if (!requirement.isMet) {
      throw new AppError(messages.learning.prerequisiteRequired(lesson.requiredWatchPercentage), 403, "PREREQUISITE_NOT_MET");
    }
    if (assessment.type === assessmentTypes.QUIZ) {
      const threshold =
        typeof assessment.requiredWatchPercentage === "number"
          ? assessment.requiredWatchPercentage
          : await getPlatformQuizThreshold(transaction);
      const quizRequirement = await getWatchRequirement(
        studentId,
        { prerequisiteLessonId: lesson.id, requiredWatchPercentage: threshold },
        transaction
      );
      if (!quizRequirement.isMet) {
        throw new AppError(messages.learning.prerequisiteRequired(threshold), 403, quizErrorCode);
      }
    }
  }
  if (assessment.watchLessonId) {
    const requirement = await getWatchRequirement(
      studentId,
      {
        prerequisiteLessonId: assessment.watchLessonId,
        requiredWatchPercentage: assessment.requiredWatchPercentage,
      },
      transaction
    );
    if (!requirement.isMet) {
      throw new AppError(messages.learning.prerequisiteRequired(assessment.requiredWatchPercentage), 403, "PREREQUISITE_NOT_MET");
    }
  }
};

export const formatTeacherAssessment = (assessment) => {
  const questionIds = (assessment.questions ?? []).map((q) => q.sourceQuestionId || q.id);
  const targetMode = assessment.targetMode || assessmentTargetModes.ALL_COURSE_STUDENTS;
  const studentIds =
    targetMode === assessmentTargetModes.SELECTED_STUDENTS && Array.isArray(assessment.targetStudentIds)
      ? assessment.targetStudentIds
      : [];
  const attemptCount =
    typeof assessment._count?.attempts === "number"
      ? assessment._count.attempts
      : (assessment.attemptCount ?? 0);
  const isQuiz = assessment.type === assessmentTypes.QUIZ;
  const isHomework = assessment.type === assessmentTypes.HOMEWORK;
  return {
    id: assessment.id,
    type: assessment.type,
    courseId: assessment.courseId,
    ...(assessment.lessonId ? { lessonId: assessment.lessonId } : {}),
    title: assessment.title,
    status: assessment.status,
    questionIds,
    ...(assessment.randomCount != null ? { randomCount: assessment.randomCount } : {}),
    shuffle: assessment.shuffle ?? true,
    showResults: assessment.showResults || assessmentShowResults.IMMEDIATE,
    ...(assessment.maxTabLeaves != null ? { maxTabLeaves: assessment.maxTabLeaves } : {}),
    targetMode,
    studentIds,
    ...(!isQuiz && assessment.opensAt
      ? { windowStart: assessment.opensAt instanceof Date ? assessment.opensAt.toISOString() : assessment.opensAt }
      : {}),
    ...(!isQuiz && assessment.closesAt
      ? { windowEnd: assessment.closesAt instanceof Date ? assessment.closesAt.toISOString() : assessment.closesAt }
      : {}),
    ...(!isQuiz && !isHomework && assessment.durationMinutes != null
      ? { durationMinutes: assessment.durationMinutes }
      : {}),
    maxAttempts: isQuiz || isHomework ? 1 : assessment.maxAttempts,
    ...(isQuiz && assessment.requiredWatchPercentage != null
      ? { requiredWatchPercentage: assessment.requiredWatchPercentage }
      : {}),
    attemptCount,
  };
};

// Student assessment metadata never contains questions or answer keys before an attempt starts.
export const formatAssessment = (assessment, student = false) => {
  if (!student) return formatTeacherAssessment(assessment);
  const { questions, ...data } = assessment;
  return data;
};

export const isResultsVisibleForAttempt = (assessment, attemptStatus, now = new Date()) => {
  if (attemptStatus === "in_progress") return false;
  if ((assessment.showResults || assessmentShowResults.IMMEDIATE) === assessmentShowResults.IMMEDIATE) {
    return true;
  }
  if (
    assessment.status === assessmentStatuses.CLOSED ||
    assessment.status === assessmentStatuses.ARCHIVED
  ) {
    return true;
  }
  if (!assessment.closesAt) return true;
  return new Date(assessment.closesAt) <= now;
};
