import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";
import { prisma } from "../db/index.js";
import { normalizePhone, isValidPhone } from "../src/utils/phone.js";
import { changePasswordWithSession, login, updateUserProfile } from "../src/modules/auth/auth.controller.js";
import { forgotPassword, resetPassword } from "../src/modules/auth/password-reset.controller.js";
import { deliverPasswordResetCode } from "../src/modules/auth/password-reset.utils.js";
import {
  approveDeviceChangeRequest,
  authenticateDeviceChange,
  createDeviceChangeRequest,
  getMyDeviceChangeRequest,
  rejectDeviceChangeRequest,
  revokeStudentDevice,
} from "../src/modules/device/device.controller.js";

test("normalizePhone canonicalizes Egyptian and Arabic-Indic numbers consistently", () => {
  assert.equal(normalizePhone("01159597297"), "01159597297");
  assert.equal(normalizePhone("+201159597297"), "01159597297");
  assert.equal(normalizePhone("0020 115 959 7297"), "01159597297");
  assert.equal(normalizePhone("٠١١٥٩٥٩٧٢٩٧"), "01159597297");
  assert.equal(isValidPhone("01159597297"), true);
  assert.equal(isValidPhone("not-a-phone"), false);
});

test("student single-device lock blocks a second device and issues a scoped deviceChangeToken cookie", async () => {
  const oldFindUser = prisma.user.findFirst;
  const oldTransaction = prisma.$transaction;
  const oldSecret = process.env.SECRET_KEY;
  const password = await bcrypt.hash("Before123!", 10);
  const user = {
    id: "student1",
    name: "Mona",
    phone: "01159597297",
    password,
    roles: "student",
    status: "active",
    isVerified: true,
    sessionVersion: 0,
    activeDeviceId: null,
    activeSessionExpiresAt: null,
  };
  const devices = [];
  const auditLogs = [];
  const closedPlaybackCalls = [];
  const createRes = () => {
    const cookies = {};
    return {
      cookies,
      cookie(name, value, options) { cookies[name] = { value, options }; },
      clearCookie(name) { delete cookies[name]; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return body; },
    };
  };
  const next = (error) => { if (error) throw error; };
  try {
    process.env.SECRET_KEY = "module1-device-lock-test-secret-32-bytes";
    prisma.user.findFirst = async () => structuredClone(user);
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async () => [{ id: user.id }],
      platformSettings: { findUnique: async () => ({ maxDevicesPerStudent: 1 }) },
      user: {
        findUnique: async () => structuredClone(user),
        update: async ({ data }) => {
          user.sessionVersion += data.sessionVersion.increment;
          user.activeDeviceId = data.activeDeviceId;
          return structuredClone(user);
        },
      },
      device: {
        findMany: async () => devices.filter((item) => !item.revokedAt),
        updateMany: async ({ where, data }) => {
          let count = 0;
          for (const d of devices) {
            const matchesId = !where?.deviceId?.in || where.deviceId.in.includes(d.deviceId);
            const matchesRevoked = where?.revokedAt === null ? !d.revokedAt : true;
            const matchesChannel = !where?.clientType || d.clientType === where.clientType;
            if (matchesId && matchesRevoked && matchesChannel) {
              Object.assign(d, data);
              count += 1;
            }
          }
          return { count };
        },
        upsert: async ({ where, update, create }) => {
          const existing = devices.find((d) => d.userId === where.userId_deviceId.userId && d.deviceId === where.userId_deviceId.deviceId);
          if (existing) Object.assign(existing, update); else devices.push({ id: `dev-${devices.length + 1}`, createdAt: new Date(), ...create });
        },
      },
      playbackSession: {
        updateMany: async (args) => {
          closedPlaybackCalls.push(args);
          return { count: 1 };
        },
      },
      auditLog: {
        count: async ({ where }) =>
          auditLogs.filter(
            (entry) =>
              entry.actorId === where.actorId &&
              entry.action === where.action &&
              entry.createdAt >= where.createdAt.gte
          ).length,
        create: async ({ data }) => {
          const created = { id: `audit-${auditLogs.length + 1}`, createdAt: new Date(), ...data };
          auditLogs.push(created);
          return created;
        },
      },
      refreshToken: { updateMany: async () => ({ count: 0 }), create: async () => ({}) },
    });

    // First browser login succeeds and mints noldgDevice cookie.
    const res1 = createRes();
    await login({
      headers: {},
      body: { phone: "+201159597297", password: "Before123!" },
      ip: "198.51.100.1",
      get: (name) => name === "user-agent" ? "Mozilla/5.0 Chrome Windows" : undefined,
    }, res1, next);
    assert.equal(res1.statusCode, 200);
    assert.ok(res1.cookies.noldgDevice?.value);
    assert.ok(res1.cookies.refreshToken?.value);
    assert.equal(devices.filter((d) => !d.revokedAt).length, 1);

    // Same browser with same noldgDevice cookie on a DIFFERENT IP still succeeds without consuming a switch!
    const res1NewIp = createRes();
    await login({
      headers: { cookie: `noldgDevice=${res1.cookies.noldgDevice.value}` },
      body: { phone: "01159597297", password: "Before123!" },
      ip: "203.0.113.55",
      get: (name) => name === "user-agent" ? "Mozilla/5.0 Chrome Windows" : undefined,
    }, res1NewIp, next);
    assert.equal(res1NewIp.statusCode, 200);
    assert.equal(auditLogs.length, 0);

    // First native mobile app succeeds in its own independent channel slot (Model B: 1 native + 1 web)
    // without revoking the browser, while still enforcing a single active session & closing playback.
    const nativeHeaders = (deviceId, label = "OPPO CPH2525 (Android 14)") => (name) => {
      if (name === "x-client") return "native";
      if (name === "x-device-id") return deviceId;
      if (name === "x-device-label") return label;
      return name === "user-agent" ? "Noldg Android" : undefined;
    };
    const resNativeFirst = createRes();
    await login({
      headers: {},
      body: { phone: "01159597297", password: "Before123!" },
      ip: "203.0.113.58",
      get: nativeHeaders("android-hardware-first-phone"),
    }, resNativeFirst, next);
    assert.equal(resNativeFirst.statusCode, 200);
    assert.equal(devices.filter((d) => !d.revokedAt).length, 2);
    assert.equal(devices.filter((d) => !d.revokedAt && d.clientType === "native").length, 1);
    assert.equal(devices.filter((d) => !d.revokedAt && d.clientType === "web").length, 1);
    assert.equal(devices.filter((d) => d.status === "active").length, 1);
    assert.equal(closedPlaybackCalls.length, 1);
    assert.equal(auditLogs.length, 0);

    // A SECOND native phone is blocked immediately (hardware device lock, 0 auto-switches)
    // and receives a scoped deviceChangeToken carrying clientType="native".
    const resNativeBlocked = createRes();
    let nativeBlockError;
    await assert.rejects(
      login({
        headers: {},
        body: { phone: "01159597297", password: "Before123!" },
        ip: "203.0.113.60",
        get: nativeHeaders("android-hardware-second-phone", "Samsung SM-A556E (Android 14)"),
      }, resNativeBlocked, next),
      (error) => {
        nativeBlockError = error;
        return error.statusCode === 403 && error.code === "DEVICE_NOT_REGISTERED";
      }
    );
    assert.ok(nativeBlockError.details?.deviceChangeToken);
    assert.equal(nativeBlockError.details?.clientType, "native");

    const reqNativeBlocked = {
      headers: {},
      body: { reason: "Switched phone" },
      get: (name) => name === "x-device-change-token" ? nativeBlockError.details.deviceChangeToken : undefined,
    };
    const origFindFirstNative = prisma.user.findFirst;
    prisma.user.findFirst = async () => ({ id: user.id, name: user.name, roles: "student" });
    await authenticateDeviceChange(reqNativeBlocked, createRes(), next);
    assert.equal(reqNativeBlocked.deviceActor.clientType, "native");
    prisma.user.findFirst = origFindFirstNative;

    // Web browser cookie clear / new browser auto-switches up to 3 times per 30 days (web -> web ONLY),
    // evicting the old session & closing active playback each time WITHOUT ever revoking the native app.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const prevVersion = user.sessionVersion;
      const resAuto = createRes();
      await login({
        headers: {},
        body: { phone: "01159597297", password: "Before123!" },
        ip: `203.0.113.${70 + attempt}`,
        get: (name) => name === "user-agent" ? `Mozilla/5.0 Chrome Windows Switch${attempt}` : undefined,
      }, resAuto, next);
      assert.equal(resAuto.statusCode, 200);
      assert.equal(user.sessionVersion, prevVersion + 1);
      assert.equal(devices.filter((d) => !d.revokedAt && d.clientType === "web").length, 1);
      assert.equal(devices.filter((d) => !d.revokedAt && d.clientType === "native").length, 1);
      assert.equal(devices.filter((d) => d.status === "active").length, 1);
      assert.equal(auditLogs.length, attempt);
    }
    assert.equal(closedPlaybackCalls.length, 4);

    // 4th new web browser within 30 days exceeds the auto-switch allowance -> blocked with 403 + deviceChangeToken cookie.
    const res2 = createRes();
    await assert.rejects(
      login({
        headers: {},
        body: { phone: "01159597297", password: "Before123!" },
        ip: "203.0.113.99",
        get: (name) => name === "user-agent" ? "Mozilla/5.0 Safari iPhone" : undefined,
      }, res2, next),
      (error) => error.statusCode === 403 && error.code === "DEVICE_NOT_REGISTERED"
    );
    assert.ok(res2.cookies.deviceChangeToken?.value);

    // Returning to the original registered native phone still succeeds seamlessly!
    const resNativeReturn = createRes();
    await login({
      headers: {},
      body: { phone: "01159597297", password: "Before123!" },
      ip: "203.0.113.105",
      get: nativeHeaders("android-hardware-first-phone"),
    }, resNativeReturn, next);
    assert.equal(resNativeReturn.statusCode, 200);
    assert.equal(devices.filter((d) => !d.revokedAt && d.clientType === "native").length, 1);

    // Blocked student can authenticate /devices/change-requests using the scoped deviceChangeToken cookie.
    const reqBlocked = {
      headers: { cookie: `deviceChangeToken=${res2.cookies.deviceChangeToken.value}` },
      body: { reason: "Bought a new phone" },
      get: () => undefined,
    };
    const origFindFirst = prisma.user.findFirst;
    prisma.user.findFirst = async () => ({ id: user.id, name: user.name, roles: "student" });
    await authenticateDeviceChange(reqBlocked, createRes(), next);
    assert.equal(reqBlocked.deviceActor.userId, user.id);
    assert.equal(reqBlocked.deviceActor.label, "Safari on iPhone");
    prisma.user.findFirst = origFindFirst;
  } finally {
    prisma.user.findFirst = oldFindUser;
    prisma.$transaction = oldTransaction;
    if (oldSecret === undefined) delete process.env.SECRET_KEY; else process.env.SECRET_KEY = oldSecret;
  }
});

test("POST /auth/change-password returns PASSWORD_INCORRECT on mismatch and rotates active session on success", async () => {
  const oldFind = prisma.user.findUnique;
  const oldTransaction = prisma.$transaction;
  const oldSecret = process.env.SECRET_KEY;
  const hash = await bcrypt.hash("Before123!", 10);
  const cookies = {};
  const res = {
    cookie(name, val) { cookies[name] = val; },
    clearCookie() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return body; },
  };
  const next = (error) => { if (error) throw error; };
  try {
    process.env.SECRET_KEY = "change-password-rotate-test-secret-32-bytes";
    prisma.user.findUnique = async () => ({ id: "student1", phone: "01159597297", password: hash });
    prisma.$transaction = async (callback) => callback({
      user: { updateMany: async () => ({ count: 1 }) },
      device: { updateMany: async () => ({ count: 0 }) },
      playbackSession: { updateMany: async () => ({ count: 0 }) },
      passwordReset: { deleteMany: async () => ({ count: 0 }) },
      refreshToken: { updateMany: async () => ({ count: 1 }), create: async () => ({}) },
    });

    const req = {
      authUser: { id: "student1", sessionVersion: 1, activeDeviceId: "dev-hash-1" },
      body: { currentPassword: "Wrong123!", newPassword: "After123!" },
      get: () => undefined,
    };
    await assert.rejects(changePasswordWithSession(req, res, next), (error) => error.code === "PASSWORD_INCORRECT");

    const okResult = await changePasswordWithSession({ ...req, body: { currentPassword: "Before123!", newPassword: "After123!" } }, res, next);
    assert.equal(okResult.success, true);
    assert.ok(okResult.accessToken);
    assert.ok(cookies.refreshToken);
  } finally {
    prisma.user.findUnique = oldFind;
    prisma.$transaction = oldTransaction;
    if (oldSecret === undefined) delete process.env.SECRET_KEY; else process.env.SECRET_KEY = oldSecret;
  }
});

test("profile update saves parentPhone for students and rejects it for non-students", async () => {
  const oldFindUnique = prisma.user.findUnique;
  const oldUpdate = prisma.user.update;
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return body; } };
  const next = (error) => { if (error) throw error; };
  try {
    prisma.user.findUnique = async () => ({ id: "admin1", roles: "admin", phone: "01055556666" });
    await assert.rejects(
      updateUserProfile({ authUser: { id: "admin1" }, body: { parentPhone: "01159597298" } }, res, next),
      (error) => error.statusCode === 403 && error.code === "FORBIDDEN"
    );

    let savedData;
    prisma.user.findUnique = async () => ({ id: "student1", roles: "student", phone: "01159597297" });
    prisma.user.update = async ({ data }) => { savedData = data; return { id: "student1", name: "Mona", roles: "student", phone: "01159597297", ...data }; };
    const result = await updateUserProfile({ authUser: { id: "student1" }, body: { parentPhone: "+201159597298" } }, res, next);
    assert.equal(savedData.parentPhone, "01159597298");
    assert.equal(result.data.parentPhone, "01159597298");
  } finally {
    prisma.user.findUnique = oldFindUnique;
    prisma.user.update = oldUpdate;
  }
});

test("WhatsApp password recovery looks up by phone and revokes refreshTokens on reset", async () => {
  const oldTransaction = prisma.$transaction;
  const oldFetch = globalThis.fetch;
  const envKeys = ["WHATSAPP_ENABLED", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_API_VERSION", "WHATSAPP_RESET_TEMPLATE", "WHATSAPP_TEMPLATE_LANGUAGE", "PASSWORD_RESET_SECRET"];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  let challenge;
  let sentCode;
  let refreshTokensRevoked = false;
  const user = { id: "student1", phone: "01159597297", status: "active", roles: "student", sessionVersion: 1, password: "old" };
  try {
    process.env.WHATSAPP_ENABLED = "true";
    process.env.WHATSAPP_ACCESS_TOKEN = "wa-token";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";
    process.env.WHATSAPP_API_VERSION = "v21.0";
    process.env.WHATSAPP_RESET_TEMPLATE = "otp_reset";
    process.env.WHATSAPP_TEMPLATE_LANGUAGE = "ar";
    process.env.PASSWORD_RESET_SECRET = "whatsapp-recovery-secret-".repeat(3);

    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      assert.equal(payload.to, "201159597297");
      sentCode = payload.template.components[0].parameters[0].text;
      return { ok: true, json: async () => ({ messages: [{ id: "wamid.1" }] }) };
    };

    prisma.$transaction = async (callback) => callback({
      $queryRaw: async (parts) => parts[0].includes('FROM "password_resets"') ? [{ userId: user.id }] : [{ id: user.id, now: new Date() }],
      user: {
        findFirst: async () => user,
        findUnique: async () => user,
        update: async ({ data }) => { user.password = data.password; user.sessionVersion++; },
      },
      passwordReset: {
        findUnique: async () => challenge,
        upsert: async ({ create }) => { challenge = { ...create }; },
        update: async ({ data }) => Object.assign(challenge, data),
        delete: async () => { challenge = null; },
      },
      device: { updateMany: async () => ({ count: 1 }) },
      playbackSession: { updateMany: async () => ({ count: 0 }) },
      refreshToken: { updateMany: async () => { refreshTokensRevoked = true; return { count: 1 }; } },
    });

    const res = { status() { return this; }, json(body) { return body; } };
    const next = (error) => { if (error) throw error; };
    await forgotPassword({ body: { phone: "+201159597297" } }, res);
    assert.equal(challenge.deliveryChannel, "whatsapp");
    assert.equal(await deliverPasswordResetCode(), true);
    assert.equal(challenge.delivered, true);
    assert.match(sentCode, /^\d{6}$/);

    await resetPassword({ body: { phone: "01159597297", code: sentCode, password: "After123!" } }, res, next);
    assert.equal(refreshTokensRevoked, true);
    assert.equal(challenge, null);
    assert.ok(await bcrypt.compare("After123!", user.password));
  } finally {
    prisma.$transaction = oldTransaction;
    globalThis.fetch = oldFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("device change request submission, admin approval/rejection, and device revocation work atomically", async () => {
  const oldFindFirst = prisma.deviceChangeRequest.findFirst;
  const oldTransaction = prisma.$transaction;
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return body; } };
  const next = (error) => { if (error) throw error; };
  const now = new Date();
  let storedRequest = null;
  let auditCreated = false;
  let deviceRevoked = false;
  try {
    prisma.deviceChangeRequest.findFirst = async () => storedRequest;
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async () => [{ id: "req1" }],
      deviceChangeRequest: {
        create: async ({ data }) => { storedRequest = { id: "req1", createdAt: now, decidedAt: null, rejectionReason: null, replacedDeviceId: null, ...data }; return storedRequest; },
        findUnique: async () => storedRequest,
        update: async ({ data }) => {
          Object.assign(storedRequest, data);
          return { ...storedRequest, user: { id: "stu1", name: "Mona", phone: "01159597297", activeDeviceId: null, devices: [] } };
        },
      },
      device: {
        findFirst: async () => ({ id: "dev1", userId: "stu1", deviceId: "old-hash", label: "Chrome on Windows", userAgent: "Chrome", status: "active", revokedAt: null }),
        update: async () => { deviceRevoked = true; },
        upsert: async () => ({}),
      },
      user: {
        findFirst: async () => ({ id: "stu1", activeDeviceId: "old-hash" }),
        findUnique: async () => ({ id: "stu1", activeDeviceId: "old-hash" }),
        update: async () => ({}),
        findMany: async () => [],
      },
      playbackSession: { updateMany: async () => ({ count: 0 }) },
      refreshToken: { updateMany: async () => ({ count: 1 }) },
      auditLog: { create: async () => { auditCreated = true; } },
      notificationFanout: { upsert: async () => ({}) },
    });

    // Student creates request
    const created = await createDeviceChangeRequest({
      deviceActor: { userId: "stu1", role: "student", name: "Mona", deviceId: "new-hash", label: "Safari on iPhone", ipAddress: "1.1.1.1", userAgent: "Safari iPhone" },
      body: { reason: "New phone" },
    }, res, next);
    assert.equal(created.status, "pending");

    // Student reads latest status
    const fetched = await getMyDeviceChangeRequest({ deviceActor: { userId: "stu1" } }, res, next);
    assert.equal(fetched.id, "req1");

    // Admin approves request replacing dev1
    const approved = await approveDeviceChangeRequest({
      authUser: { id: "admin1" },
      validatedParams: { requestId: "req1" },
      body: { replaceDeviceId: "dev1" },
    }, res, next);
    assert.equal(approved.status, "approved");
    assert.equal(deviceRevoked, true);
    assert.equal(auditCreated, true);

    // Second decision rejects with 409 REQUEST_ALREADY_DECIDED
    await assert.rejects(
      rejectDeviceChangeRequest({
        authUser: { id: "admin1" },
        validatedParams: { requestId: "req1" },
        body: { reason: "Duplicate" },
      }, res, next),
      (error) => error.statusCode === 409 && error.code === "REQUEST_ALREADY_DECIDED"
    );

    // Admin revokes a student device directly
    const revoked = await revokeStudentDevice({
      authUser: { id: "admin1" },
      validatedParams: { studentId: "stu1", deviceId: "dev1" },
    }, res, next);
    assert.equal(revoked.revokedDeviceId, "dev1");
  } finally {
    prisma.deviceChangeRequest.findFirst = oldFindFirst;
    prisma.$transaction = oldTransaction;
  }
});

test("blocked-device lookup hides stale approvals and same-device approval leaves slot open", async () => {
  const oldReqFindFirst = prisma.deviceChangeRequest.findFirst;
  const oldDevFindFirst = prisma.device.findFirst;
  const oldTransaction = prisma.$transaction;
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return body; } };
  const next = (error) => { if (error) throw error; };
  const now = new Date();
  let lastWhere = null;
  let activeDevice = null;
  let upserted = false;
  try {
    prisma.deviceChangeRequest.findFirst = async ({ where }) => {
      lastWhere = where;
      return { id: "req-old", userId: "stu1", requestedDeviceId: "dev-hash-a", status: "approved", reason: "", rejectionReason: null, newDeviceLabel: "Android", createdAt: now, decidedAt: now };
    };
    prisma.device.findFirst = async () => activeDevice;

    // Stale approval (device slot not active) -> 404 DEVICE_NOT_REGISTERED so blocked user can submit a fresh request.
    await assert.rejects(
      getMyDeviceChangeRequest({ deviceActor: { userId: "stu1", deviceId: "dev-hash-a", fromDeviceChangeToken: true } }, res, next),
      (error) => error.statusCode === 404 && error.code === "DEVICE_NOT_REGISTERED"
    );
    assert.ok(Array.isArray(lastWhere.OR), "blocked lookup must scope query to pending or current device");

    // Once the device is actively registered, blocked lookup returns approved cleanly.
    activeDevice = { id: "dev-active" };
    const approvedView = await getMyDeviceChangeRequest({ deviceActor: { userId: "stu1", deviceId: "dev-hash-a", fromDeviceChangeToken: true } }, res, next);
    assert.equal(approvedView.status, "approved");

    // Approving a request created from the SAME device (Devices tab reset) revokes it without re-registering it.
    prisma.$transaction = async (callback) => callback({
      $queryRaw: async () => [{ id: "req-same" }],
      deviceChangeRequest: {
        findUnique: async () => ({ id: "req-same", userId: "stu1", requestedDeviceId: "same-hash", status: "pending", reason: "Reset", newDeviceLabel: "Android", userAgent: "Android", ipAddress: "1.1.1.1", createdAt: now }),
        update: async ({ data }) => ({ id: "req-same", userId: "stu1", requestedDeviceId: "same-hash", reason: "Reset", rejectionReason: null, newDeviceLabel: "Android", userAgent: "Android", createdAt: now, ...data, user: { id: "stu1", name: "Mona", phone: "01159597297", activeDeviceId: null, devices: [] } }),
      },
      device: {
        findFirst: async () => ({ id: "dev1", userId: "stu1", deviceId: "same-hash", revokedAt: null }),
        update: async () => ({}),
        upsert: async () => { upserted = true; return {}; },
      },
      user: { findUnique: async () => ({ id: "stu1", activeDeviceId: "same-hash" }), update: async () => ({}), findMany: async () => [] },
      playbackSession: { updateMany: async () => ({ count: 0 }) },
      refreshToken: { updateMany: async () => ({ count: 1 }) },
      auditLog: { create: async () => ({}) },
      notificationFanout: { upsert: async () => ({}) },
    });
    await approveDeviceChangeRequest({
      authUser: { id: "admin1" },
      validatedParams: { requestId: "req-same" },
      body: { replaceDeviceId: "dev1" },
    }, res, next);
    assert.equal(upserted, false, "approving same-device request must not re-register the revoked device");
  } finally {
    prisma.deviceChangeRequest.findFirst = oldReqFindFirst;
    prisma.device.findFirst = oldDevFindFirst;
    prisma.$transaction = oldTransaction;
  }
});

test("approveDeviceChangeRequest enforces per-channel capacity while allowing cross-channel reset from signed-in browser", async () => {
  const oldTransaction = prisma.$transaction;
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return body; } };
  const next = (error) => { if (error) throw error; };
  const now = new Date();
  const buildTx = (devices, record, capture) => async (callback) => callback({
    $queryRaw: async () => [{ id: record.id }],
    platformSettings: { findUnique: async () => ({ maxDevicesPerStudent: 1 }) },
    deviceChangeRequest: {
      findUnique: async () => record,
      update: async ({ data }) => ({ ...record, ...data, user: { id: "stu1", name: "Mona", phone: "01159597297", activeDeviceId: null, devices } }),
    },
    device: {
      findFirst: async ({ where }) => devices.find((d) => d.id === where.id && !d.revokedAt) || null,
      count: async ({ where }) => devices.filter((d) =>
        !d.revokedAt &&
        d.clientType === where.clientType &&
        d.id !== where.id.not &&
        d.deviceId !== where.deviceId.not
      ).length,
      update: async ({ where, data }) => {
        const target = devices.find((d) => d.id === where.id);
        if (target) Object.assign(target, data);
      },
      upsert: async ({ create }) => { capture.upserted = create; return create; },
    },
    user: { findUnique: async () => ({ id: "stu1", activeDeviceId: null }), update: async () => ({}), findMany: async () => [] },
    playbackSession: { updateMany: async () => ({ count: 0 }) },
    refreshToken: { updateMany: async () => ({ count: 0 }) },
    auditLog: { create: async () => ({}) },
    notificationFanout: { upsert: async () => ({}) },
  });
  try {
    // Blocked 2nd native phone cannot replace the student's web browser while native slot is full.
    const pair = [
      { id: "d-native", userId: "stu1", deviceId: "native-1", clientType: "native", revokedAt: null },
      { id: "d-web", userId: "stu1", deviceId: "web-1", clientType: "web", revokedAt: null },
    ];
    const blockedNativeReq = { id: "r1", userId: "stu1", requestedDeviceId: "native-2", requestedClientType: "native", status: "pending", reason: "New phone", newDeviceLabel: "Samsung", userAgent: "Noldg", ipAddress: "1.1.1.1", createdAt: now };
    prisma.$transaction = buildTx(pair, blockedNativeReq, {});
    await assert.rejects(
      approveDeviceChangeRequest({ authUser: { id: "admin1" }, validatedParams: { requestId: "r1" }, body: { replaceDeviceId: "d-web" } }, res, next),
      (error) => error.statusCode === 409 && error.code === "DEVICE_CHANNEL_MISMATCH"
    );

    // Replacing the native phone succeeds and persists clientType="native" on the replacement row.
    const captureNative = {};
    prisma.$transaction = buildTx(structuredClone(pair), { ...blockedNativeReq }, captureNative);
    const approvedNative = await approveDeviceChangeRequest({ authUser: { id: "admin1" }, validatedParams: { requestId: "r1" }, body: { replaceDeviceId: "d-native" } }, res, next);
    assert.equal(approvedNative.status, "approved");
    assert.equal(captureNative.upserted.clientType, "native");

    // A student signed in on Chrome (web-1) requesting reset of their lost phone (d-native) succeeds without creating a 2nd web slot.
    const resetFromWebReq = { id: "r2", userId: "stu1", requestedDeviceId: "web-1", requestedClientType: "web", status: "pending", reason: "Lost phone", newDeviceLabel: "Chrome", userAgent: "Chrome", ipAddress: "1.1.1.1", createdAt: now };
    const captureReset = {};
    const pair2 = structuredClone(pair);
    prisma.$transaction = buildTx(pair2, resetFromWebReq, captureReset);
    const approvedReset = await approveDeviceChangeRequest({ authUser: { id: "admin1" }, validatedParams: { requestId: "r2" }, body: { replaceDeviceId: "d-native" } }, res, next);
    assert.equal(approvedReset.status, "approved");
    assert.ok(pair2.find((d) => d.id === "d-native").revokedAt);
    assert.equal(captureReset.upserted.clientType, "web");
  } finally {
    prisma.$transaction = oldTransaction;
  }
});
