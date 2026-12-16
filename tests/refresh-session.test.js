import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../db/index.js";
import { refreshSession } from "../src/modules/auth/auth.controller.js";

test("refresh rotates the token, rejects reuse and revokes the active session", async () => {
  const oldTransaction = prisma.$transaction;
  const oldSecret = process.env.SECRET_KEY;
  const first = randomBytes(32).toString("base64url");
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const user = { id: "student", email: "student@example.com", isVerified: true, status: "active", sessionVersion: 1, activeDeviceId: "device" };
  const tokens = [{ id: "one", tokenHash: hash(first), familyId: "family", userId: user.id, deviceId: "device", sessionVersion: 1, expiresAt: new Date(Date.now() + 600000), usedAt: null, revokedAt: null }];
  let deviceClosed = false;
  try {
    process.env.SECRET_KEY = "refresh-session-test-secret-32-bytes";
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async () => [],
      refreshToken: {
        findUnique: async ({ where }) => tokens.find((row) => row.tokenHash === where.tokenHash),
        update: async ({ where, data }) => Object.assign(tokens.find((row) => row.id === where.id), data),
        updateMany: async ({ where, data }) => { for (const row of tokens.filter((item) => item.familyId === where.familyId && !item.revokedAt)) Object.assign(row, data); return { count: tokens.length }; },
        create: async ({ data }) => { const row = { id: `token-${tokens.length}`, usedAt: null, revokedAt: null, ...data }; tokens.push(row); return row; },
      },
      user: {
        findUnique: async () => ({ ...user }),
        update: async ({ data }) => Object.assign(user, data),
        updateMany: async ({ where }) => { if (where.sessionVersion !== user.sessionVersion) return { count: 0 }; user.sessionVersion++; user.activeDeviceId = null; return { count: 1 }; },
      },
      device: { findFirst: async () => ({ id: "device" }), updateMany: async () => { deviceClosed = true; return { count: 1 }; } },
      playbackSession: { updateMany: async () => ({ count: 0 }) },
    });
    const req = (token) => ({ headers: {}, body: { refreshToken: token }, get: (header) => header === "x-client" ? "native" : undefined });
    const res = { status() { return this; }, json(body) { return body; }, cookie() {}, clearCookie() {} };
    const next = (error) => { if (error) throw error; };
    const result = await refreshSession(req(first), res, next);
    assert.notEqual(result.refreshToken, first);
    assert.ok(result.accessToken);
    assert.ok(tokens[0].usedAt);
    await assert.rejects(refreshSession(req(first), res, next), (error) => error.statusCode === 401);
    assert.equal(user.sessionVersion, 2);
    assert.equal(deviceClosed, true);
    assert.ok(tokens.every((item) => item.revokedAt));
    await assert.rejects(refreshSession(req(result.refreshToken), res, next), (error) => error.statusCode === 401);
  } finally {
    prisma.$transaction = oldTransaction;
    if (oldSecret === undefined) delete process.env.SECRET_KEY; else process.env.SECRET_KEY = oldSecret;
  }
});

test("cookie refresh rejects an untrusted origin before reading a session", async () => {
  const previous = process.env.CLIENT_ORIGIN;
  process.env.CLIENT_ORIGIN = "https://frontend.example";
  try {
    const req = { headers: {}, body: {}, get: (header) => header === "origin" ? "https://other.example" : undefined };
    await assert.rejects(refreshSession(req, {}, (error) => { if (error) throw error; }), (error) => error.statusCode === 403);
  } finally { if (previous === undefined) delete process.env.CLIENT_ORIGIN; else process.env.CLIENT_ORIGIN = previous; }
});

test("native refresh upgrades device hardware label and lastSeenAt without requiring re-login", async () => {
  const oldTransaction = prisma.$transaction;
  const oldSecret = process.env.SECRET_KEY;
  const first = randomBytes(32).toString("base64url");
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const user = { id: "student", phone: "01012345678", isVerified: true, status: "active", sessionVersion: 1, activeDeviceId: "dev-hash" };
  const tokens = [{ id: "one", tokenHash: hash(first), familyId: "family", userId: user.id, deviceId: "dev-hash", sessionVersion: 1, expiresAt: new Date(Date.now() + 600000), usedAt: null, revokedAt: null }];
  const deviceRecord = { id: "dev-row-1", label: "Chrome on Android", lastSeenAt: null };
  try {
    process.env.SECRET_KEY = "refresh-session-test-secret-32-bytes";
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async () => [],
      refreshToken: {
        findUnique: async ({ where }) => tokens.find((row) => row.tokenHash === where.tokenHash),
        update: async ({ where, data }) => Object.assign(tokens.find((row) => row.id === where.id), data),
        create: async ({ data }) => ({ id: "token-2", ...data }),
      },
      user: {
        findUnique: async () => ({ ...user }),
        update: async ({ data }) => Object.assign(user, data),
      },
      device: {
        findFirst: async () => ({ id: deviceRecord.id, label: deviceRecord.label }),
        update: async ({ data }) => Object.assign(deviceRecord, data),
      },
      playbackSession: { updateMany: async () => ({ count: 0 }) },
    });
    const headers = { "x-client": "native", "x-device-label": "OPPO CPH2525 (Android 14)" };
    const req = { headers, body: { refreshToken: first }, get: (h) => headers[h.toLowerCase()] };
    const res = { status() { return this; }, json(body) { return body; }, cookie() {}, clearCookie() {} };
    const result = await refreshSession(req, res, (error) => { if (error) throw error; });
    assert.ok(result.accessToken);
    assert.equal(deviceRecord.label, "OPPO CPH2525 (Android 14)");
    assert.ok(deviceRecord.lastSeenAt instanceof Date);
  } finally {
    prisma.$transaction = oldTransaction;
    if (oldSecret === undefined) delete process.env.SECRET_KEY; else process.env.SECRET_KEY = oldSecret;
  }
});
