import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { updateUserProfile } from "../src/modules/auth/auth.controller.js";

test("changing an email requires verification and invalidates sessions", async () => {
  const oldFind = prisma.user.findUnique;
  const oldTransaction = prisma.$transaction;
  const oldEnv = { PASSWORD_RESET_SECRET: process.env.PASSWORD_RESET_SECRET, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
  let queued = false;
  let revoked = false;
  try {
    process.env.PASSWORD_RESET_SECRET = "email-change-test-secret-".repeat(3);
    process.env.RESEND_API_KEY = "test-key";
    process.env.EMAIL_FROM = "sender@example.com";
    prisma.user.findUnique = async ({ where }) => where.id ? { id: "student", email: "old@example.com", roles: "student" } : null;
    prisma.$transaction = async (callback) => callback({
      user: { update: async ({ data }) => ({ id: "student", email: data.email, isVerified: data.isVerified }) },
      emailOtp: { upsert: async () => { queued = true; } },
      device: { updateMany: async () => { revoked = true; } },
      playbackSession: { updateMany: async () => ({ count: 0 }) },
      refreshToken: { updateMany: async () => ({ count: 0 }) },
      passwordReset: { deleteMany: async () => ({ count: 0 }) },
    });
    const req = { authUser: { id: "student" }, body: { email: "new@example.com" } };
    const res = { status() { return this; }, json(body) { return body; } };
    const result = await updateUserProfile(req, res, (error) => { if (error) throw error; });
    assert.equal(result.data.isVerified, false);
    assert.equal(result.emailVerificationRequired, true);
    assert.equal(queued, true);
    assert.equal(revoked, true);
  } finally {
    prisma.user.findUnique = oldFind;
    prisma.$transaction = oldTransaction;
    for (const [key, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
