import test from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createHash } from "node:crypto";
import { prisma } from "../db/index.js";
import axios from "axios";
import { createEmailOtp, deliverEmailOtp } from "../src/modules/auth/email-otp.utils.js";
import { verifyEmail, resendEmailOtp } from "../src/modules/auth/email-otp.controller.js";

test("email verification hashes codes, limits attempts and verifies only a delivered code", async () => {
  const oldTransaction = prisma.$transaction;
  const oldEnv = { PASSWORD_RESET_SECRET: process.env.PASSWORD_RESET_SECRET, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
  try {
    process.env.PASSWORD_RESET_SECRET = "verification-test-secret-".repeat(3);
    process.env.RESEND_API_KEY = "test-key";
    process.env.EMAIL_FROM = "test@example.com";
    const user = { id: "student", email: "student@example.com", isVerified: false, status: "active" };
    let challenge;
    const storage = { emailOtp: { upsert: async ({ create }) => { challenge = { ...create }; return challenge; } } };
    await createEmailOtp(user, storage);
    const encrypted = Buffer.from(challenge.encryptedCode, "base64");
    const key = createHash("sha256").update(`email-otp:${process.env.PASSWORD_RESET_SECRET}`).digest();
    const decipher = createDecipheriv("aes-256-gcm", key, encrypted.subarray(0, 12));
    decipher.setAuthTag(encrypted.subarray(12, 28));
    const code = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString("utf8");
    assert.match(code, /^\d{6}$/);
    assert.notEqual(challenge.codeHash, code);
    challenge.delivered = true;
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async () => [{ id: user.id, now: new Date() }],
      user: { findUnique: async () => user, update: async ({ data }) => Object.assign(user, data) },
      emailOtp: { findUnique: async () => challenge, update: async () => { challenge.attempts++; }, delete: async () => { challenge = null; } },
    });
    const res = { status() { return this; }, json(body) { return body; } };
    const next = (error) => { if (error) throw error; };
    const wrong = code === "000000" ? "000001" : "000000";
    await assert.rejects(verifyEmail({ body: { email: user.email, code: wrong } }, res, next), (error) => error.code === "OTP_INVALID");
    assert.equal(challenge.attempts, 1);
    await verifyEmail({ body: { email: user.email, code } }, res, next);
    assert.equal(user.isVerified, true);
    assert.equal(challenge, null);
  } finally {
    prisma.$transaction = oldTransaction;
    for (const [key, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("verification email delivery uses Resend and clears encrypted code", async () => {
  const oldTransaction = prisma.$transaction;
  const oldPost = axios.post;
  const oldEnv = { PASSWORD_RESET_SECRET: process.env.PASSWORD_RESET_SECRET, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
  try {
    process.env.PASSWORD_RESET_SECRET = "verification-test-secret-".repeat(3);
    process.env.RESEND_API_KEY = "test-key";
    process.env.EMAIL_FROM = "sender@example.com";
    const user = { id: "student", email: "student@example.com", isVerified: false };
    let challenge;
    await createEmailOtp(user, { emailOtp: { upsert: async ({ create }) => { challenge = create; } } });
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async () => [{ userId: user.id }],
      emailOtp: { findUnique: async () => challenge, update: async ({ data }) => Object.assign(challenge, data) },
      user: { findUnique: async () => user },
    });
    axios.post = async (url, body) => { assert.equal(url, "https://api.resend.com/emails"); assert.deepEqual(body.to, [user.email]); assert.match(body.html, /\d{6}/); };
    assert.equal(await deliverEmailOtp(), true);
    assert.equal(challenge.delivered, true);
    assert.equal(challenge.encryptedCode, null);
  } finally {
    prisma.$transaction = oldTransaction;
    axios.post = oldPost;
    for (const [key, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("resend returns the same response for unknown addresses", async () => {
  const oldTransaction = prisma.$transaction;
  try {
    prisma.$transaction = async (callback) => callback({ $queryRaw: async () => [] });
    const res = { status() { return this; }, json(body) { return body; } };
    assert.deepEqual(await resendEmailOtp({ body: { email: "missing@example.com" } }, res), { success: true });
  } finally { prisma.$transaction = oldTransaction; }
});
