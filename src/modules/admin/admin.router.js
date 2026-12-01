import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import {
  createAdmin,
  getAdmins,
  getAdminStudentById,
  listAdminStudents,
  updateUserStatus,
} from "../user/user.controller.js";
import {
  adminStudentIdSchema,
  adminStudentsQuerySchema,
  createAdminSchema,
  getUsersSchema,
  updateUserStatusSchema,
  userIdSchema,
} from "../user/user.validation.js";
import auditRouter from "../audit/audit.router.js";
import {
  approveDeviceChangeRequest,
  listAdminDeviceChangeRequests,
  rejectDeviceChangeRequest,
  revokeStudentDevice,
} from "../device/device.controller.js";
import {
  approveDeviceChangeSchema,
  deviceRequestIdSchema,
  listAdminDeviceRequestsSchema,
  rejectDeviceChangeSchema,
  revokeStudentDeviceParamsSchema,
} from "../device/device.validation.js";

const adminRouter = Router();
const isAccountManager = isAuthorized([roles.ADMIN, roles.SUPER_ADMIN]);
const isSuperAdmin = isAuthorized([roles.SUPER_ADMIN]);

adminRouter.use(isAuthenticated());

// Account-manager device-change review and student device revocation routes.
adminRouter.get(
  "/device-change-requests",
  isAccountManager,
  isValid(listAdminDeviceRequestsSchema, "query"),
  asyncHandler(listAdminDeviceChangeRequests)
);
adminRouter.post(
  "/device-change-requests/:requestId/approve",
  isAccountManager,
  isValid(deviceRequestIdSchema, "params"),
  isValid(approveDeviceChangeSchema),
  asyncHandler(approveDeviceChangeRequest)
);
adminRouter.post(
  "/device-change-requests/:requestId/reject",
  isAccountManager,
  isValid(deviceRequestIdSchema, "params"),
  isValid(rejectDeviceChangeSchema),
  asyncHandler(rejectDeviceChangeRequest)
);
// Account-manager student management routes.
adminRouter.get(
  "/students",
  isAccountManager,
  isValid(adminStudentsQuerySchema, "query"),
  asyncHandler(listAdminStudents)
);
adminRouter.get(
  "/students/:studentId",
  isAccountManager,
  isValid(adminStudentIdSchema, "params"),
  asyncHandler(getAdminStudentById)
);
adminRouter.post(
  "/students/:studentId/devices/:deviceId/revoke",
  isAccountManager,
  isValid(revokeStudentDeviceParamsSchema, "params"),
  asyncHandler(revokeStudentDevice)
);

// Super-admin account and audit routes.
adminRouter.get("/admins", isSuperAdmin, isValid(getUsersSchema, "query"), asyncHandler(getAdmins));
adminRouter.post("/admins", isSuperAdmin, isValid(createAdminSchema), asyncHandler(createAdmin));
adminRouter.patch(
  "/admins/:userId/status",
  isSuperAdmin,
  isValid(userIdSchema, "params"),
  isValid(updateUserStatusSchema),
  asyncHandler(updateUserStatus)
);
adminRouter.use("/audit-logs", isSuperAdmin, auditRouter);

export default adminRouter;
