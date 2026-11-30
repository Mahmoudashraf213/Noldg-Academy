import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { getUnreadCount } from "../src/modules/notification/notification.controller.js";

test("unread notification count is scoped to the authenticated user", async () => {
  const oldCount = prisma.notification.count;
  try {
    prisma.notification.count = async ({ where }) => { assert.deepEqual(where, { userId: "student", readAt: null }); return 3; };
    const res = { status() { return this; }, json(body) { return body; } };
    assert.deepEqual(await getUnreadCount({ authUser: { id: "student" } }, res), { unreadCount: 3 });
  } finally { prisma.notification.count = oldCount; }
});
