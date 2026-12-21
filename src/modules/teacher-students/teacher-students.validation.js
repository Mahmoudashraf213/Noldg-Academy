import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

export const teacherStudentIdParamsSchema = joi.object({
  studentId: generalFields.objectId.required(),
});

export const teacherGrantIdParamsSchema = joi.object({
  studentId: generalFields.objectId.required(),
  grantId: generalFields.objectId.required(),
});

export const lookupTeacherStudentQuerySchema = joi.object({
  phone: generalFields.phone.required(),
});

export const listTeacherStudentsQuerySchema = joi.object({
  courseId: generalFields.objectId.optional(),
  q: joi.string().trim().max(100).allow("").optional(),
  activity: joi.string().valid("active", "inactive").optional(),
  page: generalFields.page.default(1),
  pageSize: joi.number().integer().min(1).max(100).default(20),
});

export const createTeacherGrantSchema = joi.object({
  productId: generalFields.objectId.required(),
  reason: joi.string().trim().min(3).max(500).required(),
});
