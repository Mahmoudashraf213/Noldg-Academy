import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { register } from "../src/modules/auth/auth.controller.js";
import { loginSchema } from "../src/modules/auth/auth.validation.js";

test("login requires a phone number rather than a potentially shared name or email", () => {
  assert.ok(loginSchema.validate({ name: "Same Name", password: "Before123!" }).error);
  assert.ok(loginSchema.validate({ email: "student@example.com", password: "Before123!" }).error);
  assert.equal(loginSchema.validate({ phone: "01012345678", password: "Before123!" }).error, undefined);
});

test("registration checks unique phone without rejecting a shared name", async () => {
  const originalUser = prisma.user.findFirst;
  const originalTrack = prisma.studyTrack.findFirst;
  const originalTransaction = prisma.$transaction;
  try {
    prisma.user.findFirst = async ({ where }) => { assert.deepEqual(where, { phone: "01012345678" }); return null; };
    prisma.studyTrack.findFirst = async () => ({ id: "track" });
    prisma.$transaction = async (callback) => callback({ user: { create: async ({ data }) => ({ id: "student", ...data }), findMany: async () => [] } });
    const res = { status() { return this; }, json(body) { return body; } };
    const result = await register({ body: { name: "Same Name", phone: "+201012345678", password: "Before123!", trackId: "track" } }, res, (error) => { if (error) throw error; });
    assert.equal(result.data.name, "Same Name");
    assert.equal(result.data.phone, "01012345678");
    assert.equal(result.emailVerificationRequired, false);
  } finally {
    prisma.user.findFirst = originalUser;
    prisma.studyTrack.findFirst = originalTrack;
    prisma.$transaction = originalTransaction;
  }
});
