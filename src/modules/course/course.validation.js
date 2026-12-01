import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

// Validate a course identifier in teacher course routes.
export const courseIdParamsSchema = joi.object({
  courseId: generalFields.objectId.required(),
});

export const getMyCoursesSchema = joi.object({
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
  q: joi.string().trim().allow("").max(255).optional(),
  sort: joi.string().trim().max(64).optional(),
});
