import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { getAuditLogs } from "../src/modules/audit/audit.controller.js";
import { isAuthorized } from "../src/middleware/autheraization.js";
import { roles } from "../src/utils/constant/enum.js";

test("audit log reading is restricted and supports paginated filters", async () => {
  const next = (error) => { if (error) throw error; };
  assert.throws(() => isAuthorized([roles.SUPER_ADMIN])({ authUser: { roles: roles.ADMIN } }, {}, next), (error) => error.statusCode === 403);
  const oldFind = prisma.auditLog.findMany;
  const oldCount = prisma.auditLog.count;
  try {
    prisma.auditLog.findMany = async ({ where, skip, take }) => { assert.equal(where.action, "order_reviewed"); assert.equal(skip, 5); assert.equal(take, 5); return [{ action: where.action }]; };
    prisma.auditLog.count = async () => 6;
    const res = { status() { return this; }, json(body) { return body; } };
    const body = await getAuditLogs({ validatedQuery: { page: 2, pageSize: 5, action: "order_reviewed" } }, res);
    assert.equal(body.total, 6);
    assert.equal(body.items[0].action, "order_reviewed");
  } finally {
    prisma.auditLog.findMany = oldFind;
    prisma.auditLog.count = oldCount;
  }
});
