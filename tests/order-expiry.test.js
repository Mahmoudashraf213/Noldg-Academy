import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { expireOrders } from "../src/modules/order/order-expiry.utils.js";

test("expiry rejects submitted payment only when the pending order was updated", async () => {
  const originalFind = prisma.order.findMany;
  const originalTransaction = prisma.$transaction;
  const calls = [];
  try {
    prisma.order.findMany = async () => [{ id: "order", studentId: "student", teacherId: "teacher", referenceNumber: "ORD-1", productName: "Lesson" }];
    prisma.$transaction = async (callback) => callback({
      order: { updateMany: async () => ({ count: 1 }) },
      payment: { updateMany: async (args) => { calls.push(args); } },
      user: { findMany: async () => [] },
    });
    assert.equal(await expireOrders(), false);
    assert.equal(calls[0].data.status, "rejected");
    prisma.$transaction = async (callback) => callback({ order: { updateMany: async () => ({ count: 0 }) }, payment: { updateMany: async () => { throw new Error("payment must not be changed"); } } });
    await expireOrders();
  } finally {
    prisma.order.findMany = originalFind;
    prisma.$transaction = originalTransaction;
  }
});
