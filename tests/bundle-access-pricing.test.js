import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { hasLessonAccess } from "../src/modules/lesson/lesson-access.utils.js";
import { calculateProductPricing, publicProductPricing } from "../src/modules/product/product.utils.js";
import { visibleOrder } from "../src/modules/order/order.controller.js";
import { updateProductLessons } from "../src/modules/product/product.controller.js";

test("bundle lesson access checks track and package membership", async () => {
  const lesson = { id: "lesson", courseId: "course", status: "published", isFree: false, availableFrom: new Date("2020-01-01"), availableUntil: new Date("2100-01-01") };
  let track = "other";
  let productsQueried = false;
  const transaction = {
    user: { findUnique: async () => ({ trackId: track }) },
    course: { findUnique: async () => ({ trackId: "track" }) },
    product: { findMany: async ({ where }) => { productsQueried = true; assert.equal(where.OR[1].lessonLinks.some.lessonId, "lesson"); return [{ id: "bundle" }]; } },
    productAccess: { findFirst: async () => ({ id: "access" }) },
  };
  assert.equal(await hasLessonAccess("student", lesson, new Date(), transaction), false);
  assert.equal(productsQueried, false);
  track = "track";
  assert.equal(await hasLessonAccess("student", lesson, new Date(), transaction), true);
});

test("sold bundle lessons cannot be removed", async () => {
  const originals = [prisma.product.findUnique, prisma.teacherProfile.findFirst, prisma.course.findFirst, prisma.$transaction];
  try {
    prisma.product.findUnique = async () => ({ id: "bundle", courseId: "course", type: "package" });
    prisma.teacherProfile.findFirst = async () => ({ id: "profile" });
    prisma.course.findFirst = async () => ({ id: "course" });
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async () => [],
      product: { findUnique: async () => ({ id: "bundle", courseId: "course", type: "package", announcedLessonCount: 5, lessonLinks: [{ lessonId: "lesson" }] }) },
      lesson: { findMany: async () => [] },
      productAccess: { findFirst: async () => ({ id: "access" }) },
    });
    await assert.rejects(updateProductLessons({ authUser: { id: "teacher" }, validatedParams: { productId: "bundle" }, body: { lessonIds: [] } }, {}, (error) => { if (error) throw error; }), (error) => error.code === "PRODUCT_LESSON_LOCKED");
  } finally {
    [prisma.product.findUnique, prisma.teacherProfile.findFirst, prisma.course.findFirst, prisma.$transaction] = originals;
  }
});

test("bundle pricing counts expired linked lessons and hides financial shares", async () => {
  const originals = [prisma.lesson.count, prisma.course.findUnique, prisma.platformSettings.upsert, prisma.teacherProfile.findUnique];
  try {
    prisma.lesson.count = async ({ where }) => { assert.equal(where.productLinks.some.productId, "bundle"); assert.equal(where.isFree, false); return where.availableUntil.lte ? 3 : 2; };
    prisma.course.findUnique = async () => ({ teacherId: "teacher" });
    prisma.platformSettings.upsert = async () => ({ commissionPercentage: 20 });
    prisma.teacherProfile.findUnique = async () => null;
    const pricing = await calculateProductPricing({ id: "bundle", courseId: "course", type: "package", price: 1000, announcedLessonCount: 10, isActive: true });
    assert.equal(pricing.currentPrice, 700);
    const visible = publicProductPricing(pricing);
    assert.equal(visible.commissionPercentage, undefined);
    assert.equal(visible.platformAmount, undefined);
    assert.equal(visible.teacherAmount, undefined);
    const order = { id: "order", commissionPercentage: 20, platformAmount: 140, teacherAmount: 560 };
    assert.deepEqual(visibleOrder(order, "student"), { id: "order" });
    assert.deepEqual(visibleOrder(order, "admin"), { id: "order" });
    assert.equal(visibleOrder(order, "super_admin").platformAmount, 140);
  } finally {
    [prisma.lesson.count, prisma.course.findUnique, prisma.platformSettings.upsert, prisma.teacherProfile.findUnique] = originals;
  }
});
