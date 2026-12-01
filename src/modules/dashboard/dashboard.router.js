import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import {
  getAdminDashboard,
  getStudentDashboard,
  getTeacherDashboard,
} from "./dashboard.controller.js";
import { teacherDashboardQuerySchema } from "./dashboard.validation.js";

const dashboardRouter = Router();

dashboardRouter.use(isAuthenticated());

dashboardRouter.get(
  "/student",
  isAuthorized([roles.STUDENT]),
  asyncHandler(getStudentDashboard)
);

dashboardRouter.get(
  "/teacher",
  isAuthorized([roles.TEACHER]),
  isValid(teacherDashboardQuerySchema, "query"),
  asyncHandler(getTeacherDashboard)
);

dashboardRouter.get(
  "/admin",
  isAuthorized([roles.ADMIN, roles.SUPER_ADMIN]),
  asyncHandler(getAdminDashboard)
);

export default dashboardRouter;
