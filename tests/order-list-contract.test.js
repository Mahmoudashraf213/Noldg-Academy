import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { getOrders } from "../src/modules/order/order.controller.js";

test("student order list is scoped and maps pending and completed states", async () => {
  const findMany = prisma.order.findMany;
  const count = prisma.order.count;
  try {
    prisma.order.findMany = async ({ where, take }) => {
      assert.equal(where.studentId, "student");
      assert.deepEqual(where.status.in, ["pending_payment", "pending_review"]);
      assert.equal(take, 5);
      return [{ id: "order", status: "pending_review" }];
    };
    prisma.order.count = async () => 1;
    const res = { status() { return this; }, json(body) { return body; } };
    const body = await getOrders({ authUser: { id: "student", roles: "student" }, validatedQuery: { page: 1, limit: 20, pageSize: 5, status: "awaiting_payment" } }, res);
    assert.equal(body.items[0].status, "awaiting_payment");
    assert.equal(body.pageSize, 5);
    assert.equal(body.total, 1);
  } finally {
    prisma.order.findMany = findMany;
    prisma.order.count = count;
  }
});
