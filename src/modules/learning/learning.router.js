import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import { lessonIdParamsSchema } from "../lesson/lesson.validation.js";
import { assessmentIdParamsSchema } from "../assessment/assessment.validation.js";
import { getMyAssessmentDetail, getMyAssessments, getMyAttempts } from "../attempt/attempt.controller.js";
import { getMeAssessmentsQuerySchema, getMeAttemptsQuerySchema } from "../attempt/attempt.validation.js";
import { closePlaybackSession, getLessonProgress, getMyLesson, getMyLessons, refreshPlaybackSource, savePlaybackHeartbeat, startPlaybackSession, updateWatchRequirement } from "./learning.controller.js";
import { myLessonsSchema, playbackHeartbeatSchema, playbackSessionParamsSchema, startPlaybackSchema, updateWatchRequirementSchema } from "./learning.validation.js";

const learningRouter = Router();
const isStudent = isAuthorized([roles.STUDENT]);
export const myLearningRouter = Router();
export const playbackRouter = Router();
myLearningRouter.get("/lessons", isAuthenticated(), isStudent, isValid(myLessonsSchema, "query"), asyncHandler(getMyLessons));
myLearningRouter.get("/lessons/:lessonId", isAuthenticated(), isStudent, isValid(lessonIdParamsSchema, "params"), asyncHandler(getMyLesson));
myLearningRouter.get("/assessments", isAuthenticated(), isStudent, isValid(getMeAssessmentsQuerySchema, "query"), asyncHandler(getMyAssessments));
myLearningRouter.get("/assessments/:assessmentId", isAuthenticated(), isStudent, isValid(assessmentIdParamsSchema, "params"), asyncHandler(getMyAssessmentDetail));
myLearningRouter.get("/attempts", isAuthenticated(), isStudent, isValid(getMeAttemptsQuerySchema, "query"), asyncHandler(getMyAttempts));
playbackRouter.post("/:sessionId/heartbeat", isAuthenticated(), isStudent, isValid(playbackSessionParamsSchema, "params"), isValid(playbackHeartbeatSchema), asyncHandler(savePlaybackHeartbeat));
playbackRouter.post("/:sessionId/refresh-source", isAuthenticated(), isStudent, isValid(playbackSessionParamsSchema, "params"), asyncHandler(refreshPlaybackSource));
playbackRouter.post("/:sessionId/close", isAuthenticated(), isStudent, isValid(playbackSessionParamsSchema, "params"), asyncHandler(closePlaybackSession));

learningRouter.post(
  "/playback-sessions",
  isAuthenticated(),
  isStudent,
  isValid(startPlaybackSchema),
  asyncHandler(startPlaybackSession)
);
learningRouter.patch(
  "/playback-sessions/:sessionId/heartbeat",
  isAuthenticated(),
  isStudent,
  isValid(playbackSessionParamsSchema, "params"),
  isValid(playbackHeartbeatSchema),
  asyncHandler(savePlaybackHeartbeat)
);
learningRouter.patch(
  "/playback-sessions/:sessionId/close",
  isAuthenticated(),
  isStudent,
  isValid(playbackSessionParamsSchema, "params"),
  asyncHandler(closePlaybackSession)
);
learningRouter.get(
  "/lessons/:lessonId/progress",
  isAuthenticated(),
  isStudent,
  isValid(lessonIdParamsSchema, "params"),
  asyncHandler(getLessonProgress)
);
learningRouter.patch(
  "/lessons/:lessonId/watch-requirement",
  isAuthenticated(),
  isAuthorized([roles.TEACHER, roles.ADMIN, roles.SUPER_ADMIN]),
  isValid(lessonIdParamsSchema, "params"),
  isValid(updateWatchRequirementSchema),
  asyncHandler(updateWatchRequirement)
);

export default learningRouter;
