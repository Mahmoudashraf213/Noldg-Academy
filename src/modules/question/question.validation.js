import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";
import { questionDifficulties, questionStatuses, questionTypes } from "../../utils/constant/enum.js";

const httpUrl = joi.string().trim().uri({ scheme: ["http", "https"] }).max(2048);
const optionString = joi.string().trim().min(1).max(1000);
const optionObject = joi.object({
  text: optionString.required(),
  imageUrl: httpUrl.allow("", null).optional(),
});
const optionItem = joi.alternatives().try(optionObject, optionString);
const answerIndex = joi.number().integer().min(0);
const correctAnswer = joi.alternatives().try(
  answerIndex,
  joi.array().items(answerIndex).min(1).unique(),
  joi.boolean()
);

export const normalizeQuestionOptions = (rawOptions = []) =>
  (Array.isArray(rawOptions) ? rawOptions : []).map((entry) => {
    if (typeof entry === "string") return { text: entry.trim() };
    const text = typeof entry?.text === "string" ? entry.text.trim() : "";
    const imageUrl = typeof entry?.imageUrl === "string" && entry.imageUrl.trim() ? entry.imageUrl.trim() : undefined;
    return imageUrl ? { text, imageUrl } : { text };
  });

export const hasDistinctOptions = (options) => {
  const texts = options.map((opt) => (typeof opt === "string" ? opt : opt?.text ?? "").trim().toLowerCase());
  return texts.every((t) => t.length > 0) && new Set(texts).size === texts.length;
};

// Detect whether an incoming payload uses the target single-answer MCQ contract.
export const isTargetMcqInput = (value) =>
  value.correctIndex !== undefined ||
  (value.type === questionTypes.MULTIPLE_CHOICE &&
    Array.isArray(value.options) &&
    value.options.some((opt) => typeof opt === "object" && opt !== null));

const validateQuestionPayload = (value, helpers) => {
  if (isTargetMcqInput(value)) {
    const options = normalizeQuestionOptions(value.options);
    if (options.length < 2 || options.length > 5 || !hasDistinctOptions(options)) {
      return helpers.error("any.invalid");
    }
    const idx = value.correctIndex ?? value.correctAnswer;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= options.length) {
      return helpers.error("any.invalid");
    }
    return value;
  }
  if (value.type === questionTypes.SINGLE_CHOICE) {
    const options = normalizeQuestionOptions(value.options);
    if (options.length < 2 || !hasDistinctOptions(options)) return helpers.error("any.invalid");
    if (typeof value.correctAnswer !== "number" || value.correctAnswer >= options.length) {
      return helpers.error("any.invalid");
    }
  }
  if (value.type === questionTypes.MULTIPLE_CHOICE) {
    const options = normalizeQuestionOptions(value.options);
    if (options.length < 2 || !hasDistinctOptions(options)) return helpers.error("any.invalid");
    if (!Array.isArray(value.correctAnswer) || value.correctAnswer.some((index) => index >= options.length)) {
      return helpers.error("any.invalid");
    }
  }
  return value;
};

export const createQuestionSchema = joi
  .object({
    text: joi.string().trim().min(1).max(5000).required(),
    type: joi.string().valid(...Object.values(questionTypes)).default(questionTypes.SINGLE_CHOICE),
    imageUrl: httpUrl.allow("", null).optional(),
    options: joi.array().items(optionItem).min(2).max(10).optional(),
    correctIndex: answerIndex.optional(),
    correctAnswer: correctAnswer.optional(),
    explanation: joi.string().trim().max(5000).allow("", null).optional(),
    subjectId: generalFields.objectId.allow("", null).optional(),
    lessonId: generalFields.objectId.allow("", null).optional(),
    difficulty: joi.string().valid(...Object.values(questionDifficulties)).allow("", null).optional(),
    status: joi.string().valid(...Object.values(questionStatuses)).default(questionStatuses.ACTIVE),
  })
  .custom(validateQuestionPayload);

export const updateQuestionSchema = joi
  .object({
    text: joi.string().trim().min(1).max(5000).optional(),
    type: joi.string().valid(...Object.values(questionTypes)).optional(),
    imageUrl: httpUrl.allow("", null).optional(),
    options: joi.array().items(optionItem).min(2).max(10).optional(),
    correctIndex: answerIndex.optional(),
    correctAnswer: correctAnswer.optional(),
    explanation: joi.string().trim().max(5000).allow("", null).optional(),
    subjectId: generalFields.objectId.allow("", null).optional(),
    lessonId: generalFields.objectId.allow("", null).optional(),
    difficulty: joi.string().valid(...Object.values(questionDifficulties)).allow("", null).optional(),
    status: joi.string().valid(...Object.values(questionStatuses)).optional(),
  })
  .min(1);

export const questionIdParamsSchema = joi.object({
  questionId: generalFields.objectId.required(),
});

export const questionTeacherParamsSchema = joi.object({
  teacherId: generalFields.objectId.required(),
});

export const getMyQuestionsSchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
  type: joi.string().valid(...Object.values(questionTypes)).optional(),
  subjectId: generalFields.objectId.optional(),
  lessonId: generalFields.objectId.optional(),
  courseId: generalFields.objectId.optional(),
  difficulty: joi.string().valid(...Object.values(questionDifficulties)).optional(),
  status: joi.string().valid(...Object.values(questionStatuses)).optional(),
  q: joi.string().trim().max(200).allow("").optional(),
});

export const getQuestionsSchema = getMyQuestionsSchema.keys({
  teacherId: generalFields.objectId.optional(),
});
