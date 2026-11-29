import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { login, register } from "../src/modules/auth/auth.controller.js";

test("duplicate names do not identify an arbitrary account at login", async () => {
  const original = prisma.user.findMany;
  try {
    prisma.user.findMany = async ({ where, take }) => { assert.equal(where.name, "Same Name"); assert.equal(take, 2); return [{ id: "one" }, { id: "two" }]; };
    await assert.rejects(login({ body: { name: "Same Name", password: "Before123!" }, ip: "127.0.0.1", get: () => "test" }, {}, (error) => { if (error) throw error; }), (error) => error.code === "INVALID_CREDENTIALS");
  } finally { prisma.user.findMany = original; }
});

test("registration checks email without rejecting a shared name", async () => {
  const originalUser = prisma.user.findFirst;
  const originalTrack = prisma.studyTrack.findFirst;
  const originalTransaction = prisma.$transaction;
  try {
    prisma.user.findFirst = async ({ where }) => { assert.deepEqual(where, { email: "student@example.com" }); return null; };
    prisma.studyTrack.findFirst = async () => ({ id: "track" });
    prisma.$transaction = async (callback) => callback({ user: { create: async ({ data }) => ({ id: "student", ...data }), findMany: async () => [] } });
    const res = { status() { return this; }, json(body) { return body; } };
    const result = await register({ body: { name: "Same Name", email: "student@example.com", phone: "01012345678", password: "Before123!", trackId: "track" } }, res, (error) => { if (error) throw error; });
    assert.equal(result.data.name, "Same Name");
  } finally {
    prisma.user.findFirst = originalUser;
    prisma.studyTrack.findFirst = originalTrack;
    prisma.$transaction = originalTransaction;
  }
});
