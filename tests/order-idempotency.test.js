import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { createOrder } from "../src/modules/order/order.controller.js";
import { createOrderSchema, orderIdempotencyHeadersSchema } from "../src/modules/order/order.validation.js";

test("repeated order key replays only the same request without exposing shares", async () => {
  const oldFind = prisma.order.findUnique;
  try {
    const order = { id: "order", studentId: "student", productId: "product", referenceNumber: "ORD-1", status: "pending_review", productName: "Bundle", productType: "package", fullPrice: 100, salePrice: 80, announcedLessonCount: 10, remainingLessonCount: 8, commissionPercentage: 20, platformAmount: 16, teacherAmount: 64, payment: { method: "wallet", notes: "ref" }, teacher: { id: "teacher", name: "Teacher" } };
    prisma.order.findUnique = async () => order;
    const req = { authUser: { id: "student", roles: "student" }, validatedHeaders: { "idempotency-key": "key" }, body: { productId: "product", paymentMethod: "wallet", senderRef: "ref" } };
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
    const result = await createOrder(req, res, (error) => { if (error) throw error; });
    assert.equal(res.statusCode, 200);
    assert.equal(result.status, "awaiting_payment");
    assert.equal(result.data.commissionPercentage, undefined);
    assert.equal(result.data.platformAmount, undefined);
    await assert.rejects(createOrder({ ...req, body: { ...req.body, senderRef: "different" } }, res, (error) => { if (error) throw error; }), (error) => error.code === "IDEMPOTENCY_KEY_CONFLICT");
    assert.ok(orderIdempotencyHeadersSchema.validate({}).error);
    assert.ok(createOrderSchema.validate({ productId: "1234567890abcdef12345678" }).error);
  } finally { prisma.order.findUnique = oldFind; }
});

test("new student checkout creates the order and payment in one transaction", async () => {
  const originals = [prisma.order.findUnique, prisma.product.findFirst, prisma.lesson.findFirst, prisma.course.findUnique, prisma.platformSettings.upsert, prisma.teacherProfile.findUnique, prisma.$transaction];
  const product = { id: "product", courseId: "course", lessonId: "lesson", type: "lesson", name: "Lesson", price: 100, isActive: true, course: { teacherId: "teacher", trackId: "track", teacher: { id: "teacher", name: "Teacher", roles: "teacher", status: "active", teacherProfile: { approvalStatus: "approved" } } } };
  let savedOrder;
  let savedPayment;
  try {
    prisma.order.findUnique = async () => null;
    prisma.product.findFirst = async () => product;
    prisma.lesson.findFirst = async () => ({ id: "lesson", isFree: false });
    prisma.course.findUnique = async () => ({ teacherId: "teacher" });
    prisma.platformSettings.upsert = async () => ({ commissionPercentage: 20 });
    prisma.teacherProfile.findUnique = async () => null;
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async (strings) => strings.join("").includes("nextval") ? [{ value: 1n }] : [],
      product: { findFirst: async () => product },
      course: { findUnique: async () => ({ teacherId: "teacher" }) },
      teacherProfile: { findUnique: async () => null },
      user: { findFirst: async () => ({ id: "student", trackId: "track" }), findMany: async () => [] },
      platformSettings: { upsert: async () => ({ commissionPercentage: 20, orderExpiryHours: 48, maxOpenOrdersPerStudent: 3 }) },
      lesson: { findFirst: async ({ select }) => select.availableUntil ? { availableUntil: new Date(Date.now() + 86400000) } : { id: "lesson", isFree: false } },
      productAccess: { findUnique: async () => null },
      order: { count: async () => 0, findUnique: async () => null, findFirst: async () => null, create: async ({ data }) => { savedOrder = { id: "order", ...data }; return savedOrder; } },
      payment: { create: async ({ data }) => { savedPayment = { id: "payment", ...data }; return savedPayment; } },
    });
    const req = { authUser: { id: "student", roles: "student" }, validatedHeaders: { "idempotency-key": "key" }, body: { productId: "product", paymentMethod: "wallet", senderRef: "ref" } };
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
    const result = await createOrder(req, res, (error) => { if (error) throw error; });
    assert.equal(res.statusCode, 201);
    assert.equal(savedOrder.idempotencyKey, "key");
    assert.equal(savedOrder.status, "pending_review");
    assert.equal(savedPayment.amount, 100);
    assert.equal(savedPayment.method, "wallet");
    assert.equal(result.status, "awaiting_payment");
    assert.equal(result.data.platformAmount, undefined);
  } finally {
    [prisma.order.findUnique, prisma.product.findFirst, prisma.lesson.findFirst, prisma.course.findUnique, prisma.platformSettings.upsert, prisma.teacherProfile.findUnique, prisma.$transaction] = originals;
  }
});
