import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";
import { messages } from "../../utils/constant/messages.js";
import { lessonStatuses, lessonTypes } from "../../utils/constant/enum.js";

const validateAvailabilityWindow = (value, helpers) => {
  if (new Date(value.availableUntil) <= new Date(value.availableFrom)) {
    return helpers.error("lesson.availabilityWindow");
  }

  return value;
};

const availabilityWindowRule = {
  "lesson.availabilityWindow": messages.lesson.availabilityWindowInvalid,
};

const lessonChapterSchema = joi.object({
  title: joi.string().trim().min(2).max(80).required(),
  startSeconds: joi.number().integer().min(0).max(86400).required(),
});

const lessonChaptersField = joi
  .array()
  .items(lessonChapterSchema)
  .max(30)
  .unique((a, b) => a.startSeconds === b.startSeconds)
  .optional();

const lessonUploadFields = {
  videoUploadToken: joi.string().max(4096).optional(),
  attachmentUploadTokens: joi.array().items(joi.string().max(4096)).max(10).unique().optional(),
  chapters: lessonChaptersField,
};

export const lessonUploadSchema = joi.object({
  kind: joi.string().valid("video", "attachment").required(),
  name: joi.string().trim().max(255).pattern(/^[^/\\\x00-\x1f]+\.(mp4|webm|mov|pdf|jpeg|jpg|png|webp|doc|docx|xls|xlsx|ppt|pptx)$/i).required(),
}).custom((value, helpers) => {
  const video = /\.(mp4|webm|mov)$/i.test(value.name);
  return video === (value.kind === "video") ? value : helpers.error("any.invalid");
});

// Validate a course identifier in lesson creation and listing routes.
export const lessonCourseParamsSchema = joi.object({
  courseId: generalFields.objectId.required(),
});

// Validate filters and pagination for listing a teacher's lessons in a course.
export const getCourseLessonsSchema = joi.object({
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
  limit: generalFields.limit.optional(),
  q: joi.string().trim().allow("").max(255).optional(),
  status: joi.string().valid(...Object.values(lessonStatuses)).optional(),
  access: joi.string().valid("free", "paid").optional(),
  availability: joi.string().valid("all", "available", "unavailable").optional(),
  sort: joi.string().trim().max(64).optional(),
});

// Validate the lesson identifier in lesson management routes.
export const lessonIdParamsSchema = joi.object({
  lessonId: generalFields.objectId.required(),
});

export const lessonAttachmentParamsSchema = joi.object({
  lessonId: generalFields.objectId.required(),
  attachmentId: generalFields.objectId.required(),
});

// Validate all required details for a new recorded lesson.
export const createLessonSchema = joi.object({
  ...lessonUploadFields,
  title: generalFields.name.max(150).required(),
  description: joi.string().trim().max(5000).allow("").default(""),
  type: joi.string().valid(lessonTypes.RECORDED).required(),
  isFree: joi.boolean().default(false),
  availableFrom: generalFields.dateTime.optional(),
  availableUntil: generalFields.dateTime.optional(),
}).and("availableFrom", "availableUntil").custom((value, helpers) => value.availableFrom ? validateAvailabilityWindow(value, helpers) : value).messages(availabilityWindowRule);

// Validate any editable lesson details and paired availability times.
export const updateLessonSchema = joi.object({
  ...lessonUploadFields,
  title: generalFields.name.max(150).optional(),
  description: joi.string().trim().max(5000).allow("").optional(),
  type: joi.string().valid(...Object.values(lessonTypes)).optional(),
  isFree: joi.boolean().optional(),
  availableFrom: generalFields.dateTime.optional(),
  availableUntil: generalFields.dateTime.optional(),
}).custom((value, helpers) => {
  const hasStart = value.availableFrom !== undefined;
  const hasEnd = value.availableUntil !== undefined;

  if (hasStart !== hasEnd) {
    return helpers.error("lesson.availabilityWindow");
  }

  if (hasStart) return validateAvailabilityWindow(value, helpers);
  return value;
}).messages(availabilityWindowRule);

// Allow a teacher to publish, return to draft, or archive a lesson.
export const updateLessonStatusSchema = joi.object({
  status: joi.string().valid(...Object.values(lessonStatuses)).required(),
});
