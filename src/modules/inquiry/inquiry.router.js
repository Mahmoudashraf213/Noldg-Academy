import express, { Router } from "express";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { rateLimit } from "../../middleware/rate-limit.js";
import { isValid } from "../../middleware/vaildation.js";
import { roles } from "../../utils/constant/enum.js";
import { inquiryImageUploads } from "../../utils/multer-cloud.js";
import {
  authorizeInquiryRealtime,
  createLessonInquiry,
  getInquiryDetail,
  getLessonInquiries,
  listStudentInquiries,
  listStudentInquiryCourses,
  listTeacherInquiries,
  listTeacherInquiryCourses,
  sendInquiryMessage,
  updateInquiry,
  updateTeacherAvailability,
} from "./inquiry.controller.js";
import {
  createInquiryBodySchema,
  inquiryIdParamsSchema,
  lessonIdParamsSchema,
  realtimeAuthBodySchema,
  sendInquiryMessageBodySchema,
  studentInquiriesQuerySchema,
  teacherInquiriesQuerySchema,
  updateAvailabilityBodySchema,
  updateInquiryBodySchema,
} from "./inquiry.validation.js";

const inquiryRouter = Router();

const inquiryWriteRateLimit = rateLimit({
  scope: "inquiry-write",
  limit: 60,
  windowMs: 60 * 60 * 1000,
  key: (req) => req.authUser.id,
});

const inquiryRealtimeAuthRateLimit = rateLimit({
  scope: "inquiry-realtime-auth",
  limit: 120,
  windowMs: 15 * 60 * 1000,
  key: (req) => req.authUser.id,
});

// Parse multipart only when content-type is multipart/form-data so plain JSON requests also work cleanly.
const optionalInquiryImages = (req, res, next) => {
  if (req.is("multipart/form-data")) {
    return inquiryImageUploads()(req, res, next);
  }
  return next();
};

inquiryRouter.use(isAuthenticated());

// Pusher Channels private auth (supports both form-urlencoded default from pusher-js and JSON).
inquiryRouter.post(
  "/realtime-auth",
  isAuthorized([roles.STUDENT, roles.TEACHER]),
  inquiryRealtimeAuthRateLimit,
  express.urlencoded({ extended: false, limit: "16kb" }),
  isValid(realtimeAuthBodySchema),
  asyncHandler(authorizeInquiryRealtime),
);

// Student endpoints
inquiryRouter.get(
  "/lessons/:lessonId",
  isAuthorized([roles.STUDENT]),
  isValid(lessonIdParamsSchema, "params"),
  asyncHandler(getLessonInquiries),
);
inquiryRouter.post(
  "/lessons/:lessonId",
  isAuthorized([roles.STUDENT]),
  inquiryWriteRateLimit,
  isValid(lessonIdParamsSchema, "params"),
  optionalInquiryImages,
  isValid(createInquiryBodySchema),
  asyncHandler(createLessonInquiry),
);
inquiryRouter.get(
  "/me/courses",
  isAuthorized([roles.STUDENT]),
  asyncHandler(listStudentInquiryCourses),
);
inquiryRouter.get(
  "/me",
  isAuthorized([roles.STUDENT]),
  isValid(studentInquiriesQuerySchema, "query"),
  asyncHandler(listStudentInquiries),
);

// Teacher endpoints
inquiryRouter.get(
  "/teacher/courses",
  isAuthorized([roles.TEACHER]),
  asyncHandler(listTeacherInquiryCourses),
);
inquiryRouter.get(
  "/teacher",
  isAuthorized([roles.TEACHER]),
  isValid(teacherInquiriesQuerySchema, "query"),
  asyncHandler(listTeacherInquiries),
);
inquiryRouter.patch(
  "/teacher/availability",
  isAuthorized([roles.TEACHER]),
  isValid(updateAvailabilityBodySchema),
  asyncHandler(updateTeacherAvailability),
);

// Shared thread endpoints (strictly owner student or owner teacher)
inquiryRouter.get(
  "/:inquiryId",
  isAuthorized([roles.STUDENT, roles.TEACHER]),
  isValid(inquiryIdParamsSchema, "params"),
  asyncHandler(getInquiryDetail),
);
inquiryRouter.post(
  "/:inquiryId/messages",
  isAuthorized([roles.STUDENT, roles.TEACHER]),
  inquiryWriteRateLimit,
  isValid(inquiryIdParamsSchema, "params"),
  optionalInquiryImages,
  isValid(sendInquiryMessageBodySchema),
  asyncHandler(sendInquiryMessage),
);
inquiryRouter.patch(
  "/:inquiryId",
  isAuthorized([roles.TEACHER]),
  isValid(inquiryIdParamsSchema, "params"),
  isValid(updateInquiryBodySchema),
  asyncHandler(updateInquiry),
);

export default inquiryRouter;
