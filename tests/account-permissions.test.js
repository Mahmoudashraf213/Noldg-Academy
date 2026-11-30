import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { getUserById, updateUserStatus } from "../src/modules/user/user.controller.js";

test("admins cannot inspect or suspend privileged accounts", async () => {
  const oldFind = prisma.user.findUnique;
  try {
    for (const role of ["admin", "super_admin"]) {
      prisma.user.findUnique = async () => ({ id: "target", roles: role, status: "active" });
      const req = { authUser: { id: "admin", roles: "admin" }, validatedParams: { userId: "target" }, body: { status: "suspended" } };
      const next = (error) => { if (error) throw error; };
      await assert.rejects(getUserById(req, {}, next), (error) => error.statusCode === 403);
      await assert.rejects(updateUserStatus(req, {}, next), (error) => error.statusCode === 403);
    }
  } finally { prisma.user.findUnique = oldFind; }
});
