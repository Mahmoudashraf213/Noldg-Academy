import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";
import { roles, userStatuses } from "../../utils/constant/enum.js";

// Validate the account identifier in user-specific routes.
export const userIdSchema = joi.object({
  userId: generalFields.objectId.required(),
});

// Validate the student identifier in admin student routes.
export const adminStudentIdSchema = joi.object({
  studentId: generalFields.objectId.required(),
});

// Validate the teacher identifier in admin teacher detail routes.
export const adminTeacherIdSchema = joi.object({
  teacherId: generalFields.objectId.required(),
});

// Limit account listing to a safe page size.
export const getUsersSchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
  role: joi.string().valid(roles.TEACHER, roles.STUDENT).optional(),
  status: joi.string().valid(...Object.values(userStatuses)).optional(),
  q: joi.string().trim().allow("").max(255).optional(),
  trackId: generalFields.objectId.optional(),
});

// Validate filters for admin student management.
export const adminStudentsQuerySchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
  status: joi.string().valid(...Object.values(userStatuses)).optional(),
  q: joi.string().trim().allow("").max(255).optional(),
  trackId: generalFields.objectId.optional(),
});

// Validate the phone-based account details required to create an admin.
export const createAdminSchema = joi.object({
  name: generalFields.name.required(),
  phone: generalFields.phone.required(),
  password: generalFields.password.required(),
});

// Accept only supported account status values.
export const updateUserStatusSchema = joi.object({
  status: joi.string().valid(...Object.values(userStatuses)).required(),
  reason: joi.string().trim().min(3).max(1000).when("status", { is: userStatuses.SUSPENDED, then: joi.required(), otherwise: joi.allow("").optional() }),
});

