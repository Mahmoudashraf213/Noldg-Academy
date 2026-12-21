import { Router } from "express";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isAuthorized } from "../../middleware/autheraization.js";
import { isValid } from "../../middleware/vaildation.js";
import { rateLimit } from "../../middleware/rate-limit.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { roles } from "../../utils/constant/enum.js";
import { submitPayment } from "./payment.controller.js";
import { submitPaymentSchema } from "./payment.validation.js";

const paymentRouter = Router();

// Students and account managers may submit a manual payment for an order.
paymentRouter.post(
  "/",
  isAuthenticated(),
  isAuthorized([roles.STUDENT, roles.ADMIN, roles.SUPER_ADMIN]),
  rateLimit({ scope: "payment-submit", limit: 15, windowMs: 900000, key: (req) => req.authUser.id }),
  isValid(submitPaymentSchema),
  asyncHandler(submitPayment)
);

export default paymentRouter;
