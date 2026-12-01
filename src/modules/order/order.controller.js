import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { Order, prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { grantProductAccess } from "../lesson/lesson-access.utils.js";
import { recordOrderSale } from "../ledger/ledger.utils.js";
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

export const visibleOrder = (order, role) => {
  if (!order || role === roles.SUPER_ADMIN) return order;
  const { commissionPercentage, platformAmount, teacherAmount, ...visible } = order;
  return visible;
};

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
    expiresAt: order.expiresAt,
  });
  if (idempotencyKey) {
    const existing = await Order.findUnique({ where: { studentId_idempotencyKey: { studentId, idempotencyKey } }, include: { payment: true, teacher: { select: { id: true, name: true } } } });
    if (existing) return res.status(200).json({ message: messages.order.created, success: true, data: visibleOrder(checkReplay(existing), req.authUser.roles), ...orderResponse(existing) });
  }
  const result = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${req.body.productId} FOR UPDATE`;
    await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${studentId} FOR UPDATE`;
    if (idempotencyKey) {
      const existing = await transaction.order.findUnique({ where: { studentId_idempotencyKey: { studentId, idempotencyKey } }, include: { payment: true, teacher: { select: { id: true, name: true } } } });
      if (existing) return { order: checkReplay(existing), replayed: true };
    }
  const product = await transaction.product.findFirst({
    where: { id: req.body.productId, isActive: true },
    include: {
      course: {
        select: {
          teacherId: true,
          trackId: true,
          teacher: {
            select: { id: true, name: true, roles: true, status: true, teacherProfile: true },
          },
        },
      },
    },
  });

  if (!product) {
    throw new AppError(messages.product.notFound, 404);
  }

  const teacher = product.course.teacher;
  if (
    teacher.roles !== roles.TEACHER ||
    teacher.status !== userStatuses.ACTIVE ||
    teacher.teacherProfile?.approvalStatus !== teacherApprovalStatuses.APPROVED
  ) {
    throw new AppError(messages.order.notPurchasable, 409);
  }

  const now = new Date();
  const pricing = await calculateProductPricing(product, now, transaction);
  if (!pricing.isPurchasable || !Number.isSafeInteger(pricing.currentPrice) || pricing.currentPrice < 1) {
    throw new AppError(messages.order.notPurchasable, 409);
  }

  const snapshot = await createProductPriceSnapshot(product, now, pricing);
    const student = await transaction.user.findFirst({
      where: { id: studentId, roles: roles.STUDENT, status: userStatuses.ACTIVE },
      select: { id: true, trackId: true },
    });
    if (!student) {
      throw new AppError(messages.order.studentNotActive, 409);
    }
    if (!student.trackId || student.trackId !== product.course.trackId) throw new AppError(messages.user.unauthorized, 403, "FORBIDDEN");

    const settings = await transaction.platformSettings.upsert({ where: { settingsKey: "platform" }, update: {}, create: { id: "platform", settingsKey: "platform" } });
    const openCount = await transaction.order.count({ where: { studentId, status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] } } });
    if (openCount >= settings.maxOpenOrdersPerStudent) throw new AppError(messages.error.invalidRequest, 409, "MAX_OPEN_ORDERS");
    const lastLesson = await transaction.lesson.findFirst({
      where: { status: "published", isFree: false, availableUntil: { gt: now }, ...(product.type === "lesson" ? { id: product.lessonId } : { productLinks: { some: { productId: product.id } } }) },
      orderBy: { availableUntil: "desc" }, select: { availableUntil: true },
    });
    if (!lastLesson) throw new AppError(messages.order.notPurchasable, 409);
    const expiresAt = new Date(Math.min(now.getTime() + settings.orderExpiryHours * 3600000, lastLesson.availableUntil.getTime()));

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
        status: { notIn: [orderStatuses.REJECTED, orderStatuses.CANCELLED, orderStatuses.EXPIRED] },
      },
      select: { id: true },
    });
    if (existingOrder) {
      throw new AppError(messages.order.pendingOrderExists, 409);
    }

    const sequence = await transaction.$queryRaw`SELECT nextval('order_reference_sequence') AS value`;
    const referenceNumber = `ORD-${now.getUTCFullYear()}-${String(sequence[0].value).padStart(6, "0")}`;
    const order = await transaction.order.create({
      data: {
        ...snapshot,
        studentId,
        teacherId: product.course.teacherId,
        createdBy: req.authUser.id,
        ...(idempotencyKey ? { idempotencyKey, status: orderStatuses.PENDING_REVIEW } : { status: orderStatuses.APPROVED }),
        referenceNumber,
        productName: product.name,
        productType: product.type,
        expiresAt,
      },
    });
    const payment = await transaction.payment.create({ data: { orderId: order.id, submittedBy: idempotencyKey ? studentId : req.authUser.id, amount: order.salePrice, method: idempotencyKey ? req.body.paymentMethod : "manual", notes: idempotencyKey ? req.body.senderRef : "", ...(idempotencyKey ? {} : { status: "confirmed" }) } });
    if (!idempotencyKey) {
      await transaction.orderApproval.create({ data: { orderId: order.id, reviewedBy: req.authUser.id, status: orderStatuses.APPROVED, reviewedAt: now } });
      await recordOrderSale({ ...order, payment }, { receivedBy: req.authUser.id, recordedBy: req.authUser.id, occurredAt: now }, transaction);
      await grantProductAccess({ studentId, productId: product.id, confirmedBy: req.authUser.id }, transaction);
      await transaction.auditLog.create({ data: { actorId: req.authUser.id, action: "manual_order_created", entityId: order.id, details: { studentId, productId: product.id } } });
    }
    const managers = await transaction.user.findMany({
      where: {
        roles: { in: [roles.ADMIN, roles.SUPER_ADMIN] },
        status: userStatuses.ACTIVE,
      },
      select: { id: true },
    });
    if (idempotencyKey && managers.length) {
      await transaction.orderNotification.createMany({
        data: managers.map(({ id }) => ({ orderId: order.id, userId: id })),
      });
    }

    await fanoutNotification({
      userIds: [studentId, order.teacherId], managerRoles: notificationManagers,
      type: "order_created", title: "New purchase order", body: `Order ${order.referenceNumber}: ${order.productName}`,
      entityId: order.id, eventKey: `order_created:${order.id}`, data: { orderId: order.id, orderNumber: order.referenceNumber, productName: order.productName },
    }, transaction);
    return { order: payment ? { ...order, payment, teacher: { id: teacher.id, name: teacher.name } } : order, replayed: false };
  });

  return res.status(result.replayed ? 200 : 201).json({
    message: messages.order.created,
    success: true,
    data: visibleOrder(result.order, req.authUser.roles),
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
  return res.status(200).json({ message: messages.order.fetchedSuccessfully, success: true, data: visibleOrder(await Order.findUnique({ where: { id: orderId } }), req.authUser.roles) });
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
    data: orders.map((order) => visibleOrder(order, req.authUser.roles)),
    items: orders.map((order) => ({ ...visibleOrder(order, req.authUser.roles), status: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW].includes(order.status) ? "awaiting_payment" : order.status === orderStatuses.APPROVED ? "completed" : order.status })),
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
    data: visibleOrder(order, req.authUser.roles),
  });
};
