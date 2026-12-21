import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { rateLimit } from "../../middleware/rate-limit.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import { cancelOrder, createOrder, getOrderById, getOrders } from "./order.controller.js";
import {
  createManualOrderSchema,
  createOrderSchema,
  getMyOrdersSchema,
  getOrdersSchema,
  optionalOrderIdempotencyHeadersSchema,
  orderIdParamsSchema,
  orderIdempotencyHeadersSchema,
} from "./order.validation.js";

const orderRouter = Router();
const isAccountManager = isAuthorized([roles.ADMIN, roles.SUPER_ADMIN]);

// Let students create and view their own single-product purchases.
orderRouter.post(
  "/",
  isAuthenticated(),
  isAuthorized([roles.STUDENT]),
  rateLimit({ scope: "order-create", limit: 15, windowMs: 900000, key: (req) => req.authUser.id }),
  isValid(createOrderSchema),
  isValid(orderIdempotencyHeadersSchema, "headers"),
  asyncHandler(createOrder)
);
orderRouter.get(
  "/my",
  isAuthenticated(),
  isAuthorized([roles.STUDENT]),
  isValid(getMyOrdersSchema, "query"),
  asyncHandler(getOrders)
);
orderRouter.post(
  "/:orderId/cancel",
  isAuthenticated(),
  isAuthorized([roles.STUDENT]),
  rateLimit({ scope: "order-cancel", limit: 15, windowMs: 900000, key: (req) => req.authUser.id }),
  isValid(orderIdParamsSchema, "params"),
  asyncHandler(cancelOrder)
);

// Let account managers create manual orders and inspect the purchase queue.
orderRouter.post(
  "/manual",
  isAuthenticated(),
  isAccountManager,
  isValid(createManualOrderSchema),
  isValid(optionalOrderIdempotencyHeadersSchema, "headers"),
  asyncHandler(createOrder)
);
orderRouter.get(
  "/",
  isAuthenticated(),
  isAuthorized([roles.STUDENT, roles.ADMIN, roles.SUPER_ADMIN]),
  isValid(getOrdersSchema, "query"),
  asyncHandler(getOrders)
);
orderRouter.get(
  "/:orderId",
  isAuthenticated(),
  isAuthorized([roles.STUDENT, roles.ADMIN, roles.SUPER_ADMIN]),
  isValid(orderIdParamsSchema, "params"),
  asyncHandler(getOrderById)
);

export default orderRouter;
