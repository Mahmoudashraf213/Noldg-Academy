import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { reviewTeacherApplication } from "../src/modules/teacher/teacher.controller.js";
import { reviewTeacherApplicationSchema } from "../src/modules/teacher/teacher.validation.js";

test("teacher review records rejection and rejects repeated decisions", async () => {
  assert.ok(reviewTeacherApplicationSchema.validate({ status: "rejected" }).error);
  assert.equal(reviewTeacherApplicationSchema.validate({ status: "rejected", reason: "Incomplete information" }).error, undefined);
  const originalFind = prisma.teacherProfile.findUnique;
  const originalTransaction = prisma.$transaction;
  let application = { id: "application", userId: "teacher", approvalStatus: "pending", statusHistory: [], offerings: [] };
  let audit;
  try {
    prisma.teacherProfile.findUnique = async () => application;
    prisma.$transaction = async (callback) => callback({
      teacherProfile: {
        updateMany: async ({ data }) => { application = { ...application, ...data, updatedAt: new Date() }; return { count: 1 }; },
        findUnique: async () => application,
      },
      user: { findMany: async () => [] },
      notification: { createMany: async () => ({ count: 0 }) },
      notificationFanout: { upsert: async () => ({}) },
      auditLog: { create: async ({ data }) => { audit = data; return data; } },
    });
    const req = { validatedParams: { applicationId: "application" }, authUser: { id: "admin" }, body: { status: "rejected", reason: "Incomplete information" } };
    const res = { status() { return this; }, json(body) { return body; } };
    const next = (error) => { if (error) throw error; };
    await reviewTeacherApplication(req, res, next);
    assert.equal(application.rejectionReason, "Incomplete information");
    assert.equal(application.statusHistory[0].reviewedBy, "admin");
    assert.equal(audit.action, "teacher_application_reviewed");
    assert.equal(audit.details.reason, "Incomplete information");
    await assert.rejects(reviewTeacherApplication(req, res, next), (error) => error.code === "ALREADY_REVIEWED");
  } finally {
    prisma.teacherProfile.findUnique = originalFind;
    prisma.$transaction = originalTransaction;
  }
});
