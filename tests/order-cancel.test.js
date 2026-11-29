import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { cancelOrder } from "../src/modules/order/order.controller.js";

test("students can cancel their own unpaid orders only", async () => {
  const originalFindFirst = prisma.order.findFirst;
  const originalFindUnique = prisma.order.findUnique;
  const originalUpdate = prisma.order.updateMany;
  const originalTransaction = prisma.$transaction;
  let order = { id: "order", studentId: "student", status: "pending_payment" };
  const response = () => ({ status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return body; } });
  const next = (error) => { if (error) throw error; };
  try {
    prisma.order.findFirst = async ({ where }) => where.id === order.id && where.studentId === order.studentId ? order : null;
    prisma.order.findUnique = async () => order;
    prisma.order.updateMany = async ({ where, data }) => {
      if (!where.status.in.includes(order.status)) return { count: 0 };
      order = { ...order, ...data };
      return { count: 1 };
    };
    prisma.$transaction = async (callback) => callback({ order: { updateMany: prisma.order.updateMany }, payment: { updateMany: async () => ({ count: 1 }) } });
    const req = { authUser: { id: "student" }, validatedParams: { orderId: "order" } };
    const res = response();
    await cancelOrder(req, res, next);
    assert.equal(res.body.data.status, "cancelled");
    await assert.rejects(cancelOrder(req, response(), next), (error) => error.code === "ORDER_NOT_CANCELLABLE");
    order.status = "approved";
    await assert.rejects(cancelOrder(req, response(), next), (error) => error.code === "ORDER_NOT_CANCELLABLE");
    await assert.rejects(cancelOrder({ ...req, authUser: { id: "other" } }, response(), next), (error) => error.statusCode === 404);
  } finally {
    prisma.order.findFirst = originalFindFirst;
    prisma.order.findUnique = originalFindUnique;
    prisma.order.updateMany = originalUpdate;
    prisma.$transaction = originalTransaction;
  }
});
