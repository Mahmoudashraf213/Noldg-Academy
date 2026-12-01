import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import { createAdmin, getAdmins } from "../user/user.controller.js";
import { createAdminSchema, getUsersSchema } from "../user/user.validation.js";
import auditRouter from "../audit/audit.router.js";

const adminRouter = Router();
adminRouter.use(isAuthenticated(), isAuthorized([roles.SUPER_ADMIN]));
adminRouter.get("/admins", isValid(getUsersSchema, "query"), asyncHandler(getAdmins));
adminRouter.post("/admins", isValid(createAdminSchema), asyncHandler(createAdmin));
adminRouter.use("/audit-logs", auditRouter);

export default adminRouter;
