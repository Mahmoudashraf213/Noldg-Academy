import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

export const getAuditLogsSchema = joi.object({
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
  actorId: generalFields.objectId.optional(),
  action: joi.string().trim().max(64).optional(),
  entityId: joi.string().trim().max(64).optional(),
  entityType: joi.string().trim().max(64).optional(),
  from: joi.date().iso().optional(),
  to: joi.date().iso().optional(),
});

export const auditIdSchema = joi.object({ auditId: generalFields.objectId.required() });
