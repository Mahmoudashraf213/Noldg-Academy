import { Prisma } from "@prisma/client";
import { Question, User, prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { questionStatuses, questionTypes, roles, teacherApprovalStatuses } from "../../utils/constant/enum.js";
import {
  createQuestionSchema,
  hasDistinctOptions,
  isTargetMcqInput,
  normalizeQuestionOptions,
} from "./question.validation.js";

// Follow the existing requirement that teachers are approved before managing content.
const assertQuestionBankAccess = async (authUser, transaction = prisma) => {
  if (authUser.roles !== roles.TEACHER) return;
  const profile = await transaction.teacherProfile.findFirst({
    where: { userId: authUser.id, approvalStatus: teacherApprovalStatuses.APPROVED },
    select: { id: true },
  });
  if (!profile) throw new AppError(messages.teacher.approvalRequired, 403, "FORBIDDEN");
};

export const formatQuestion = (question, used = false) => {
  if (question.type === questionTypes.SINGLE_CHOICE && typeof question.correctAnswer === "number") {
    return {
      id: question.id,
      type: "multiple_choice",
      text: question.text,
      ...(question.imageUrl ? { imageUrl: question.imageUrl } : {}),
      options: normalizeQuestionOptions(question.options),
      correctIndex: question.correctAnswer,
      ...(question.explanation ? { explanation: question.explanation } : {}),
      ...(question.subjectId ? { subjectId: question.subjectId } : {}),
      ...(question.lessonId ? { lessonId: question.lessonId } : {}),
      ...(question.difficulty ? { difficulty: question.difficulty } : {}),
      status: question.status || questionStatuses.ACTIVE,
      used: Boolean(used),
    };
  }
  return {
    id: question.id,
    text: question.text,
    legacyType: question.type === questionTypes.SINGLE_CHOICE ? "multiple_choice" : question.type,
    options: (Array.isArray(question.options) ? question.options : []).map((opt) =>
      typeof opt === "string" ? opt : opt?.text ?? ""
    ),
    ...(question.correctAnswer !== null && question.correctAnswer !== undefined
      ? { correctAnswer: question.correctAnswer }
      : {}),
    supported: false,
  };
};

const toStoredQuestionData = (input, teacherId) => {
  const targetMcq = isTargetMcqInput(input);
  const storedType = targetMcq ? questionTypes.SINGLE_CHOICE : input.type;
  const normalizedOptions =
    storedType === questionTypes.SINGLE_CHOICE || storedType === questionTypes.MULTIPLE_CHOICE
      ? normalizeQuestionOptions(input.options)
      : [];
  const storedCorrectAnswer = targetMcq
    ? (input.correctIndex ?? input.correctAnswer)
    : (input.correctAnswer ?? Prisma.DbNull);

  if (storedType === questionTypes.SINGLE_CHOICE) {
    if (
      normalizedOptions.length < 2 ||
      normalizedOptions.length > 5 ||
      !hasDistinctOptions(normalizedOptions) ||
      typeof storedCorrectAnswer !== "number" ||
      storedCorrectAnswer < 0 ||
      storedCorrectAnswer >= normalizedOptions.length
    ) {
      throw new AppError(messages.question.invalid, 400, "QUESTION_INVALID");
    }
  }

  return {
    ...(teacherId ? { teacherId } : {}),
    text: input.text,
    imageUrl: input.imageUrl ? input.imageUrl : null,
    type: storedType,
    options: normalizedOptions,
    correctAnswer: storedCorrectAnswer,
    explanation: input.explanation ?? "",
    subjectId: input.subjectId || null,
    lessonId: input.lessonId || null,
    difficulty: input.difficulty || null,
    status: input.status || questionStatuses.ACTIVE,
  };
};

// Create in the teacher's own bank or let account managers select the owning teacher.
export const createQuestion = async (req, res, next) => {
  await assertQuestionBankAccess(req.authUser);
  const teacherId = req.authUser.roles === roles.TEACHER
    ? req.authUser.id
    : req.validatedParams.teacherId;
  const teacher = await User.findFirst({
    where: { id: teacherId, roles: roles.TEACHER },
    select: { id: true },
  });
  if (!teacher) return next(new AppError(messages.user.notExist, 404, "NOT_FOUND"));
  const data = toStoredQuestionData(req.body, teacherId);
  const question = await Question.create({ data });
  return res.status(201).json({
    message: messages.question.created,
    success: true,
    data: formatQuestion(question, false),
  });
};

// Questions remain independent of courses and are scoped to their owning teacher.
export const getQuestions = async (req, res) => {
  await assertQuestionBankAccess(req.authUser);
  const { page, type, teacherId, subjectId, lessonId, courseId, difficulty, status, q } = req.validatedQuery;
  const pageSize = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const ownerId = req.authUser.roles === roles.TEACHER ? req.authUser.id : teacherId;

  let courseFilter = null;
  if (courseId) {
    const course = await prisma.course.findFirst({
      where: { id: courseId, ...(ownerId ? { teacherId: ownerId } : {}) },
      select: { subjectId: true, lessons: { select: { id: true } } },
    });
    if (course) {
      const lessonIds = course.lessons.map((l) => l.id);
      courseFilter = {
        OR: [
          { subjectId: course.subjectId },
          ...(lessonIds.length ? [{ lessonId: { in: lessonIds } }] : []),
          { subjectId: null, lessonId: null },
        ],
      };
    }
  }

  const where = {
    ...(ownerId && { teacherId: ownerId }),
    ...(type && { type }),
    ...(subjectId && { subjectId }),
    ...(lessonId && { lessonId }),
    ...(difficulty && { difficulty }),
    ...(status && { status }),
    ...(q && { text: { contains: q, mode: "insensitive" } }),
    ...(courseFilter ? { AND: [courseFilter] } : {}),
  };

  const [questions, total] = await Promise.all([
    Question.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    Question.count({ where }),
  ]);

  const ids = questions.map((item) => item.id);
  const usedRows = ids.length
    ? await prisma.assessmentQuestion.findMany({
        where: { sourceQuestionId: { in: ids } },
        select: { sourceQuestionId: true },
        distinct: ["sourceQuestionId"],
      })
    : [];
  const usedSet = new Set(usedRows.map((row) => row.sourceQuestionId));
  const items = questions.map((item) => formatQuestion(item, usedSet.has(item.id)));

  return res.status(200).json({
    message: messages.question.fetchedSuccessfully,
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

export const getQuestionById = async (req, res, next) => {
  await assertQuestionBankAccess(req.authUser);
  const question = await Question.findFirst({
    where: {
      id: req.validatedParams.questionId,
      ...(req.authUser.roles === roles.TEACHER && { teacherId: req.authUser.id }),
    },
  });
  if (!question) return next(new AppError(messages.question.notExist, 404, "NOT_FOUND"));
  const usedRow = await prisma.assessmentQuestion.findFirst({
    where: { sourceQuestionId: question.id },
    select: { id: true },
  });
  return res.status(200).json({
    message: messages.question.fetchedSuccessfully,
    success: true,
    data: formatQuestion(question, Boolean(usedRow)),
  });
};

// Validate the final content atomically when options or question types are changed.
export const updateQuestion = async (req, res) => {
  const result = await prisma.$transaction(async (transaction) => {
    await assertQuestionBankAccess(req.authUser, transaction);
    const question = await transaction.question.findFirst({
      where: {
        id: req.validatedParams.questionId,
        ...(req.authUser.roles === roles.TEACHER && { teacherId: req.authUser.id }),
      },
    });
    if (!question) throw new AppError(messages.question.notExist, 404, "NOT_FOUND");
    const isTargetEdit =
      isTargetMcqInput(req.body) ||
      (question.type === questionTypes.SINGLE_CHOICE && typeof question.correctAnswer === "number" && !req.body.type);
    const merged = {
      text: req.body.text ?? question.text,
      type: isTargetEdit ? questionTypes.MULTIPLE_CHOICE : (req.body.type ?? question.type),
      imageUrl: req.body.imageUrl !== undefined ? req.body.imageUrl : question.imageUrl,
      options: req.body.options !== undefined ? req.body.options : question.options,
      ...(isTargetEdit
        ? { correctIndex: req.body.correctIndex ?? req.body.correctAnswer ?? question.correctAnswer }
        : { correctAnswer: req.body.correctAnswer !== undefined ? req.body.correctAnswer : question.correctAnswer }),
      explanation: req.body.explanation !== undefined ? req.body.explanation : question.explanation,
      subjectId: req.body.subjectId !== undefined ? req.body.subjectId : question.subjectId,
      lessonId: req.body.lessonId !== undefined ? req.body.lessonId : question.lessonId,
      difficulty: req.body.difficulty !== undefined ? req.body.difficulty : question.difficulty,
      status: req.body.status !== undefined ? req.body.status : question.status,
    };
    const { error, value } = createQuestionSchema.validate(merged, { abortEarly: false });
    if (error) throw new AppError(messages.question.invalid, 400, "QUESTION_INVALID");
    const stored = toStoredQuestionData(value);
    const updated = await transaction.question.update({
      where: { id: question.id },
      data: stored,
    });
    const usedRow = await transaction.assessmentQuestion.findFirst({
      where: { sourceQuestionId: question.id },
      select: { id: true },
    });
    return { updated, used: Boolean(usedRow) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  return res.status(200).json({
    message: messages.question.updated,
    success: true,
    data: formatQuestion(result.updated, result.used),
  });
};

const changeQuestionStatus = (targetStatus, successMessage) => async (req, res, next) => {
  await assertQuestionBankAccess(req.authUser);
  const existing = await Question.findFirst({
    where: {
      id: req.validatedParams.questionId,
      ...(req.authUser.roles === roles.TEACHER && { teacherId: req.authUser.id }),
    },
  });
  if (!existing) return next(new AppError(messages.question.notExist, 404, "NOT_FOUND"));
  const [updated, usedRow] = await Promise.all([
    Question.update({ where: { id: existing.id }, data: { status: targetStatus } }),
    prisma.assessmentQuestion.findFirst({ where: { sourceQuestionId: existing.id }, select: { id: true } }),
  ]);
  return res.status(200).json({
    message: successMessage,
    success: true,
    data: formatQuestion(updated, Boolean(usedRow)),
  });
};

export const archiveQuestion = changeQuestionStatus(questionStatuses.ARCHIVED, messages.question.archived);
export const restoreQuestion = changeQuestionStatus(questionStatuses.ACTIVE, messages.question.restored);

export const deleteQuestion = async (req, res, next) => {
  await assertQuestionBankAccess(req.authUser);
  const existing = await Question.findFirst({
    where: {
      id: req.validatedParams.questionId,
      ...(req.authUser.roles === roles.TEACHER && { teacherId: req.authUser.id }),
    },
    select: { id: true },
  });
  if (!existing) return next(new AppError(messages.question.notExist, 404, "NOT_FOUND"));
  const used = await prisma.assessmentQuestion.findFirst({
    where: { sourceQuestionId: existing.id },
    select: { id: true },
  });
  if (used) return next(new AppError(messages.question.inUse, 409, "QUESTION_IN_USE"));
  await Question.delete({ where: { id: existing.id } });
  return res.status(200).json({ message: messages.question.deleted, success: true });
};
