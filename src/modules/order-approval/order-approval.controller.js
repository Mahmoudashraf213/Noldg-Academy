import { OrderNotification, prisma } from "../../../db/index.js";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { orderStatuses, paymentStatuses, roles, teacherApprovalStatuses, userStatuses } from "../../utils/constant/enum.js";
import { calculateProductPricing } from "../product/product.utils.js";
import { grantProductAccess } from "../lesson/lesson-access.utils.js";
import { recordOrderSale } from "../ledger/ledger.utils.js";
import { formatTargetOrder, visibleOrder } from "../order/order.controller.js";

// Finalize a paid order once and grant access in the same database transaction.
export const reviewOrder = async (req, res) => {
  const { status, reason } = req.body;
  const order = await prisma.$transaction(async (transaction) => {
    const order = await transaction.order.findUnique({
      where: { id: req.validatedParams.orderId },
      include: { payment: true },
    });
    if (!order) {
      throw new AppError(messages.order.notExist, 404, "NOT_FOUND");
    }
    if ([orderStatuses.APPROVED, orderStatuses.REJECTED, orderStatuses.CANCELLED].includes(order.status)) {
      throw new AppError(messages.order.alreadyReviewed, 409, "ORDER_ALREADY_PROCESSED");
    }
    if (order.status === orderStatuses.EXPIRED || (order.expiresAt && order.expiresAt <= new Date())) {
      throw new AppError(messages.order.paymentRequired, 409, "ORDER_EXPIRED");
    }
    await transaction.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${order.productId} FOR UPDATE`;
    if (order.status !== orderStatuses.PENDING_REVIEW || order.payment?.status !== paymentStatuses.SUBMITTED) {
      throw new AppError(messages.order.paymentRequired, 409, "PAYMENT_REQUIRED");
    }

    if (status === orderStatuses.APPROVED) {
      const product = await transaction.product.findFirst({ where: { id: order.productId, isActive: true }, include: { course: { select: { teacher: { select: { roles: true, status: true, teacherProfile: { select: { approvalStatus: true } } } } } } } });
      if (!product || product.course.teacher.roles !== roles.TEACHER || product.course.teacher.status !== userStatuses.ACTIVE || product.course.teacher.teacherProfile?.approvalStatus !== teacherApprovalStatuses.APPROVED || !(await calculateProductPricing(product, new Date(), transaction)).isPurchasable) {
        throw new AppError(messages.order.notPurchasable, 409, "PRODUCT_NOT_PURCHASABLE");
      }
      if (order.payment.amount !== order.salePrice) {
        throw new AppError(messages.ledger.paymentMismatch, 409, "PAYMENT_MISMATCH");
      }
      const receivedBy = req.body.receivedBy || req.authUser.id;
      if (req.authUser.roles !== roles.SUPER_ADMIN && receivedBy !== req.authUser.id) {
        throw new AppError(messages.user.unauthorized, 403, "FORBIDDEN");
      }
      const receiver = await transaction.user.findFirst({
        where: {
          id: receivedBy,
          roles: { in: [roles.ADMIN, roles.SUPER_ADMIN] },
          status: userStatuses.ACTIVE,
        },
        select: { id: true },
      });
      if (!receiver) {
        throw new AppError(messages.ledger.receiverNotFound, 404, "NOT_FOUND");
      }
      const student = await transaction.user.findFirst({
        where: { id: order.studentId, roles: roles.STUDENT, status: userStatuses.ACTIVE },
        select: { id: true },
      });
      if (!student) {
        throw new AppError(messages.order.studentNotActive, 409, "STUDENT_NOT_ACTIVE");
      }
    }

    const review = await transaction.order.updateMany({
      where: { id: order.id, status: orderStatuses.PENDING_REVIEW, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      data: { status },
    });
    if (!review.count) {
      throw new AppError(messages.order.alreadyReviewed, 409, "ORDER_ALREADY_PROCESSED");
    }

    const paymentUpdate = await transaction.payment.updateMany({
      where: { orderId: order.id, status: paymentStatuses.SUBMITTED },
      data: {
        status: status === orderStatuses.APPROVED
          ? paymentStatuses.CONFIRMED
          : paymentStatuses.REJECTED,
      },
    });
    if (!paymentUpdate.count) {
      throw new AppError(messages.order.paymentRequired, 409, "PAYMENT_REQUIRED");
    }

    const reviewedAt = new Date();
    await transaction.orderApproval.create({
      data: { orderId: order.id, reviewedBy: req.authUser.id, status, reason: reason || "", reviewedAt },
    });
    await transaction.auditLog.create({
      data: {
        actorId: req.authUser.id,
        action: "order_reviewed",
        entityType: "order",
        entityId: order.id,
        details: { status, reason: reason || "" },
      },
    });
    if (status === orderStatuses.APPROVED) {
      await recordOrderSale(order, {
        receivedBy: req.body.receivedBy || req.authUser.id,
        recordedBy: req.authUser.id,
        occurredAt: reviewedAt,
      }, transaction);
      await grantProductAccess({
        studentId: order.studentId,
        productId: order.productId,
        confirmedBy: req.authUser.id,
      }, transaction);
    }
    await transaction.orderNotification.updateMany({
      where: { orderId: order.id },
      data: { readAt: reviewedAt },
    });

    await fanoutNotification({
      userIds: [order.studentId, order.teacherId], managerRoles: notificationManagers,
      type: status === orderStatuses.APPROVED ? "order_completed" : "order_rejected", title: `Purchase ${status}`,
      body: `Order ${order.referenceNumber}: ${order.productName}${status === orderStatuses.REJECTED ? `. ${reason}` : ""}`,
      entityId: order.id, eventKey: `order_reviewed:${order.id}`, data: { orderId: order.id, orderNumber: order.referenceNumber, productName: order.productName, ...(status === orderStatuses.REJECTED && { reason }) },
    }, transaction);
    return transaction.order.findUnique({
      where: { id: order.id },
      include: {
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
      },
    });
  });

  if (req.targetAdminOrderContract) {
    return res.status(200).json(formatTargetOrder(order));
  }

  return res.status(200).json({
    message: status === orderStatuses.APPROVED ? messages.order.approved : messages.order.rejected,
    success: true,
    data: visibleOrder(order, req.authUser.roles),
  });
};

export const approveAdminOrder = async (req, res) => {
  req.body = { ...(req.body || {}), status: orderStatuses.APPROVED };
  req.targetAdminOrderContract = true;
  return reviewOrder(req, res);
};

export const rejectAdminOrder = async (req, res) => {
  req.body = { ...(req.body || {}), status: orderStatuses.REJECTED };
  req.targetAdminOrderContract = true;
  return reviewOrder(req, res);
};

// List notifications addressed to the authenticated account manager only.
export const getOrderNotifications = async (req, res) => {
  const { page, limit, unread } = req.validatedQuery;
  const where = {
    userId: req.authUser.id,
    ...(unread !== undefined && { readAt: unread ? null : { not: null } }),
  };
  const [notifications, total] = await Promise.all([
    OrderNotification.findMany({
      where,
      include: {
        order: {
          select: {
            id: true,
            referenceNumber: true,
            productName: true,
            studentId: true,
            status: true,
            salePrice: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    OrderNotification.count({ where }),
  ]);

  return res.status(200).json({
    message: messages.order.notificationsFetched,
    success: true,
    count: total,
    data: notifications,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};

// Mark a notification read without changing its order or another manager's inbox.
export const markOrderNotificationRead = async (req, res, next) => {
  const notification = await OrderNotification.updateMany({
    where: { id: req.validatedParams.notificationId, userId: req.authUser.id },
    data: { readAt: new Date() },
  });
  if (!notification.count) {
    return next(new AppError(messages.order.notificationNotFound, 404));
  }

  return res.status(200).json({
    message: messages.order.notificationRead,
    success: true,
  });
};
