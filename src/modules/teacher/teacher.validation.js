import joi from "joi";
import { AppError } from "../../utils/appError.js";
import { generalFields } from "../../utils/generalFields.js";
import { messages } from "../../utils/constant/messages.js";
import { teacherApprovalStatuses } from "../../utils/constant/enum.js";

// Validate credentials and teaching details for a new teacher account (phone-only, no email).
export const teacherSignupSchema = joi.object({
  name: generalFields.name.required(),
  phone: generalFields.phone.required(),
  password: generalFields.password.required(),
  bio: generalFields.bio.required(),
  offerings: generalFields.offerings.required(),
  acceptTerms: joi.boolean().valid(true).required(),
});

// Validate teaching declarations selected from existing track-subject links.
export const teacherApplicationSchema = joi.object({
  bio: generalFields.bio.required(),
  offerings: generalFields.offerings.required(),
});

export const resubmitTeacherApplicationSchema = teacherApplicationSchema.keys({
  name: generalFields.name.optional(),
  phone: generalFields.phone.optional(),
});

// Parse the teaching declarations sent as JSON in a multipart form.
export const parseTeacherOfferings = (req, res, next) => {
  if (typeof req.body.offerings !== "string") {
    return next();
  }

  try {
    req.body.offerings = JSON.parse(req.body.offerings);
    next();
  } catch {
    return next(new AppError(messages.error.invalidRequest, 400));
  }
};

// Validate editable teacher profile details and teaching declarations.
export const updateTeacherProfileSchema = joi.object({
  name: generalFields.name.optional(),
  phone: generalFields.phone.optional(),
  bio: generalFields.bio.optional(),
  offerings: generalFields.offerings.optional(),
});

// Validate pagination and optional application status filtering.
export const getTeacherApplicationsSchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
  q: joi.string().trim().allow("").max(255).optional(),
  status: joi.string().valid(...Object.values(teacherApprovalStatuses)).optional(),
});

// Validate a public teacher account identifier.
export const teacherIdSchema = joi.object({
  teacherId: generalFields.objectId.required(),
});

// Validate an application identifier in route parameters.
export const teacherApplicationIdSchema = joi.object({
  applicationId: generalFields.objectId.required(),
});

// Allow account managers to approve or reject an application.
export const reviewTeacherApplicationSchema = joi.object({
  status: joi.string().valid(
    teacherApprovalStatuses.APPROVED,
    teacherApprovalStatuses.REJECTED
  ).required(),
  reason: joi.string().trim().min(3).max(1000).when("status", { is: teacherApprovalStatuses.REJECTED, then: joi.required(), otherwise: joi.allow("").optional() }),
});

// Validate filters, sorting, and pagination for teacher discovery.
export const getTeachersSchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
  trackId: generalFields.objectId.optional(),
  subjectId: generalFields.objectId.optional(),
  minRating: joi.number().min(0).max(5).optional(),
  hasFreeLessons: joi.boolean().optional(),
  q: joi.string().trim().allow("").max(255).optional(),
  sort: joi.string().valid("rating", "newest", "priceAsc", "priceDesc").default("newest"),
});

// Validate optional track filter when viewing a public teacher profile.
export const getTeacherDetailQuerySchema = joi.object({
  trackId: generalFields.objectId.optional(),
});
