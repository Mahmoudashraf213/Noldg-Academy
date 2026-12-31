import joi from "joi";
import { AppError } from "../../utils/appError.js";
import { generalFields } from "../../utils/generalFields.js";

const socialLink = joi.string().trim().uri({ scheme: ["http", "https"] }).max(2048).allow("");

// Only these public settings and social link keys can be changed on legacy PATCH /api/settings.
export const updateSettingsSchema = joi.object({
  platformName: generalFields.name.max(150).optional(),
  supportEmail: generalFields.email.max(320).allow("").optional(),
  supportPhone: generalFields.phone.max(64).allow("").optional(),
  paymentInstructions: joi.string().trim().max(5000).allow("").optional(),
  orderExpiryHours: joi.number().integer().min(1).max(720).optional(),
  videoRetentionDays: joi.number().integer().min(1).max(365).optional(),
  maxOpenOrdersPerStudent: joi.number().integer().min(1).max(100).optional(),
  maxDevicesPerStudent: joi.number().integer().min(1).max(10).optional(),
  quizUnlockWatchPercentage: joi.number().integer().min(1).max(100).optional(),
  socialLinks: joi.object({
    facebook: socialLink.optional(),
    instagram: socialLink.optional(),
    youtube: socialLink.optional(),
    tiktok: socialLink.optional(),
    telegram: socialLink.optional(),
    whatsapp: socialLink.optional(),
  }).optional(),
}).min(1);

const atMostTwoDecimals = (value, helpers) => {
  if (Math.abs(Math.round(value * 100) - value * 100) >= 1e-9) {
    return helpers.error("number.precision");
  }
  return value;
};

export const SEASONAL_THEMES = Object.freeze([
  "none",
  "ramadan",
  "eid_fitr",
  "eid_adha",
  "back_to_school",
  "new_year",
]);

// Target Blueprint 3.0 schema for PATCH /api/admin/settings (SUPER_ADMIN only).
export const adminPatchSettingsSchema = joi.object({
  platformCommissionPercent: joi.number().min(0).max(100).custom(atMostTwoDecimals, "up to 2 decimal places").optional(),
  maxDevicesPerStudent: joi.number().integer().min(1).max(5).optional(),
  orderExpiryHours: joi.number().integer().min(1).max(168).optional(),
  videoRetentionDays: joi.number().integer().min(1).max(365).optional(),
  quizUnlockPercent: joi.number().integer().min(1).max(100).optional(),
  maxOpenOrdersPerStudent: joi.number().integer().min(1).max(10).optional(),
  supportWhatsappNumber: joi.string().trim().min(4).max(32).optional(),
  transferInstructions: joi.object({
    ar: joi.string().trim().min(1).max(5000).required(),
    en: joi.string().trim().min(1).max(5000).required(),
  }).optional(),
  androidLatestVersionCode: joi.number().integer().min(1).max(999999).optional(),
  androidMinVersionCode: joi.number().integer().min(1).max(999999).optional(),
  seasonalTheme: joi.string().valid(...SEASONAL_THEMES).optional(),
}).min(1);

export const validateAdminSettingsPatch = (req, res, next) => {
  const { error, value } = adminPatchSettingsSchema.validate(req.body, {
    abortEarly: false,
    allowUnknown: false,
    stripUnknown: false,
  });
  if (error) {
    const details = {};
    for (const item of error.details) {
      const key = item.path.length ? item.path.join(".") : "_root";
      if (!details[key]) details[key] = item.message;
    }
    return next(new AppError("Invalid platform settings", 400, "SETTINGS_INVALID", details));
  }
  req.body = value;
  return next();
};
