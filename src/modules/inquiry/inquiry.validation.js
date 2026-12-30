import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

export const lessonIdParamsSchema = joi.object({
  lessonId: generalFields.objectId.required(),
});

export const inquiryIdParamsSchema = joi.object({
  inquiryId: generalFields.objectId.required(),
});

export const createInquiryBodySchema = joi.object({
  body: joi.string().trim().max(2000).allow("").default(""),
});

export const sendInquiryMessageBodySchema = joi.object({
  body: joi.string().trim().max(2000).allow("").default(""),
  publishAsFaq: joi.boolean().truthy("true", "1").falsy("false", "0", "").optional(),
});

export const updateInquiryBodySchema = joi.object({
  status: joi.string().valid("pending", "answered", "closed").optional(),
  isPublicFaq: joi.boolean().optional(),
  faqAnswerMessageId: generalFields.objectId.optional().allow(null),
}).or("status", "isPublicFaq", "faqAnswerMessageId");

export const updateAvailabilityBodySchema = joi.object({
  available: joi.boolean().required(),
});

export const studentInquiriesQuerySchema = joi.object({
  courseId: generalFields.objectId.optional(),
  lessonId: generalFields.objectId.optional(),
  status: joi.string().valid("pending", "answered", "closed").optional(),
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
});

export const teacherInquiriesQuerySchema = joi.object({
  courseId: generalFields.objectId.optional(),
  lessonId: generalFields.objectId.optional(),
  tab: joi.string().valid("pending", "answered", "faq", "all").default("pending"),
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
});

export const realtimeAuthBodySchema = joi.object({
  socket_id: joi.string().trim().pattern(/^\d+\.\d+$/).required(),
  channel_name: joi.string().trim().min(10).max(120).required(),
});
