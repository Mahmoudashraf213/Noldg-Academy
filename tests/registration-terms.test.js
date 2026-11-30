import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { registerStudentSchema } from "../src/modules/auth/auth.validation.js";
import { register } from "../src/modules/auth/auth.controller.js";

process.env.PASSWORD_RESET_SECRET = "unit-test-secret-".repeat(4);
process.env.RESEND_API_KEY = "test-key";
process.env.EMAIL_FROM = "test@example.com";

test("student registration requires and stores parent phone and terms acceptance", async () => {
  const body = { name: "Student", email: "student@example.com", phone: "01012345678", password: "Before123!", trackId: "1234567890abcdef12345678", parentPhone: "01012345679", acceptTerms: true };
  assert.equal(registerStudentSchema.validate(body).error, undefined);
  assert.ok(registerStudentSchema.validate({ ...body, acceptTerms: false }).error);
  const { parentPhone, ...missingParent } = body;
  assert.ok(registerStudentSchema.validate(missingParent).error);
  const findUser = prisma.user.findFirst;
  const findTrack = prisma.studyTrack.findFirst;
  const transaction = prisma.$transaction;
  try {
    prisma.user.findFirst = async () => null;
    prisma.studyTrack.findFirst = async () => ({ id: body.trackId });
    prisma.$transaction = async (callback) => callback({ user: { create: async ({ data }) => ({ id: "student", ...data }), findMany: async () => [] }, emailOtp: { upsert: async () => ({}) } });
    const res = { status() { return this; }, json(value) { return value; } };
    const result = await register({ body }, res, (error) => { if (error) throw error; });
    assert.equal(result.data.parentPhone, parentPhone);
    assert.ok(result.data.termsAcceptedAt instanceof Date);
  } finally {
    prisma.user.findFirst = findUser;
    prisma.studyTrack.findFirst = findTrack;
    prisma.$transaction = transaction;
  }
});
