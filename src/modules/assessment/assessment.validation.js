import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";
import {
  assessmentShowResults,
  assessmentStatuses,
  assessmentTargetModes,
  assessmentTypes,
} from "../../utils/constant/enum.js";

const questionSelection = joi
  .array()
  .items(
    joi.object({
      questionId: generalFields.objectId.required(),
      points: joi.number().positive().max(1000000).precision(2).strict().required(),
    })
  )
  .min(1)
  .unique("questionId");

const questionIdList = joi.array().items(generalFields.objectId).unique();

const sharedSettings = {
  title: generalFields.name.max(150),
  instructions: joi.string().trim().max(5000).allow(""),
  maxAttempts: joi.number().integer().min(1).max(2147483647),
  durationMinutes: joi.number().integer().min(1).max(2147483647).allow(null),
  opensAt: joi.date().iso().allow(null),
  closesAt: joi.date().iso().allow(null),
  windowStart: joi.date().iso().allow(null),
  windowEnd: joi.date().iso().allow(null),
  watchLessonId: generalFields.objectId.allow(null),
  requiredWatchPercentage: joi.number().greater(0).max(100),
  randomCount: joi.number().integer().min(1).allow(null),
  shuffle: joi.boolean(),
  showResults: joi.string().valid(...Object.values(assessmentShowResults)),
  maxTabLeaves: joi.number().integer().min(0).max(100).allow(null),
  targetMode: joi.string().valid(...Object.values(assessmentTargetModes)),
  studentIds: joi.array().items(generalFields.objectId).unique(),
};

export const createAssessmentSchema = joi
  .object({
    ...sharedSettings,
    title: sharedSettings.title.required(),
    courseId: generalFields.objectId.required(),
    type: joi.string().valid(...Object.values(assessmentTypes)).required(),
    lessonId: generalFields.objectId.allow(null).optional(),
    questions: questionSelection.optional(),
    questionIds: questionIdList.optional(),
  })
  .or("questions", "questionIds");

export const updateAssessmentSchema = joi
  .object({
    ...sharedSettings,
    type: joi.string().valid(...Object.values(assessmentTypes)).optional(),
    courseId: generalFields.objectId.optional(),
    lessonId: generalFields.objectId.allow(null).optional(),
    questions: questionSelection.optional(),
    questionIds: questionIdList.optional(),
  })
  .min(1);

export const assessmentIdParamsSchema = joi.object({
  assessmentId: generalFields.objectId.required(),
});

export const assessmentAttemptParamsSchema = joi.object({
  assessmentId: generalFields.objectId.required(),
  attemptId: generalFields.objectId.required(),
});

export const assessmentCourseParamsSchema = joi.object({
  courseId: generalFields.objectId.required(),
});

export const getAssessmentsSchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
  courseId: generalFields.objectId.optional(),
  teacherId: generalFields.objectId.optional(),
  lessonId: generalFields.objectId.optional(),
  type: joi.string().valid(...Object.values(assessmentTypes)).optional(),
  status: joi.string().valid(...Object.values(assessmentStatuses)).optional(),
  q: joi.string().trim().max(150).allow("").optional(),
});

export const getAssessmentAttemptsQuerySchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
  q: joi.string().trim().max(150).allow("").optional(),
  suspicious: joi.boolean().optional(),
});
