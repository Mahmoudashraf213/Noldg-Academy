import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import {
  createTeacherStudentGrant,
  getTeacherStudentDetail,
  listTeacherStudentGrants,
  listTeacherStudents,
} from "./teacher-students.controller.js";
import {
  createTeacherGrantSchema,
  listTeacherStudentsQuerySchema,
  teacherStudentIdParamsSchema,
} from "./teacher-students.validation.js";
import { getTeacherEarnings } from "../finance/finance.controller.js";
import { teacherEarningsQuerySchema } from "../finance/finance.validation.js";

const teacherStudentsRouter = Router();

teacherStudentsRouter.use(isAuthenticated(), isAuthorized([roles.TEACHER]));

teacherStudentsRouter.get(
  "/students",
  isValid(listTeacherStudentsQuerySchema, "query"),
  asyncHandler(listTeacherStudents)
);
teacherStudentsRouter.get(
  "/students/:studentId",
  isValid(teacherStudentIdParamsSchema, "params"),
  asyncHandler(getTeacherStudentDetail)
);
teacherStudentsRouter.get(
  "/students/:studentId/grants",
  isValid(teacherStudentIdParamsSchema, "params"),
  asyncHandler(listTeacherStudentGrants)
);
teacherStudentsRouter.post(
  "/students/:studentId/grants",
  isValid(teacherStudentIdParamsSchema, "params"),
  isValid(createTeacherGrantSchema),
  asyncHandler(createTeacherStudentGrant)
);
teacherStudentsRouter.get(
  "/earnings",
  isValid(teacherEarningsQuerySchema, "query"),
  asyncHandler(getTeacherEarnings)
);

export default teacherStudentsRouter;
