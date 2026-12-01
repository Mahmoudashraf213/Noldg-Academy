import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import { getAuditLog, getAuditLogs } from "./audit.controller.js";
import { auditIdSchema, getAuditLogsSchema } from "./audit.validation.js";

const auditRouter = Router();
auditRouter.get("/", isAuthenticated(), isAuthorized([roles.SUPER_ADMIN]), isValid(getAuditLogsSchema, "query"), asyncHandler(getAuditLogs));
auditRouter.get("/:auditId", isAuthenticated(), isAuthorized([roles.SUPER_ADMIN]), isValid(auditIdSchema, "params"), asyncHandler(getAuditLog));

export default auditRouter;
