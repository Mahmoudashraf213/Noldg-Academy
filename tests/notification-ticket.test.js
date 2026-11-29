import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { isAuthenticated } from "../src/middleware/authentication.js";
import { createStreamTicket } from "../src/modules/notification/notification.controller.js";
import { generateToken, verifyToken } from "../src/utils/token.js";

test("notification tickets are short lived, scoped and revoked with the session", async () => {
  const previousSecret = process.env.SECRET_KEY;
  const originalUser = prisma.user.findFirst;
  const originalDevice = prisma.device.findFirst;
  const user = { id: "student", isVerified: true, status: "active", sessionVersion: 2, activeDeviceId: "device", activeSessionExpiresAt: new Date(Date.now() + 60000) };
  try {
    process.env.SECRET_KEY = "notification-ticket-test-secret";
    prisma.user.findFirst = async () => ({ ...user });
    prisma.device.findFirst = async () => ({ id: "device" });
    const res = { setHeader() {}, status() { return this; }, json(body) { return body; } };
    const { ticket, expiresInSeconds } = await createStreamTicket({ authUser: user }, res);
    const payload = verifyToken(ticket);
    assert.equal(expiresInSeconds, 30);
    assert.equal(payload.exp - payload.iat, 30);
    const req = { headers: {}, query: { ticket } };
    const next = (error) => { if (error) throw error; };
    await isAuthenticated({ streamTicket: true })(req, {}, next);
    assert.equal(req.authUser.id, user.id);
    await assert.rejects(isAuthenticated()({ headers: { token: ticket } }, {}, next), (error) => error.statusCode === 401);
    const expired = generateToken({ payload: { tokenType: "notification_stream", _id: user.id, sessionVersion: user.sessionVersion, deviceId: "device" }, expiresIn: -1 });
    await assert.rejects(isAuthenticated({ streamTicket: true })({ headers: {}, query: { ticket: expired } }, {}, next), (error) => error.statusCode === 401);
    user.sessionVersion++;
    await assert.rejects(isAuthenticated({ streamTicket: true })(req, {}, next), (error) => error.statusCode === 401);
  } finally {
    prisma.user.findFirst = originalUser;
    prisma.device.findFirst = originalDevice;
    if (previousSecret === undefined) delete process.env.SECRET_KEY; else process.env.SECRET_KEY = previousSecret;
  }
});
