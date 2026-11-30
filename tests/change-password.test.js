import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";
import { prisma } from "../db/index.js";
import { changePassword } from "../src/modules/auth/auth.controller.js";

test("password change verifies old password and revokes sessions", async () => {
  const findUser = prisma.user.findUnique;
  const transaction = prisma.$transaction;
  let changedPassword;
  let deviceRevoked = false;
  let playbackClosed = false;
  try {
    const hash = await bcrypt.hash("Before123!", 10);
    prisma.user.findUnique = async () => ({ id: "student", password: hash });
    prisma.$transaction = async (callback) => callback({
      user: { updateMany: async ({ where, data }) => { assert.equal(where.password, hash); changedPassword = data.password; return { count: 1 }; } },
      device: { updateMany: async () => { deviceRevoked = true; } },
      playbackSession: { updateMany: async () => { playbackClosed = true; } },
      passwordReset: { deleteMany: async () => ({ count: 0 }) },
      refreshToken: { updateMany: async () => ({ count: 0 }) },
    });
    const req = { authUser: { id: "student", sessionVersion: 1 }, body: { currentPassword: "Before123!", newPassword: "After123!" } };
    const res = { status() { return this; }, json(body) { return body; } };
    await changePassword(req, res, (error) => { if (error) throw error; });
    assert.ok(await bcrypt.compare("After123!", changedPassword));
    assert.equal(deviceRevoked, true);
    assert.equal(playbackClosed, true);
    await assert.rejects(changePassword({ ...req, body: { ...req.body, currentPassword: "Wrong123!" } }, res, (error) => { if (error) throw error; }), (error) => error.code === "INVALID_CREDENTIALS");
  } finally {
    prisma.user.findUnique = findUser;
    prisma.$transaction = transaction;
  }
});
