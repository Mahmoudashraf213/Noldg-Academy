import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { rateLimit } from "../../middleware/rate-limit.js";
import { roles } from "../../utils/constant/enum.js";
import { getAdminArchives, runAdminArchiveJob } from "./archive.controller.js";
import { listAdminArchivesQuerySchema } from "./archive.validation.js";
import {
  createAdmin,
  getAdmins,
  getAdminStudentById,
  getAdminTeacherById,
  listAdminStudents,
  updateUserStatus,
} from "../user/user.controller.js";
import {
  adminStudentIdSchema,
  adminStudentsQuerySchema,
  adminTeacherIdSchema,
  createAdminSchema,
  getUsersSchema,
  updateUserStatusSchema,
  userIdSchema,
} from "../user/user.validation.js";
import auditRouter from "../audit/audit.router.js";
import financeRouter from "../finance/finance.router.js";
import {
  getTargetAdminSettings,
  patchTargetAdminSettings,
} from "../settings/settings.controller.js";
import { validateAdminSettingsPatch } from "../settings/settings.validation.js";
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
import {
  createManualAdminOrder,
  getAdminOrderById,
  getAdminOrders,
} from "../order/order.controller.js";
import {
  createManualOrderSchema,
  getOrdersSchema,
  optionalOrderIdempotencyHeadersSchema,
  orderIdParamsSchema,
} from "../order/order.validation.js";
import {
  approveAdminOrder,
  rejectAdminOrder,
} from "../order-approval/order-approval.controller.js";
import {
  approveOrderBodySchema,
  rejectOrderBodySchema,
} from "../order-approval/order-approval.validation.js";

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
adminRouter.get(
  "/teachers/:teacherId",
  isAccountManager,
  isValid(adminTeacherIdSchema, "params"),
  asyncHandler(getAdminTeacherById)
);
adminRouter.post(
  "/students/:studentId/devices/:deviceId/revoke",
  isAccountManager,
  isValid(revokeStudentDeviceParamsSchema, "params"),
  asyncHandler(revokeStudentDevice)
);

// Account-manager order review queue and 1-step manual cash orders.
adminRouter.get(
  "/orders",
  isAccountManager,
  isValid(getOrdersSchema, "query"),
  asyncHandler(getAdminOrders)
);
adminRouter.post(
  "/orders/manual",
  isAccountManager,
  isValid(createManualOrderSchema),
  isValid(optionalOrderIdempotencyHeadersSchema, "headers"),
  asyncHandler(createManualAdminOrder)
);
adminRouter.get(
  "/orders/:orderId",
  isAccountManager,
  isValid(orderIdParamsSchema, "params"),
  asyncHandler(getAdminOrderById)
);
adminRouter.post(
  "/orders/:orderId/approve",
  isAccountManager,
  isValid(orderIdParamsSchema, "params"),
  isValid(approveOrderBodySchema),
  asyncHandler(approveAdminOrder)
);
adminRouter.post(
  "/orders/:orderId/reject",
  isAccountManager,
  isValid(orderIdParamsSchema, "params"),
  isValid(rejectOrderBodySchema),
  asyncHandler(rejectAdminOrder)
);

// Super-admin account, settings, finance, and audit routes.
adminRouter.get("/admins", isSuperAdmin, isValid(getUsersSchema, "query"), asyncHandler(getAdmins));
adminRouter.post("/admins", isSuperAdmin, isValid(createAdminSchema), asyncHandler(createAdmin));
adminRouter.patch(
  "/admins/:userId/status",
  isSuperAdmin,
  isValid(userIdSchema, "params"),
  isValid(updateUserStatusSchema),
  asyncHandler(updateUserStatus)
);
adminRouter.get("/settings", isSuperAdmin, asyncHandler(getTargetAdminSettings));
adminRouter.patch("/settings", isSuperAdmin, validateAdminSettingsPatch, asyncHandler(patchTargetAdminSettings));
adminRouter.get(
  "/archives",
  isSuperAdmin,
  isValid(listAdminArchivesQuerySchema, "query"),
  asyncHandler(getAdminArchives)
);
adminRouter.post(
  "/archives/run",
  isSuperAdmin,
  rateLimit({ scope: "admin-archive-run", limit: 5, windowMs: 300000, key: (req) => req.authUser.id }),
  asyncHandler(runAdminArchiveJob)
);
adminRouter.use("/finance", isSuperAdmin, financeRouter);
adminRouter.use("/audit-logs", isSuperAdmin, auditRouter);

export default adminRouter;
