import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";
import { deviceChangeRequestStatuses } from "../../utils/constant/enum.js";

export const createDeviceChangeRequestSchema = joi.object({
  reason: joi.string().trim().max(1000).allow("").optional(),
});

export const listAdminDeviceRequestsSchema = joi.object({
  status: joi.string().valid(...Object.values(deviceChangeRequestStatuses)).optional(),
  q: joi.string().trim().allow("").max(255).optional(),
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
});

export const deviceRequestIdSchema = joi.object({
  requestId: generalFields.objectId.required(),
});

export const approveDeviceChangeSchema = joi.object({
  replaceDeviceId: generalFields.objectId.required(),
});

export const rejectDeviceChangeSchema = joi.object({
  reason: joi.string().trim().min(1).max(1000).required(),
});

export const revokeStudentDeviceParamsSchema = joi.object({
  studentId: generalFields.objectId.required(),
  deviceId: generalFields.objectId.required(),
});
