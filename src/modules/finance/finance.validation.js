import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

const cairoDateField = joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);

export const financeDateFilterQuerySchema = joi.object({
  from: cairoDateField.optional(),
  to: cairoDateField.optional(),
  teacherId: generalFields.objectId.optional(),
});

export const financeSeriesQuerySchema = joi.object({
  metric: joi.string().valid("sales", "registrations").required(),
  from: cairoDateField.optional(),
  to: cairoDateField.optional(),
  teacherId: generalFields.objectId.optional(),
});

export const financeBreakdownQuerySchema = joi.object({
  by: joi.string().valid("teacher", "system").required(),
  from: cairoDateField.optional(),
  to: cairoDateField.optional(),
});

export const financeLedgerQuerySchema = joi.object({
  from: cairoDateField.optional(),
  to: cairoDateField.optional(),
  teacherId: generalFields.objectId.optional(),
  studentId: joi.string().trim().max(120).allow("").optional(),
  type: joi.string().valid("sale", "platform_fee", "teacher_share").optional(),
  orderNumber: joi.string().trim().max(64).optional(),
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
});

export const financeTeacherParamsSchema = joi.object({
  teacherId: generalFields.objectId.required(),
});

export const financeTeacherQuerySchema = joi.object({
  from: cairoDateField.optional(),
  to: cairoDateField.optional(),
});

export const teacherEarningsQuerySchema = joi.object({
  from: cairoDateField.optional(),
  to: cairoDateField.optional(),
  courseId: generalFields.objectId.optional(),
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
});
