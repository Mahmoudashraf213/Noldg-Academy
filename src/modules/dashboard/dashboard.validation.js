import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

export const teacherDashboardQuerySchema = joi.object({
  courseId: generalFields.objectId.optional(),
  period: joi.string().valid("today", "7d", "30d").default("7d"),
});
