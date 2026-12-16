import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";

export const getNotificationsSchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  unread: joi.boolean().optional(),
  type: joi.string().trim().max(64).optional(),
});

export const notificationIdParamsSchema = joi.object({
  notificationId: generalFields.objectId.required(),
});

export const registerPushTokenSchema = joi.object({
  token: joi.string().trim().min(10).max(512).required(),
  platform: joi.string().valid("android", "ios", "web").required(),
  deviceId: joi.string().trim().max(255).optional().allow("", null),
  locale: joi.string().trim().valid("ar", "en").optional(),
  appVersionCode: joi.number().integer().min(1).max(999999).optional().allow(null),
});

export const unregisterPushTokenSchema = joi.object({
  token: joi.string().trim().min(10).max(512).required(),
});
