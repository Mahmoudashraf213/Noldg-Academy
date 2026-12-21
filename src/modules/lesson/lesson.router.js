import { Router } from "express";
import { rateLimit } from "../../middleware/rate-limit.js";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import { lessonUploads } from "../../utils/multer-cloud.js";
import {
  createLesson,
  signLessonUpload,
  getCourseLessons,
  getTeacherLessonById,
  updateLesson,
  updateLessonStatus,
  deleteLesson,
  deleteLessonAttachment,
  restoreLessonVideoArchive,
  downloadLessonVideoArchive,
} from "./lesson.controller.js";
import { downloadLessonAttachment, getLessonAccess } from "./lesson-access.controller.js";
import { lessonAccessQuerySchema, lessonPlaybackSchema } from "../learning/learning.validation.js";
import { startLessonPlayback } from "../learning/learning.controller.js";
import {
  createLessonSchema,
  getCourseLessonsSchema,
  lessonUploadSchema,
  lessonCourseParamsSchema,
  lessonIdParamsSchema,
  lessonAttachmentParamsSchema,
  updateLessonSchema,
  updateLessonStatusSchema,
} from "./lesson.validation.js";

const lessonRouter = Router();
const isTeacher = isAuthorized([roles.TEACHER]);
const isTeacherOrSuperAdmin = isAuthorized([roles.TEACHER, roles.SUPER_ADMIN]);
const isStudent = isAuthorized([roles.STUDENT]);

lessonRouter.get("/:lessonId/attachments/:attachmentId/download", isAuthenticated(), isStudent, isValid(lessonAttachmentParamsSchema, "params"), asyncHandler(downloadLessonAttachment));
lessonRouter.delete("/:lessonId/attachments/:attachmentId", isAuthenticated(), isTeacher, isValid(lessonAttachmentParamsSchema, "params"), asyncHandler(deleteLessonAttachment));

// Restore an archived video back to Bunny Stream or issue a short-lived signed MP4 download link.
// Restricted to the owning teacher and super_admin (plain admin is intentionally excluded).
lessonRouter.post(
  "/:lessonId/restore-archive",
  isAuthenticated(),
  isTeacherOrSuperAdmin,
  isValid(lessonIdParamsSchema, "params"),
  rateLimit({ scope: "lesson-archive-restore", limit: 10, windowMs: 900000, key: (req) => req.authUser.id }),
  asyncHandler(restoreLessonVideoArchive)
);
lessonRouter.get(
  "/:lessonId/archive-download",
  isAuthenticated(),
  isTeacherOrSuperAdmin,
  isValid(lessonIdParamsSchema, "params"),
  rateLimit({ scope: "lesson-archive-download", limit: 20, windowMs: 900000, key: (req) => req.authUser.id }),
  asyncHandler(downloadLessonVideoArchive)
);

lessonRouter.post("/:lessonId/playback", isAuthenticated(), isStudent, isValid(lessonIdParamsSchema, "params"), isValid(lessonPlaybackSchema), asyncHandler(startLessonPlayback));

// Sign direct uploads so large lesson files do not pass through the API host.
lessonRouter.post(
  "/courses/:courseId/uploads/sign",
  isAuthenticated(),
  isTeacher,
  isValid(lessonCourseParamsSchema, "params"),
  rateLimit({ scope: "lesson-uploads", limit: 20, windowMs: 900000, key: (req) => req.authUser.id }),
  isValid(lessonUploadSchema),
  asyncHandler(signLessonUpload)
);

// Return lesson media to a student with a valid product entitlement.
lessonRouter.get(
  "/:lessonId/access",
  isAuthenticated(),
  isStudent,
  isValid(lessonIdParamsSchema, "params"),
  isValid(lessonAccessQuerySchema, "query"),
  asyncHandler(getLessonAccess)
);

// List lessons in one of the authenticated teacher's courses.
lessonRouter.get(
  "/courses/:courseId",
  isAuthenticated(),
  isTeacher,
  isValid(lessonCourseParamsSchema, "params"),
  isValid(getCourseLessonsSchema, "query"),
  asyncHandler(getCourseLessons)
);

// Inspect one teacher-owned lesson directly (with startLocked and minimumAllowedEnd).
lessonRouter.get(
  "/:lessonId",
  isAuthenticated(),
  isTeacher,
  isValid(lessonIdParamsSchema, "params"),
  asyncHandler(getTeacherLessonById)
);

// Create a draft recorded lesson; media remains optional until publication.
lessonRouter.post(
  "/courses/:courseId",
  isAuthenticated(),
  isTeacher,
  isValid(lessonCourseParamsSchema, "params"),
  rateLimit({ scope: "lesson-uploads", limit: 20, windowMs: 900000, key: (req) => req.authUser.id }),
  lessonUploads(),
  isValid(createLessonSchema),
  asyncHandler(createLesson)
);

// Update the lesson's content, availability window, video, or attachments.
lessonRouter.patch(
  "/:lessonId",
  isAuthenticated(),
  isTeacher,
  isValid(lessonIdParamsSchema, "params"),
  rateLimit({ scope: "lesson-uploads", limit: 20, windowMs: 900000, key: (req) => req.authUser.id }),
  lessonUploads(),
  isValid(updateLessonSchema),
  asyncHandler(updateLesson)
);

// Let the teacher change the status of an existing lesson.
lessonRouter.patch(
  "/:lessonId/status",
  isAuthenticated(),
  isTeacher,
  isValid(lessonIdParamsSchema, "params"),
  isValid(updateLessonStatusSchema),
  asyncHandler(updateLessonStatus)
);

// Permanently delete an unused lesson created by mistake; lessons with purchases, grants, attempts, or bundle links must be archived.
lessonRouter.delete(
  "/:lessonId",
  isAuthenticated(),
  isTeacher,
  isValid(lessonIdParamsSchema, "params"),
  asyncHandler(deleteLesson)
);

export default lessonRouter;
