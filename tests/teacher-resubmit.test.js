import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { applyAsTeacher } from "../src/modules/teacher/teacher.controller.js";
import { resubmitTeacherApplicationSchema } from "../src/modules/teacher/teacher.validation.js";

test("rejected teacher can resubmit contact details without losing review history", async () => {
  const trackId = "1234567890abcdef12345678";
  const subjectId = "1234567890abcdef12345679";
  const body = { name: "Teacher", phone: "01012345678", bio: "Bio", offerings: [{ trackId, subjectId }] };
  assert.equal(resubmitTeacherApplicationSchema.validate(body).error, undefined);
  const originals = [prisma.trackSubject.findMany, prisma.teacherProfile.findUnique, prisma.user.findFirst, prisma.$transaction];
  const history = [{ status: "rejected", reason: "old reason" }];
  let savedUser;
  try {
    prisma.trackSubject.findMany = async () => [{ trackId, subjectId }];
    prisma.teacherProfile.findUnique = async () => ({ id: "application", userId: "teacher", approvalStatus: "rejected", statusHistory: history });
    prisma.user.findFirst = async () => null;
    prisma.$transaction = async (callback) => callback({
      teacherProfile: {
        updateMany: async () => ({ count: 1 }),
        update: async ({ data }) => ({ id: "application", userId: "teacher", statusHistory: history, updatedAt: new Date(), ...data, offerings: body.offerings }),
      },
      user: { update: async ({ data }) => { savedUser = data; }, findMany: async () => [] },
      course: { upsert: async () => ({}) },
      notificationFanout: { upsert: async () => ({}) },
    });
    const res = { status() { return this; }, json(value) { return value; } };
    const result = await applyAsTeacher({ authUser: { id: "teacher", roles: "teacher", name: "Teacher", phone: "01099999999" }, body }, res, (error) => { if (error) throw error; });
    assert.equal(savedUser.phone, body.phone);
    assert.equal(result.data.statusHistory.length, 2);
    assert.deepEqual(result.data.statusHistory[0], history[0]);
    assert.equal(result.data.statusHistory[1].status, "pending");
    assert.ok(result.data.statusHistory[1].occurredAt);
    assert.equal(result.data.approvalStatus, "pending");
  } finally {
    [prisma.trackSubject.findMany, prisma.teacherProfile.findUnique, prisma.user.findFirst, prisma.$transaction] = originals;
  }
});
