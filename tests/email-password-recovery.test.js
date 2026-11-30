import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";
import axios from "axios";
import { prisma } from "../db/index.js";
import { forgotPassword, resetPassword } from "../src/modules/auth/password-reset.controller.js";
import { deliverPasswordResetCode } from "../src/modules/auth/password-reset.utils.js";

test("email password recovery sends a code and revokes active sessions", async () => {
  const originalTransaction = prisma.$transaction;
  const originalPost = axios.post;
  const previous = { PASSWORD_RESET_SECRET: process.env.PASSWORD_RESET_SECRET, PASSWORD_RESET_CHANNEL: process.env.PASSWORD_RESET_CHANNEL, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
  let challenge;
  let sentCode;
  let revoked = false;
  const user = { id: "student", email: "student@example.com", phone: "01012345678", status: "active", roles: "student", sessionVersion: 1 };
  try {
    process.env.PASSWORD_RESET_SECRET = "email-recovery-secret-".repeat(3);
    delete process.env.PASSWORD_RESET_CHANNEL;
    process.env.RESEND_API_KEY = "test-key";
    process.env.EMAIL_FROM = "sender@example.com";
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async (parts) => parts[0].includes('FROM "password_resets"') ? [{ userId: user.id }] : [{ id: user.id, now: new Date() }],
      user: { findFirst: async () => user, findUnique: async () => user, update: async ({ data }) => { user.password = data.password; user.sessionVersion++; } },
      passwordReset: {
        findUnique: async () => challenge,
        upsert: async ({ create }) => { challenge = { ...create }; },
        update: async ({ data }) => Object.assign(challenge, data),
        delete: async () => { challenge = null; },
      },
      device: { updateMany: async () => { revoked = true; } },
      playbackSession: { updateMany: async () => ({ count: 0 }) },
    });
    axios.post = async (url, body) => { assert.equal(url, "https://api.resend.com/emails"); sentCode = body.html.match(/\d{6}/)[0]; };
    const res = { status() { return this; }, json(body) { return body; } };
    await forgotPassword({ body: { email: user.email } }, res);
    assert.equal(challenge.deliveryChannel, "email");
    assert.equal(await deliverPasswordResetCode(), true);
    assert.equal(challenge.delivered, true);
    await resetPassword({ body: { email: user.email, code: sentCode, password: "After123!" } }, res, (error) => { if (error) throw error; });
    assert.equal(revoked, true);
    assert.equal(challenge, null);
    assert.ok(await bcrypt.compare("After123!", user.password));
  } finally {
    prisma.$transaction = originalTransaction;
    axios.post = originalPost;
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
