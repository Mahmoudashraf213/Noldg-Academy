import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";
import { academicStages, academicSystems } from "../../utils/constant/enum.js";

export const registrationOptionsSchema = joi.object({
  stage: joi.string().valid(...Object.values(academicStages)).optional(),
  system: joi.string().valid(...Object.values(academicSystems)).optional(),
  grade: joi.number().integer().min(1).max(3).optional(),
});

// Validate the required phone-based account details for registration.
export const registerSchema = joi.object({
  trackId: generalFields.objectId.required(),
  name: generalFields.name.required(),
  phone: generalFields.phone.required(),
  password: generalFields.password.required(),
});

export const registerStudentSchema = registerSchema.keys({
  parentPhone: generalFields.phone.required(),
  acceptTerms: joi.boolean().valid(true).required(),
});

// Require the account phone number together with the password.
export const loginSchema = joi.object({
  phone: generalFields.phone.required(),
  password: joi.string().custom((value, helpers) => Buffer.byteLength(value, "utf8") <= 72 ? value : helpers.error("any.invalid")).required(),
});

// Allow profile updates (JSON fields or multipart photo upload; emptiness guarded in controller).
export const updateUserSchema = joi.object({
  trackId: generalFields.objectId.optional(),
  name: generalFields.name.optional(),
  phone: generalFields.phone.optional(),
  parentPhone: generalFields.phone.optional(),
});

export const forgotPasswordSchema = joi.object({
  phone: generalFields.phone.required(),
});

export const resetPasswordSchema = joi.object({
  phone: generalFields.phone.required(),
  code: joi.string().pattern(/^\d{6}$/).required(),
  password: generalFields.password.required(),
});

export const changePasswordSchema = joi.object({
  currentPassword: joi.string().custom((value, helpers) => Buffer.byteLength(value, "utf8") <= 72 ? value : helpers.error("any.invalid")).required(),
  newPassword: generalFields.password.required(),
});

export const refreshSessionSchema = joi.object({
  refreshToken: joi.string().max(128).optional(),
});

export const deleteAccountSchema = joi.object({
  password: joi
    .string()
    .custom((value, helpers) =>
      Buffer.byteLength(value, "utf8") <= 72 ? value : helpers.error("any.invalid")
    )
    .required(),
});

export const deletionDecisionSchema = joi.object({
  deletionDecisionToken: joi.string().trim().min(20).max(2048).required(),
});
