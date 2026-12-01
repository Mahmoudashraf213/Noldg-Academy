import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { register } from "../src/modules/auth/auth.controller.js";

test("temporary registration bypass creates a verified student without email delivery", async () => {
  const previous = process.env.SKIP_EMAIL_VERIFICATION;
  const originalUser = prisma.user.findFirst;
  const originalTrack = prisma.studyTrack.findFirst;
  const originalTransaction = prisma.$transaction;
  try {
    process.env.SKIP_EMAIL_VERIFICATION = "true";
    prisma.user.findFirst = async () => null;
    prisma.studyTrack.findFirst = async () => ({ id: "1234567890abcdef12345678" });
    prisma.$transaction = async (callback) => callback({ user: { create: async ({ data }) => ({ id: "student", ...data }), findMany: async () => [] } });
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
    const result = await register({ body: { name: "Student", email: "student@example.com", phone: "01012345678", password: "Before123!", trackId: "1234567890abcdef12345678" } }, res, (error) => { if (error) throw error; });
    assert.equal(res.statusCode, 201);
    assert.equal(result.data.isVerified, true);
    assert.equal(result.emailVerificationRequired, false);
  } finally {
    if (previous === undefined) delete process.env.SKIP_EMAIL_VERIFICATION; else process.env.SKIP_EMAIL_VERIFICATION = previous;
    prisma.user.findFirst = originalUser;
    prisma.studyTrack.findFirst = originalTrack;
    prisma.$transaction = originalTransaction;
  }
});
