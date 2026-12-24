import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { Order, prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { normalizePhone } from "../../utils/phone.js";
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

const orderDetailInclude = {
  payment: true,
  approval: true,
  student: { select: { id: true, name: true, phone: true } },
  teacher: { select: { id: true, name: true } },
  product: {
    select: {
      course: {
        select: {
          subject: { select: { name: true } },
          track: { select: { name: true } },
        },
      },
    },
  },
};

const formatOrderCourseName = (order) => {
  const course = order.product?.course;
  const subjectName = course?.subject?.name?.trim() || "";
  const trackName = course?.track?.name?.trim() || "";
  if (subjectName && trackName) return `${subjectName} — ${trackName}`;
  return subjectName || trackName || null;
};

const toPublicOrderStatus = (status, expiresAt = null, now = new Date()) => {
  if ([orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW].includes(status)) {
    if (expiresAt && new Date(expiresAt) <= now) return orderStatuses.EXPIRED;
    return "awaiting_payment";
  }
  if (status === orderStatuses.APPROVED) return "completed";
  return status;
};

const toPublicPaymentMethod = (method) => {
  if (["instapay", "wallet", "cash"].includes(method)) return method;
  if (method === "manual") return "cash";
  return null;
};

export const formatTargetOrder = (order, serverNow = new Date()) => ({
  id: order.id,
  orderNumber: order.referenceNumber,
  status: toPublicOrderStatus(order.status, order.expiresAt, serverNow),
  priceSnapshot: {
    fullPrice: order.fullPrice,
    announcedCount: order.announcedLessonCount,
    remainingCount: order.remainingLessonCount,
    amount: order.salePrice,
  },
  paymentMethod: toPublicPaymentMethod(order.payment?.method),
  senderRef: order.payment?.notes ? order.payment.notes : null,
  expiresAt: order.expiresAt ?? null,
  createdAt: order.createdAt,
  serverNow,
  product: {
    id: order.productId,
    name: order.productName,
    type: order.productType,
    ...(formatOrderCourseName(order) ? { courseName: formatOrderCourseName(order) } : {}),
  },
  ...(formatOrderCourseName(order) ? { courseName: formatOrderCourseName(order) } : {}),
  teacher: {
    id: order.teacher?.id ?? order.teacherId,
    name: order.teacher?.name ?? null,
  },
  ...(order.student && {
    student: {
      id: order.student.id,
      name: order.student.name,
      phone: order.student.phone ?? null,
    },
  }),
  rejectionReason: order.approval?.reason ? order.approval.reason : null,
  payment: order.payment
    ? {
        status: order.payment.status ?? null,
        notes: order.payment.notes ?? null,
        createdAt: order.payment.createdAt ?? null,
      }
    : null,
});

// Create a single-product purchase and notify every active account manager.
export const createOrder = async (req, res, next) => {
  const isStudent = req.authUser.roles === roles.STUDENT;
  const studentId = isStudent ? req.authUser.id : req.body.studentId;
  const idempotencyKey = isStudent
    ? req.validatedHeaders["idempotency-key"]
    : (req.validatedHeaders?.["idempotency-key"] ?? null);
  const requestedMethod = isStudent ? req.body.paymentMethod : (req.body.paymentMethod || "cash");
  const requestedSenderRef = isStudent ? req.body.senderRef : (req.body.senderRef ?? "");
  const checkReplay = (order) => {
    const methodMatches = isStudent
      ? order.payment?.method === requestedMethod
      : [requestedMethod, "manual", "cash"].includes(order.payment?.method);
    if (
      order.productId !== req.body.productId ||
      !methodMatches ||
      (order.payment?.notes ?? "") !== requestedSenderRef
    ) {
      throw new AppError(messages.error.invalidRequest, 409, "IDEMPOTENCY_KEY_CONFLICT");
    }
    return order;
  };
  if (idempotencyKey) {
    const existing = await Order.findUnique({
      where: { studentId_idempotencyKey: { studentId, idempotencyKey } },
      include: orderDetailInclude,
    });
    if (existing) {
      const checked = checkReplay(existing);
      if (req.targetAdminOrderContract) {
        return res.status(200).json(formatTargetOrder(checked));
      }
      return res.status(200).json({
        message: messages.order.created,
        success: true,
        data: visibleOrder(checked, req.authUser.roles),
        ...formatTargetOrder(checked),
      });
    }
  }
  const result = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${req.body.productId} FOR UPDATE`;
    await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${studentId} FOR UPDATE`;
    if (idempotencyKey) {
      const existing = await transaction.order.findUnique({
        where: { studentId_idempotencyKey: { studentId, idempotencyKey } },
        include: orderDetailInclude,
      });
      if (existing) return { order: checkReplay(existing), replayed: true };
    }
    const product = await transaction.product.findFirst({
      where: { id: req.body.productId, isActive: true },
      include: {
        course: {
          select: {
            teacherId: true,
            trackId: true,
            subject: { select: { name: true } },
            track: { select: { name: true } },
            teacher: {
              select: { id: true, name: true, roles: true, status: true, teacherProfile: true },
            },
          },
        },
      },
    });

    if (!product) {
      throw new AppError(messages.product.notFound, 404, "NOT_FOUND");
    }

    const teacher = product.course.teacher;
    if (
      teacher.roles !== roles.TEACHER ||
      teacher.status !== userStatuses.ACTIVE ||
      teacher.teacherProfile?.approvalStatus !== teacherApprovalStatuses.APPROVED
    ) {
      throw new AppError(messages.order.notPurchasable, 409, "PRODUCT_NOT_PURCHASABLE");
    }

    const now = new Date();
    const pricing = await calculateProductPricing(product, now, transaction);
    if (!pricing.isPurchasable || !Number.isSafeInteger(pricing.currentPrice) || pricing.currentPrice < 1) {
      throw new AppError(messages.order.notPurchasable, 409, "PRODUCT_NOT_PURCHASABLE");
    }

    const snapshot = await createProductPriceSnapshot(product, now, pricing);
    const student = await transaction.user.findFirst({
      where: { id: studentId, roles: roles.STUDENT, status: userStatuses.ACTIVE },
      select: { id: true, name: true, phone: true, trackId: true },
    });
    if (!student) {
      throw new AppError(messages.order.studentNotActive, 409, "STUDENT_NOT_ACTIVE");
    }
    if (!student.trackId || student.trackId !== product.course.trackId) {
      throw new AppError(messages.user.unauthorized, 403, "FORBIDDEN");
    }

    const settings = await transaction.platformSettings.upsert({
      where: { settingsKey: "platform" },
      update: {},
      create: { id: "platform", settingsKey: "platform" },
    });
    if (typeof transaction.order?.findMany === "function" && typeof transaction.order?.updateMany === "function") {
      const expiredOpenOrders = await transaction.order.findMany({
        where: {
          studentId,
          status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] },
          expiresAt: { lte: now },
        },
        select: { id: true },
      });
      if (expiredOpenOrders.length > 0) {
        const expiredIds = expiredOpenOrders.map(({ id }) => id);
        await transaction.order.updateMany({
          where: { id: { in: expiredIds } },
          data: { status: orderStatuses.EXPIRED },
        });
        if (typeof transaction.payment?.updateMany === "function") {
          await transaction.payment.updateMany({
            where: { orderId: { in: expiredIds }, status: "submitted" },
            data: { status: "rejected" },
          });
        }
      }
    }
    if (isStudent) {
      const openCount = await transaction.order.count({
        where: { studentId, status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] } },
      });
      if (openCount >= settings.maxOpenOrdersPerStudent) {
        throw new AppError(messages.error.invalidRequest, 409, "TOO_MANY_OPEN_ORDERS");
      }
    }
    const lastLesson = await transaction.lesson.findFirst({
      where: {
        status: "published",
        isFree: false,
        availableUntil: { gt: now },
        ...(product.type === "lesson" ? { id: product.lessonId } : { productLinks: { some: { productId: product.id } } }),
      },
      orderBy: { availableUntil: "desc" },
      select: { availableUntil: true },
    });
    if (!lastLesson) {
      throw new AppError(messages.order.notPurchasable, 409, "PRODUCT_NOT_PURCHASABLE");
    }
    const expiresAt = isStudent
      ? new Date(Math.min(now.getTime() + settings.orderExpiryHours * 3600000, lastLesson.availableUntil.getTime()))
      : null;

    const access = await transaction.productAccess.findUnique({
      where: { studentId_productId: { studentId, productId: product.id } },
    });
    if (access) {
      throw new AppError(messages.order.alreadyPurchased, 409, "PRODUCT_ALREADY_OWNED");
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
      throw new AppError(messages.order.pendingOrderExists, 409, "ORDER_ALREADY_OPEN", { orderId: existingOrder.id });
    }

    const sequence = await transaction.$queryRaw`SELECT nextval('order_reference_sequence') AS value`;
    const referenceNumber = `ORD-${now.getUTCFullYear()}-${String(sequence[0].value).padStart(6, "0")}`;
    const order = await transaction.order.create({
      data: {
        ...snapshot,
        studentId,
        teacherId: product.course.teacherId,
        createdBy: req.authUser.id,
        ...(idempotencyKey && { idempotencyKey }),
        status: isStudent ? orderStatuses.PENDING_REVIEW : orderStatuses.APPROVED,
        referenceNumber,
        productName: product.name,
        productType: product.type,
        expiresAt,
      },
    });
    const payment = await transaction.payment.create({
      data: {
        orderId: order.id,
        submittedBy: isStudent ? studentId : req.authUser.id,
        amount: order.salePrice,
        method: requestedMethod,
        notes: requestedSenderRef,
        ...(isStudent ? {} : { status: "confirmed" }),
      },
    });
    let approval = null;
    if (!isStudent) {
      approval = await transaction.orderApproval.create({
        data: { orderId: order.id, reviewedBy: req.authUser.id, status: orderStatuses.APPROVED, reviewedAt: now },
      });
      await recordOrderSale(
        { ...order, payment },
        { receivedBy: req.authUser.id, recordedBy: req.authUser.id, occurredAt: now },
        transaction
      );
      await grantProductAccess({ studentId, productId: product.id, confirmedBy: req.authUser.id }, transaction);
      await transaction.auditLog.create({
        data: {
          actorId: req.authUser.id,
          action: "manual_order_created",
          entityType: "order",
          entityId: order.id,
          details: { studentId, productId: product.id, paymentMethod: requestedMethod },
        },
      });
    }
    const managers = await transaction.user.findMany({
      where: {
        roles: { in: [roles.ADMIN, roles.SUPER_ADMIN] },
        status: userStatuses.ACTIVE,
      },
      select: { id: true },
    });
    if (isStudent && managers.length) {
      await transaction.orderNotification.createMany({
        data: managers.map(({ id }) => ({ orderId: order.id, userId: id })),
      });
    }

    await fanoutNotification({
      userIds: [studentId, order.teacherId],
      managerRoles: notificationManagers,
      type: "order_created",
      title: "New purchase order",
      body: `Order ${order.referenceNumber}: ${order.productName}`,
      entityId: order.id,
      eventKey: `order_created:${order.id}`,
      data: { orderId: order.id, orderNumber: order.referenceNumber, productName: order.productName },
    }, transaction);
    const hydratedOrder = {
      ...order,
      payment,
      approval,
      product: {
        course: {
          subject: product.course.subject ?? null,
          track: product.course.track ?? null,
        },
      },
      teacher: { id: teacher.id, name: teacher.name },
      ...(student.name ? { student: { id: student.id, name: student.name, phone: student.phone ?? null } } : {}),
    };
    return { order: hydratedOrder, replayed: false };
  });

  if (req.targetAdminOrderContract) {
    return res.status(result.replayed ? 200 : 201).json(formatTargetOrder(result.order));
  }

  return res.status(result.replayed ? 200 : 201).json({
    message: messages.order.created,
    success: true,
    data: visibleOrder(result.order, req.authUser.roles),
    ...formatTargetOrder(result.order),
  });
};

export const createManualAdminOrder = async (req, res, next) => {
  req.targetAdminOrderContract = true;
  return createOrder(req, res, next);
};

// Cancel a student's order before an account manager has reviewed it.
export const cancelOrder = async (req, res, next) => {
  const { orderId } = req.validatedParams;
  const order = await Order.findFirst({ where: { id: orderId, studentId: req.authUser.id }, select: { id: true } });
  if (!order) return next(new AppError(messages.order.notExist, 404, "NOT_FOUND"));
  const cancelled = await prisma.$transaction(async (transaction) => {
    const update = await transaction.order.updateMany({
      where: { id: orderId, studentId: req.authUser.id, status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] } },
      data: { status: orderStatuses.CANCELLED },
    });
    if (update.count) {
      await transaction.payment.updateMany({ where: { orderId, status: "submitted" }, data: { status: "rejected" } });
      await transaction.orderNotification?.updateMany?.({ where: { orderId, readAt: null }, data: { readAt: new Date() } });
    }
    return update;
  });
  if (!cancelled.count) return next(new AppError(messages.payment.orderNotPayable, 409, "ORDER_NOT_CANCELLABLE"));
  const updated = await Order.findUnique({ where: { id: orderId }, include: orderDetailInclude });
  return res.status(200).json({
    message: messages.order.fetchedSuccessfully,
    success: true,
    data: visibleOrder(updated, req.authUser.roles),
  });
};

const buildOrdersWhere = (query, authUser, now) => {
  const { status, referenceNumber, studentId, teacherId, q, from, to, expiringSoon } = query;
  let statusFilter;
  const andConditions = [];
  if (status === "awaiting_payment") {
    statusFilter = { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] };
    andConditions.push({ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] });
  } else if (status === "completed") {
    statusFilter = orderStatuses.APPROVED;
  } else if (status === "closed") {
    andConditions.push({
      OR: [
        { status: { in: [orderStatuses.EXPIRED, orderStatuses.CANCELLED] } },
        {
          status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] },
          expiresAt: { lte: now },
        },
      ],
    });
  } else if (status === orderStatuses.EXPIRED) {
    andConditions.push({
      OR: [
        { status: orderStatuses.EXPIRED },
        {
          status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] },
          expiresAt: { lte: now },
        },
      ],
    });
  } else if (status) {
    statusFilter = status;
  }
  const where = {
    ...(statusFilter && { status: statusFilter }),
    ...(referenceNumber && { referenceNumber }),
    ...(authUser.roles === roles.STUDENT
      ? { studentId: authUser.id }
      : { ...(studentId && { studentId }), ...(teacherId && { teacherId }) }),
  };
  if (from || to) {
    where.createdAt = {
      ...(from && { gte: new Date(from) }),
      ...(to && { lte: new Date(to) }),
    };
  }
  if (expiringSoon) {
    if (!status) {
      where.status = { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] };
    }
    where.expiresAt = { gt: now, lte: new Date(now.getTime() + 6 * 3600 * 1000) };
  }
  if (q && authUser.roles !== roles.STUDENT) {
    const latinDigitsQuery = String(q).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).trim();
    const normalizedPhoneQuery = normalizePhone(latinDigitsQuery);
    where.OR = [
      { referenceNumber: { contains: latinDigitsQuery, mode: "insensitive" } },
      { productName: { contains: q, mode: "insensitive" } },
      { student: { is: { name: { contains: q, mode: "insensitive" } } } },
      { student: { is: { phone: { contains: latinDigitsQuery, mode: "insensitive" } } } },
      ...(normalizedPhoneQuery && normalizedPhoneQuery !== latinDigitsQuery
        ? [{ student: { is: { phone: { contains: normalizedPhoneQuery, mode: "insensitive" } } } }]
        : []),
      { payment: { is: { notes: { contains: latinDigitsQuery, mode: "insensitive" } } } },
      ...(normalizedPhoneQuery && normalizedPhoneQuery !== latinDigitsQuery
        ? [{ payment: { is: { notes: { contains: normalizedPhoneQuery, mode: "insensitive" } } } }]
        : []),
      { teacher: { is: { name: { contains: q, mode: "insensitive" } } } },
    ];
  }
  if (andConditions.length > 0) {
    where.AND = andConditions;
  }
  return where;
};

// Return purchase history to its student or the account management queue.
export const getOrders = async (req, res) => {
  const { page } = req.validatedQuery;
  const limit = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const now = new Date();
  const where = buildOrdersWhere(req.validatedQuery, req.authUser, now);
  const [orders, total] = await Promise.all([
    Order.findMany({
      where,
      include: orderDetailInclude,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    Order.count({ where }),
  ]);

  if (req.targetAdminOrderContract) {
    return res.status(200).json({
      items: orders.map((order) => formatTargetOrder(order, now)),
      page,
      pageSize: limit,
      total,
      serverNow: now,
    });
  }

  return res.status(200).json({
    message: messages.order.fetchedSuccessfully,
    success: true,
    count: total,
    data: orders.map((order) => visibleOrder(order, req.authUser.roles)),
    items: orders.map((order) => ({
      ...visibleOrder(order, req.authUser.roles),
      status: toPublicOrderStatus(order.status, order.expiresAt, now),
    })),
    page,
    pageSize: limit,
    total,
    serverNow: now,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};

export const getAdminOrders = async (req, res) => {
  req.targetAdminOrderContract = true;
  return getOrders(req, res);
};

// Return the checkout details and payment state without exposing other students' orders.
export const getOrderById = async (req, res, next) => {
  const order = await Order.findFirst({
    where: {
      id: req.validatedParams.orderId,
      ...(req.authUser.roles === roles.STUDENT && { studentId: req.authUser.id }),
    },
    include: orderDetailInclude,
  });
  if (!order) {
    return next(new AppError(messages.order.notExist, 404, "NOT_FOUND"));
  }

  if (req.targetAdminOrderContract) {
    return res.status(200).json(formatTargetOrder(order));
  }

  return res.status(200).json({
    message: messages.order.fetchedSuccessfully,
    success: true,
    data: visibleOrder(order, req.authUser.roles),
  });
};

export const getAdminOrderById = async (req, res, next) => {
  req.targetAdminOrderContract = true;
  return getOrderById(req, res, next);
};
