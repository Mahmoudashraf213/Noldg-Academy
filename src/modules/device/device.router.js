import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import {
  authenticateDeviceChange,
  createDeviceChangeRequest,
  getMyDeviceChangeRequest,
  getMyDevicesMe,
} from "./device.controller.js";
import { createDeviceChangeRequestSchema } from "./device.validation.js";

const deviceRouter = Router();

deviceRouter.get("/me", isAuthenticated(), asyncHandler(getMyDevicesMe));
deviceRouter.post(
  "/change-requests",
  asyncHandler(authenticateDeviceChange),
  isValid(createDeviceChangeRequestSchema),
  asyncHandler(createDeviceChangeRequest)
);
deviceRouter.get(
  "/change-requests/me",
  asyncHandler(authenticateDeviceChange),
  asyncHandler(getMyDeviceChangeRequest)
);

export default deviceRouter;
