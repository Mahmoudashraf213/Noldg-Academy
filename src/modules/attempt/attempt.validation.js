import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";
import { assessmentTypes, attemptStatuses, questionTypes } from "../../utils/constant/enum.js";

const legacyAnswerItem = joi.object({
  assessmentQuestionId: generalFields.objectId.required(),
  answer: joi.any().allow(null).required(),
});

const targetAnswerItem = joi.object({
  questionId: generalFields.objectId.required(),
  selectedIndex: joi.number().integer().min(0).allow(null).required(),
});

const answers = joi.array().items(joi.alternatives().try(targetAnswerItem, legacyAnswerItem));

const sequence = joi.number().integer().min(1).max(2147483647);

export const startAttemptSchema = joi.object({
  assessmentId: generalFields.objectId.required(),
});

export const attemptIdParamsSchema = joi.object({
  attemptId: generalFields.objectId.required(),
});

export const saveAttemptAnswersSchema = joi.object({
  sequence: sequence.required(),
  answers: answers.required(),
  tabLeaves: joi.number().integer().min(0).max(1000).optional(),
});

export const submitAttemptSchema = joi.object({
  sequence: sequence.optional(),
  answers: answers.optional(),
});

export const getAttemptsSchema = joi.object({
  assessmentId: generalFields.objectId.required(),
  studentId: generalFields.objectId.optional(),
  status: joi.string().valid(...Object.values(attemptStatuses)).optional(),
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
});

export const getMeAssessmentsQuerySchema = joi.object({
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
  type: joi.string().valid(assessmentTypes.EXAM, assessmentTypes.HOMEWORK).optional(),
  status: joi.string().valid("open", "upcoming", "submitted", "closed").optional(),
  courseId: generalFields.objectId.optional(),
  q: joi.string().trim().max(150).allow("").optional(),
});

export const getMeAttemptsQuerySchema = joi.object({
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
  type: joi.string().valid(...Object.values(assessmentTypes)).optional(),
  courseId: generalFields.objectId.optional(),
  q: joi.string().trim().max(150).allow("").optional(),
});

// Validate answers against the saved assessment/attempt snapshot, never the mutable question bank.
export const validateAttemptAnswer = (question, answer) => {
  if (answer === null) return { value: null };
  const optionCount = Array.isArray(question.options) ? question.options.length : 0;
  const index = joi.number().integer().min(0).max(Math.max(0, optionCount - 1));
  const schemas = {
    [questionTypes.SINGLE_CHOICE]: index,
    [questionTypes.MULTIPLE_CHOICE]: joi.array().items(index).unique(),
    [questionTypes.TRUE_FALSE]: joi.boolean(),
    [questionTypes.ESSAY]: joi.string().trim().max(20000).allow(""),
  };
  const schema = schemas[question.type] ?? index;
  return schema.validate(answer, { abortEarly: false });
};
