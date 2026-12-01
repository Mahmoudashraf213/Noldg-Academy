import { Router } from "express";
import { rateLimit } from "../../middleware/rate-limit.js";
import { isAuthenticated, optionalAuth } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import { cloudUploads } from "../../utils/multer-cloud.js";
import {
  applyAsTeacher,
  getMyTeacherApplication,
  getPublicTeacherProfile,
  getPublicTeachers,
  getTeacherApplications,
  getTeacherApplicationById,
  reviewTeacherApplication,
  signupTeacher,
} from "./teacher.controller.js";
import {
  getTeacherApplicationsSchema,
  getTeacherDetailQuerySchema,
  getTeachersSchema,
  parseTeacherOfferings,
  reviewTeacherApplicationSchema,
  resubmitTeacherApplicationSchema,
  teacherApplicationIdSchema,
  teacherApplicationSchema,
  teacherIdSchema,
  teacherSignupSchema,
  updateTeacherProfileSchema,
} from "./teacher.validation.js";
import { updateMyTeacherProfile } from "./teacher.controller.js";
import { allowPublicRegistration } from "../auth/auth.router.js";
import { getMyTeacherRating, saveRating } from "../rating/rating.controller.js";
import { saveRatingSchema } from "../rating/rating.validation.js";

const teacherRouter = Router();
const isAccountManager = isAuthorized([roles.ADMIN, roles.SUPER_ADMIN]);

// Applicants can sign up directly as teachers and submit their teaching profile.
teacherRouter.post(
  "/signup",
  rateLimit({ scope: "teacher-registration", limit: 5, windowMs: 3600000 }),
  allowPublicRegistration,
  cloudUploads().single("image"),
  parseTeacherOfferings,
  isValid(teacherSignupSchema),
  asyncHandler(signupTeacher)
);

teacherRouter.put(
  "/me/application",
  isAuthenticated(),
  isAuthorized([roles.TEACHER]),
  rateLimit({ scope: "teacher-images", limit: 20, windowMs: 900000, key: (req) => req.authUser.id }),
  cloudUploads().single("image"),
  parseTeacherOfferings,
  isValid(resubmitTeacherApplicationSchema),
  asyncHandler(applyAsTeacher)
);

// Rejected teachers can update and resubmit their application.
teacherRouter.post(
  "/applications",
  isAuthenticated(),
  isAuthorized([roles.TEACHER]),
  rateLimit({ scope: "teacher-images", limit: 20, windowMs: 900000, key: (req) => req.authUser.id }),
  cloudUploads().single("image"),
  parseTeacherOfferings,
  isValid(teacherApplicationSchema),
  asyncHandler(applyAsTeacher)
);

// Applicants and teachers can check their current application.
teacherRouter.get(
  "/me/application",
  isAuthenticated(),
  isAuthorized([roles.STUDENT, roles.TEACHER]),
  asyncHandler(getMyTeacherApplication)
);

// Let applicants and approved teachers update their profile and teaching declarations.
teacherRouter.patch(
  "/me/profile",
  isAuthenticated(),
  isAuthorized([roles.STUDENT, roles.TEACHER]),
  rateLimit({ scope: "teacher-images", limit: 20, windowMs: 900000, key: (req) => req.authUser.id }),
  cloudUploads().single("image"),
  parseTeacherOfferings,
  isValid(updateTeacherProfileSchema),
  asyncHandler(updateMyTeacherProfile)
);

// Account managers can review teacher applications.
teacherRouter.get(
  "/applications",
  isAuthenticated(),
  isAccountManager,
  isValid(getTeacherApplicationsSchema, "query"),
  asyncHandler(getTeacherApplications)
);
teacherRouter.get(
  "/applications/:applicationId",
  isAuthenticated(),
  isAccountManager,
  isValid(teacherApplicationIdSchema, "params"),
  asyncHandler(getTeacherApplicationById)
);
teacherRouter.patch(
  "/applications/:applicationId/review",
  isAuthenticated(),
  isAccountManager,
  isValid(teacherApplicationIdSchema, "params"),
  isValid(reviewTeacherApplicationSchema),
  asyncHandler(reviewTeacherApplication)
);
teacherRouter.post(
  "/applications/:applicationId/approve",
  isAuthenticated(),
  isAccountManager,
  isValid(teacherApplicationIdSchema, "params"),
  (req, res, next) => { req.body = { ...req.body, status: "approved" }; next(); },
  isValid(reviewTeacherApplicationSchema),
  asyncHandler(reviewTeacherApplication)
);
teacherRouter.post(
  "/applications/:applicationId/reject",
  isAuthenticated(),
  isAccountManager,
  isValid(teacherApplicationIdSchema, "params"),
  (req, res, next) => { req.body = { ...req.body, status: "rejected" }; next(); },
  isValid(reviewTeacherApplicationSchema),
  asyncHandler(reviewTeacherApplication)
);

// Publicly list and view approved teachers (isolated to student track when authenticated as student).
teacherRouter.get("/:teacherId/rating/me", isAuthenticated(), isAuthorized([roles.STUDENT]), isValid(teacherIdSchema, "params"), asyncHandler(getMyTeacherRating));
teacherRouter.put("/:teacherId/rating", isAuthenticated(), isAuthorized([roles.STUDENT]), isValid(teacherIdSchema, "params"), isValid(saveRatingSchema), asyncHandler(saveRating));
teacherRouter.get(
  "/",
  optionalAuth(),
  isValid(getTeachersSchema, "query"),
  asyncHandler(getPublicTeachers)
);
teacherRouter.get(
  "/:teacherId",
  optionalAuth(),
  isValid(teacherIdSchema, "params"),
  isValid(getTeacherDetailQuerySchema, "query"),
  asyncHandler(getPublicTeacherProfile)
);

export default teacherRouter;
