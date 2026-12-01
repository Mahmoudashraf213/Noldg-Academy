import joi from "joi";
import { generalFields } from "../../utils/generalFields.js";
import { orderStatuses } from "../../utils/constant/enum.js";

// Accept one product per student purchase without client-supplied prices.
export const createOrderSchema = joi.object({
  productId: generalFields.objectId.required(),
  paymentMethod: joi.string().valid("instapay", "wallet", "cash").required(),
  senderRef: joi.string().trim().max(1000).allow("").required(),
});

// Allow account managers to create a manual cash purchase for an existing student.
export const createManualOrderSchema = joi.object({
  productId: generalFields.objectId.required(),
  studentId: generalFields.objectId.required(),
  paymentMethod: joi.string().valid("cash", "manual").default("cash"),
  senderRef: joi.string().trim().max(64).allow("").optional().default(""),
});

export const orderIdempotencyHeadersSchema = joi.object({
  "idempotency-key": joi.string().trim().min(1).max(128).required(),
}).unknown(true);

export const optionalOrderIdempotencyHeadersSchema = joi.object({
  "idempotency-key": joi.string().trim().min(1).max(128).optional(),
}).unknown(true);

// Validate a purchase identifier in order and payment routes.
export const orderIdParamsSchema = joi.object({
  orderId: generalFields.objectId.required(),
});

// Validate a student's purchase history filters.
export const getMyOrdersSchema = joi.object({
  page: generalFields.page.default(1),
  limit: generalFields.limit.default(20),
  pageSize: generalFields.limit.optional(),
  status: joi.string().valid(...Object.values(orderStatuses), "awaiting_payment", "completed", "closed").optional(),
  referenceNumber: joi.string().trim().max(64).optional(),
});

// Allow account managers to filter purchases by student, teacher, search term, date range, or expiry urgency.
export const getOrdersSchema = getMyOrdersSchema.keys({
  studentId: generalFields.objectId.optional(),
  teacherId: generalFields.objectId.optional(),
  q: joi.string().trim().max(150).allow("").optional(),
  from: joi.date().iso().optional(),
  to: joi.date().iso().optional(),
  expiringSoon: joi.boolean().optional(),
});
