import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { register } from "../src/modules/auth/auth.controller.js";
import { loginSchema } from "../src/modules/auth/auth.validation.js";

process.env.PASSWORD_RESET_SECRET = "unit-test-secret-".repeat(4);
process.env.RESEND_API_KEY = "test-key";
process.env.EMAIL_FROM = "test@example.com";

test("login requires email rather than a potentially shared name", () => {
  assert.ok(loginSchema.validate({ name: "Same Name", password: "Before123!" }).error);
  assert.equal(loginSchema.validate({ email: "student@example.com", password: "Before123!" }).error, undefined);
});

test("registration checks email without rejecting a shared name", async () => {
  const originalUser = prisma.user.findFirst;
  const originalTrack = prisma.studyTrack.findFirst;
  const originalTransaction = prisma.$transaction;
  try {
    prisma.user.findFirst = async ({ where }) => { assert.deepEqual(where, { email: "student@example.com" }); return null; };
    prisma.studyTrack.findFirst = async () => ({ id: "track" });
    prisma.$transaction = async (callback) => callback({ user: { create: async ({ data }) => ({ id: "student", ...data }), findMany: async () => [] }, emailOtp: { upsert: async () => ({}) } });
    const res = { status() { return this; }, json(body) { return body; } };
    const result = await register({ body: { name: "Same Name", email: "student@example.com", phone: "01012345678", password: "Before123!", trackId: "track" } }, res, (error) => { if (error) throw error; });
    assert.equal(result.data.name, "Same Name");
  } finally {
    prisma.user.findFirst = originalUser;
    prisma.studyTrack.findFirst = originalTrack;
    prisma.$transaction = originalTransaction;
  }
});
