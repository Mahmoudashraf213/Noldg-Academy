import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

export const listAdminArchivesQuerySchema = joi.object({
  search: joi.string().trim().max(100).allow("").optional(),
  status: joi.string().valid("all", "archived", "restoring").default("all"),
  teacherId: generalFields.objectId.optional(),
  page: joi.number().integer().min(1).max(500).default(1),
  limit: joi.number().integer().min(1).max(100).default(20),
});
