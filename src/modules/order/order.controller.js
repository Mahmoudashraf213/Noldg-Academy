import { randomUUID } from "crypto";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { Order, Product, prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import {
  orderStatuses,
  roles,
  teacherApprovalStatuses,
  userStatuses,
} from "../../utils/constant/enum.js";
import {
  calculateProductPricing,
  createProductPriceSnapshot,
} from "../product/product.utils.js";

// Create a single-product purchase and notify every active account manager.
export const createOrder = async (req, res, next) => {
  const studentId = req.authUser.roles === roles.STUDENT
    ? req.authUser.id
    : req.body.studentId;
  const idempotencyKey = req.authUser.roles === roles.STUDENT ? req.validatedHeaders["idempotency-key"] : null;
  const checkReplay = (order) => {
    if (order.productId !== req.body.productId || order.payment?.method !== req.body.paymentMethod || order.payment?.notes !== req.body.senderRef) {
      throw new AppError(messages.error.invalidRequest, 409, "IDEMPOTENCY_KEY_CONFLICT");
    }
    return order;
  };
  const orderResponse = (order) => ({
    id: order.id,
    orderNumber: order.referenceNumber,
    status: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW].includes(order.status) ? "awaiting_payment" : order.status === orderStatuses.APPROVED ? "completed" : order.status,
    teacher: order.teacher,
    product: { id: order.productId, name: order.productName, type: order.productType },
    priceSnapshot: { fullPrice: order.fullPrice, announcedCount: order.announcedLessonCount, remainingCount: order.remainingLessonCount, amount: order.salePrice },
    serverNow: new Date(),
  });
  if (idempotencyKey) {
    const existing = await Order.findUnique({ where: { studentId_idempotencyKey: { studentId, idempotencyKey } }, include: { payment: true, teacher: { select: { id: true, name: true } } } });
    if (existing) return res.status(200).json({ message: messages.order.created, success: true, data: checkReplay(existing), ...orderResponse(existing) });
  }
  const product = await Product.findFirst({
    where: { id: req.body.productId, isActive: true },
    include: {
      course: {
        select: {
          teacherId: true,
          teacher: {
            select: { id: true, name: true, roles: true, status: true, teacherProfile: true },
          },
        },
      },
    },
  });

  if (!product) {
    return next(new AppError(messages.product.notFound, 404));
  }

  const teacher = product.course.teacher;
  if (
    teacher.roles !== roles.TEACHER ||
    teacher.status !== userStatuses.ACTIVE ||
    teacher.teacherProfile?.approvalStatus !== teacherApprovalStatuses.APPROVED
  ) {
    return next(new AppError(messages.order.notPurchasable, 409));
  }

  const now = new Date();
  const pricing = await calculateProductPricing(product, now);
  if (!pricing.isPurchasable || !Number.isSafeInteger(pricing.currentPrice) || pricing.currentPrice < 1) {
    return next(new AppError(messages.order.notPurchasable, 409));
  }

  const snapshot = await createProductPriceSnapshot(product, now, pricing);
  const result = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${studentId} FOR UPDATE`;
    if (idempotencyKey) {
      const existing = await transaction.order.findUnique({ where: { studentId_idempotencyKey: { studentId, idempotencyKey } }, include: { payment: true, teacher: { select: { id: true, name: true } } } });
      if (existing) return { order: checkReplay(existing), replayed: true };
    }
    const student = await transaction.user.findFirst({
      where: { id: studentId, roles: roles.STUDENT, status: userStatuses.ACTIVE },
      select: { id: true },
    });
    if (!student) {
      throw new AppError(messages.order.studentNotActive, 409);
    }

    const access = await transaction.productAccess.findUnique({
      where: { studentId_productId: { studentId, productId: product.id } },
    });
    if (access) {
      throw new AppError(messages.order.alreadyPurchased, 409);
    }

    const existingOrder = await transaction.order.findFirst({
      where: {
        studentId,
        productId: product.id,
        status: { notIn: [orderStatuses.REJECTED, orderStatuses.CANCELLED] },
      },
      select: { id: true },
    });
    if (existingOrder) {
      throw new AppError(messages.order.pendingOrderExists, 409);
    }

    const order = await transaction.order.create({
      data: {
        ...snapshot,
        studentId,
        teacherId: product.course.teacherId,
        createdBy: req.authUser.id,
        ...(idempotencyKey && { idempotencyKey, status: orderStatuses.PENDING_REVIEW }),
        referenceNumber: `ORD-${randomUUID()}`,
        productName: product.name,
        productType: product.type,
      },
    });
    const payment = idempotencyKey ? await transaction.payment.create({ data: { orderId: order.id, submittedBy: studentId, amount: order.salePrice, method: req.body.paymentMethod, notes: req.body.senderRef } }) : null;
    const managers = await transaction.user.findMany({
      where: {
        roles: { in: [roles.ADMIN, roles.SUPER_ADMIN] },
        status: userStatuses.ACTIVE,
      },
      select: { id: true },
    });
    if (managers.length) {
      await transaction.orderNotification.createMany({
        data: managers.map(({ id }) => ({ orderId: order.id, userId: id })),
      });
    }

    await fanoutNotification({
      userIds: [studentId, order.teacherId], managerRoles: notificationManagers,
      type: "order_created", title: "New purchase order", body: `Order ${order.referenceNumber}: ${order.productName}`,
      entityId: order.id, eventKey: `order_created:${order.id}`,
    }, transaction);
    return { order: payment ? { ...order, payment, teacher: { id: teacher.id, name: teacher.name } } : order, replayed: false };
  });

  return res.status(result.replayed ? 200 : 201).json({
    message: messages.order.created,
    success: true,
    data: result.order,
    ...(idempotencyKey && orderResponse(result.order)),
  });
};

// Cancel a student's order before an account manager has reviewed it.
export const cancelOrder = async (req, res, next) => {
  const { orderId } = req.validatedParams;
  const order = await Order.findFirst({ where: { id: orderId, studentId: req.authUser.id }, select: { id: true } });
  if (!order) return next(new AppError(messages.order.notExist, 404));
  const cancelled = await prisma.$transaction(async (transaction) => {
    const update = await transaction.order.updateMany({
      where: { id: orderId, studentId: req.authUser.id, status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] } },
      data: { status: orderStatuses.CANCELLED },
    });
    if (update.count) await transaction.payment.updateMany({ where: { orderId, status: "submitted" }, data: { status: "rejected" } });
    return update;
  });
  if (!cancelled.count) return next(new AppError(messages.payment.orderNotPayable, 409, "ORDER_NOT_CANCELLABLE"));
  return res.status(200).json({ message: messages.order.fetchedSuccessfully, success: true, data: await Order.findUnique({ where: { id: orderId } }) });
};

// Return purchase history to its student or the account management queue.
export const getOrders = async (req, res) => {
  const { page, status, referenceNumber, studentId, teacherId } = req.validatedQuery;
  const limit = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const statusFilter = status === "awaiting_payment" ? { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] } : status === "completed" ? orderStatuses.APPROVED : status;
  const where = {
    ...(statusFilter && { status: statusFilter }),
    ...(referenceNumber && { referenceNumber }),
    ...(req.authUser.roles === roles.STUDENT
      ? { studentId: req.authUser.id }
      : { ...(studentId && { studentId }), ...(teacherId && { teacherId }) }),
  };
  const [orders, total] = await Promise.all([
    Order.findMany({
      where,
      include: {
        payment: true,
        approval: true,
        student: { select: { id: true, name: true, email: true, phone: true } },
        teacher: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    Order.count({ where }),
  ]);

  return res.status(200).json({
    message: messages.order.fetchedSuccessfully,
    success: true,
    count: total,
    data: orders,
    items: orders.map((order) => ({ ...order, status: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW].includes(order.status) ? "awaiting_payment" : order.status === orderStatuses.APPROVED ? "completed" : order.status })),
    page,
    pageSize: limit,
    total,
    serverNow: new Date(),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};

// Return the checkout details and payment state without exposing other students' orders.
export const getOrderById = async (req, res, next) => {
  const order = await Order.findFirst({
    where: {
      id: req.validatedParams.orderId,
      ...(req.authUser.roles === roles.STUDENT && { studentId: req.authUser.id }),
    },
    include: {
      payment: true,
      approval: true,
      student: { select: { id: true, name: true, email: true, phone: true } },
    },
  });
  if (!order) {
    return next(new AppError(messages.order.notExist, 404));
  }

  return res.status(200).json({
    message: messages.order.fetchedSuccessfully,
    success: true,
    data: order,
  });
};
