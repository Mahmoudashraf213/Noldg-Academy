import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

const dateOrIso = joi.alternatives().try(
  joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
  joi.date().iso()
);

export const getAuditLogsSchema = joi.object({
  page: generalFields.page.default(1),
  pageSize: generalFields.limit.default(20),
  actorId: generalFields.objectId.optional(),
  action: joi.string().trim().max(64).optional(),
  entityId: joi.string().trim().max(128).optional(),
  entityType: joi.string().trim().max(64).optional(),
  from: dateOrIso.optional(),
  to: dateOrIso.optional(),
});

export const auditIdSchema = joi.object({ auditId: generalFields.objectId.required() });
