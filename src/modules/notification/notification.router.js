import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import {
  getNotifications,
  getUnreadCount,
  createStreamTicket,
  markAllNotificationsRead,
  markNotificationRead,
  streamNotifications,
} from "./notification.controller.js";
import {
  getNotificationsSchema,
  notificationIdParamsSchema,
} from "./notification.validation.js";

const notificationRouter = Router();

notificationRouter.post("/stream-ticket", isAuthenticated(), asyncHandler(createStreamTicket));

notificationRouter.get("/unread-count", isAuthenticated(), asyncHandler(getUnreadCount));

notificationRouter.get(
  "/stream",
  (req, res, next) => isAuthenticated({ streamTicket: typeof req.query.ticket === "string" })(req, res, next),
  asyncHandler(streamNotifications)
);
notificationRouter.get(
  "/",
  isAuthenticated(),
  isValid(getNotificationsSchema, "query"),
  asyncHandler(getNotifications)
);
notificationRouter.patch(
  "/read-all",
  isAuthenticated(),
  asyncHandler(markAllNotificationsRead)
);
notificationRouter.patch(
  "/:notificationId/read",
  isAuthenticated(),
  isValid(notificationIdParamsSchema, "params"),
  asyncHandler(markNotificationRead)
);

export default notificationRouter;
