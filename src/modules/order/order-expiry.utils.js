import { prisma } from "../../../db/index.js";
import { orderStatuses, paymentStatuses } from "../../utils/constant/enum.js";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";

export const expireOrders = async () => {
  const now = new Date();
  const orders = await prisma.order.findMany({
    where: { status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] }, expiresAt: { lte: now } },
    orderBy: { expiresAt: "asc" }, take: 100,
  });
  for (const order of orders) {
    await prisma.$transaction(async (transaction) => {
      const changed = await transaction.order.updateMany({ where: { id: order.id, status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] }, expiresAt: { lte: now } }, data: { status: orderStatuses.EXPIRED } });
      if (!changed.count) return;
      await transaction.payment.updateMany({ where: { orderId: order.id, status: paymentStatuses.SUBMITTED }, data: { status: paymentStatuses.REJECTED } });
      await fanoutNotification({ userIds: [order.studentId, order.teacherId], managerRoles: notificationManagers, type: "order_expired", title: "Purchase expired", body: `Order ${order.referenceNumber}: ${order.productName}`, entityId: order.id, eventKey: `order_expired:${order.id}` }, transaction);
    });
  }
  return orders.length === 100;
};

export const startOrderExpiry = () => {
  const run = () => expireOrders().catch((error) => console.error("Order expiry failed", error.message));
  run();
  const interval = setInterval(run, 60000);
  interval.unref();
};
