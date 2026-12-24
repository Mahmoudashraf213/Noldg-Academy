import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";

process.env.NODE_ENV = "test";
process.env.SECRET_KEY = process.env.SECRET_KEY || "test-secret-key-at-least-32-characters-long";

const {
  deleteMyAccount,
  login,
  reactivateMyAccount,
  permanentlyDeleteMyAccount,
} = await import("../src/modules/auth/auth.controller.js");
const {
  finalizePermanentAccountDeletion,
  purgeExpiredPendingDeletions,
} = await import("../src/modules/auth/account-deletion.utils.js");
const { assertWhatsAppResetConfigured } = await import("../src/utils/whatsapp.js");
const { authenticateDeviceChange } = await import("../src/modules/device/device.controller.js");
const { isPlayReviewDemoPhone, hashDeviceToken } = await import("../src/modules/user/device.utils.js");
const { getSettings } = await import("../src/modules/settings/settings.controller.js");
const { bootStrap } = await import("../src/bootStrap.js");
const { default: express } = await import("express");
const { User, prisma } = await import("../db/index.js");

const createMockRes = () => {
  const cookiesCleared = [];
  const res = {
    statusCode: 200,
    body: null,
    cookiesCleared,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    clearCookie(name) {
      cookiesCleared.push(name);
    },
  };
  return res;
};

test("deleteMyAccount rejects wrong password, blocks super_admin, and schedules 30-day pending deletion", async () => {
  const passwordHash = await bcrypt.hash("CorrectPass123!", 4);
  const origFindUnique = User.findUnique;
  const origTx = prisma.$transaction;

  try {
    // 1. Super admin cannot self-delete
    User.findUnique = async () => ({
      id: "admin-super-1",
      roles: "super_admin",
      status: "active",
      password: passwordHash,
    });
    let superErr = null;
    await deleteMyAccount(
      { authUser: { id: "admin-super-1" }, body: { password: "CorrectPass123!" }, get: () => "" },
      createMockRes(),
      (err) => { superErr = err; }
    );
    assert.equal(superErr?.statusCode, 403);
    assert.equal(superErr?.code, "SELF_DELETE_FORBIDDEN");

    // 2. Wrong password rejected with 400 PASSWORD_INCORRECT
    User.findUnique = async () => ({
      id: "student-del-1",
      roles: "student",
      status: "active",
      password: passwordHash,
    });
    let badPwErr = null;
    await deleteMyAccount(
      { authUser: { id: "student-del-1" }, body: { password: "WrongPassword" }, get: () => "" },
      createMockRes(),
      (err) => { badPwErr = err; }
    );
    assert.equal(badPwErr?.statusCode, 400);
    assert.equal(badPwErr?.code, "PASSWORD_INCORRECT");

    // 3. Valid password moves account to pending_deletion for 30 days & revokes all sessions/devices
    let userUpdateData = null;
    const ops = [];
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: "student-del-1" }],
        user: {
          update: async ({ data }) => {
            userUpdateData = data;
            ops.push("user.update");
          },
        },
        refreshToken: { updateMany: async () => ops.push("refreshToken.revoke") },
        device: { updateMany: async () => ops.push("device.revoke") },
        devicePushToken: { deleteMany: async () => ops.push("pushToken.delete") },
        passwordReset: { deleteMany: async () => ops.push("passwordReset.delete") },
        notificationConnection: { deleteMany: async () => ops.push("notificationConn.delete") },
        playbackSession: { updateMany: async () => ops.push("playback.close") },
        auditLog: { create: async ({ data }) => ops.push(`audit:${data.action}`) },
      });

    const res = createMockRes();
    let okErr = null;
    await deleteMyAccount(
      { authUser: { id: "student-del-1" }, body: { password: "CorrectPass123!" }, get: () => "" },
      res,
      (err) => { okErr = err; }
    );
    assert.equal(okErr, null);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, "pending_deletion");
    assert.equal(res.body.graceDays, 30);
    assert.ok(res.body.deletionScheduledFor);
    assert.equal(userUpdateData.status, "pending_deletion");
    assert.ok(userUpdateData.deletionRequestedAt instanceof Date);
    assert.ok(userUpdateData.deletionScheduledFor instanceof Date);
    assert.equal(userUpdateData.activeDeviceId, null);
    assert.deepEqual(res.cookiesCleared, ["refreshToken", "deviceChangeToken"]);
    assert.ok(ops.includes("pushToken.delete"));
    assert.ok(ops.includes("device.revoke"));
    assert.ok(ops.includes("audit:account_deletion_scheduled"));
  } finally {
    User.findUnique = origFindUnique;
    prisma.$transaction = origTx;
  }
});

test("pending_deletion login returns decision token, supports reactivation and immediate permanent erasure", async () => {
  const passwordHash = await bcrypt.hash("Pass12345!", 4);
  const origFindFirst = User.findFirst;
  const origFindUnique = User.findUnique;
  const origTx = prisma.$transaction;

  const requestedAt = new Date();
  const scheduledFor = new Date(Date.now() + 25 * 24 * 60 * 60 * 1000);
  const pendingUser = {
    id: "student-grace-1",
    name: "Mona Student",
    phone: "+201022223333",
    roles: "student",
    status: "pending_deletion",
    deletionRequestedAt: requestedAt,
    deletionScheduledFor: scheduledFor,
    isVerified: true,
    sessionVersion: 4,
    password: passwordHash,
    teacherProfile: null,
  };

  try {
    User.findFirst = async () => pendingUser;

    // Wrong password must NOT reveal pending_deletion status
    let wrongPwErr = null;
    await login(
      { body: { phone: "01022223333", password: "WrongPassword!" }, ip: "127.0.0.1", get: () => "" },
      createMockRes(),
      (err) => { wrongPwErr = err; }
    );
    assert.equal(wrongPwErr?.statusCode, 401);
    assert.equal(wrongPwErr?.code, "INVALID_CREDENTIALS");

    // Correct password returns 403 ACCOUNT_PENDING_DELETION with signed decision token
    let pendingErr = null;
    await login(
      { body: { phone: "01022223333", password: "Pass12345!" }, ip: "127.0.0.1", get: () => "" },
      createMockRes(),
      (err) => { pendingErr = err; }
    );
    assert.equal(pendingErr?.statusCode, 403);
    assert.equal(pendingErr?.code, "ACCOUNT_PENDING_DELETION");
    assert.equal(pendingErr?.details?.graceDaysRemaining, 25);
    assert.equal(typeof pendingErr?.details?.deletionDecisionToken, "string");

    const decisionToken = pendingErr.details.deletionDecisionToken;

    // 1) Reactivate using the decision token
    let reactivatedData = null;
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: pendingUser.id }],
        user: {
          findUnique: async () => pendingUser,
          update: async ({ data }) => { reactivatedData = data; },
        },
        auditLog: { create: async () => {} },
      });

    const reactRes = createMockRes();
    let reactErr = null;
    await reactivateMyAccount(
      { body: { deletionDecisionToken: decisionToken } },
      reactRes,
      (err) => { reactErr = err; }
    );
    assert.equal(reactErr, null);
    assert.equal(reactRes.statusCode, 200);
    assert.equal(reactRes.body.reactivated, true);
    assert.equal(reactivatedData.status, "active");
    assert.equal(reactivatedData.deletionRequestedAt, null);
    assert.equal(reactivatedData.deletionScheduledFor, null);

    // 2) Immediate permanent deletion using a valid decision token anonymizes PII immediately
    User.findUnique = async () => pendingUser;
    let permanentData = null;
    const permOps = [];
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: pendingUser.id }],
        user: {
          findUnique: async () => pendingUser,
          update: async ({ data }) => { permanentData = data; },
        },
        refreshToken: { updateMany: async () => permOps.push("refresh") },
        device: { updateMany: async () => permOps.push("device") },
        devicePushToken: { deleteMany: async () => permOps.push("push") },
        passwordReset: { deleteMany: async () => permOps.push("reset") },
        notificationConnection: { deleteMany: async () => permOps.push("conn") },
        notification: { deleteMany: async () => permOps.push("notif") },
        playbackSession: { updateMany: async () => permOps.push("playback") },
        auditLog: { create: async ({ data }) => permOps.push(`audit:${data.action}`) },
      });

    const permRes = createMockRes();
    let permErr = null;
    await permanentlyDeleteMyAccount(
      { body: { deletionDecisionToken: decisionToken }, get: () => "" },
      permRes,
      (err) => { permErr = err; }
    );
    assert.equal(permErr, null);
    assert.equal(permRes.statusCode, 200);
    assert.equal(permRes.body.deleted, true);
    assert.equal(permanentData.status, "deleted");
    assert.equal(permanentData.name, "Deleted User");
    assert.equal(permanentData.phone, "deleted_student-grace-1");
    assert.equal(permanentData.parentPhone, null);
    assert.equal(permanentData.deletionScheduledFor, null);
    assert.ok(permOps.includes("notif"));
    assert.ok(permOps.includes("audit:account_deleted"));
  } finally {
    User.findFirst = origFindFirst;
    User.findUnique = origFindUnique;
    prisma.$transaction = origTx;
  }
});

test("expired pending_deletion account is automatically permanently deleted on login and cron sweep", async () => {
  const passwordHash = await bcrypt.hash("Pass12345!", 4);
  const origFindFirst = User.findFirst;
  const origFindMany = User.findMany;
  const origTx = prisma.$transaction;

  const expiredUser = {
    id: "student-expired-1",
    name: "Expired Student",
    phone: "+201044445555",
    roles: "student",
    status: "pending_deletion",
    deletionRequestedAt: new Date(Date.now() - 32 * 24 * 60 * 60 * 1000),
    deletionScheduledFor: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
    isVerified: true,
    sessionVersion: 2,
    password: passwordHash,
    teacherProfile: null,
  };

  try {
    let finalizedIds = [];
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: expiredUser.id }],
        user: {
          findUnique: async () => expiredUser,
          update: async ({ where, data }) => {
            if (data.status === "deleted") finalizedIds.push(where.id);
          },
        },
        refreshToken: { updateMany: async () => {} },
        device: { updateMany: async () => {} },
        devicePushToken: { deleteMany: async () => {} },
        passwordReset: { deleteMany: async () => {} },
        notificationConnection: { deleteMany: async () => {} },
        notification: { deleteMany: async () => {} },
        playbackSession: { updateMany: async () => {} },
        auditLog: { create: async () => {} },
      });

    // 1) Login triggers on-demand finalization and returns 401 INVALID_CREDENTIALS
    User.findFirst = async () => expiredUser;
    let loginErr = null;
    await login(
      { body: { phone: "01044445555", password: "Pass12345!" }, ip: "127.0.0.1", get: () => "" },
      createMockRes(),
      (err) => { loginErr = err; }
    );
    assert.equal(loginErr?.statusCode, 401);
    assert.equal(loginErr?.code, "INVALID_CREDENTIALS");
    assert.deepEqual(finalizedIds, ["student-expired-1"]);

    // 2) Scheduled sweep finalizes expired accounts only
    finalizedIds = [];
    User.findMany = async () => [
      expiredUser,
      {
        id: "student-still-in-grace",
        status: "pending_deletion",
        deletionScheduledFor: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
      },
    ];
    const purgedCount = await purgeExpiredPendingDeletions();
    assert.equal(purgedCount, 1);
    assert.deepEqual(finalizedIds, ["student-expired-1"]);
  } finally {
    User.findFirst = origFindFirst;
    User.findMany = origFindMany;
    prisma.$transaction = origTx;
  }
});

test("native Android blocked-device login returns deviceChangeToken in error details and header auth accepts it", async () => {
  const passwordHash = await bcrypt.hash("Pass12345!", 4);
  const origFindFirst = User.findFirst;
  const origTx = prisma.$transaction;

  const studentUser = {
    id: "student-native-1",
    name: "Ali Student",
    phone: "+201012345678",
    roles: "student",
    status: "active",
    isVerified: true,
    sessionVersion: 1,
    password: passwordHash,
  };

  try {
    User.findFirst = async () => studentUser;
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: studentUser.id }],
        user: { findUnique: async () => studentUser },
        device: {
          findMany: async () => [{ id: "dev-1", deviceId: "existing-device-hash", clientType: "native", lastSeenAt: new Date(), createdAt: new Date() }],
        },
        platformSettings: { findUnique: async () => ({ maxDevicesPerStudent: 1 }) },
      });

    let loginErr = null;
    await login(
      {
        body: { phone: "01012345678", password: "Pass12345!" },
        ip: "127.0.0.1",
        get: (header) => {
          const h = header.toLowerCase();
          if (h === "x-client") return "native";
          if (h === "x-device-id") return "android-pixel-9-new-device";
          if (h === "user-agent") return "Android Capacitor";
          return "";
        },
      },
      createMockRes(),
      (err) => { loginErr = err; }
    );

    assert.equal(loginErr?.statusCode, 403);
    assert.equal(loginErr?.code, "DEVICE_NOT_REGISTERED");
    assert.equal(typeof loginErr?.details?.deviceChangeToken, "string");
    assert.ok(loginErr.details.deviceChangeToken.length > 20);

    const deviceReq = {
      headers: {},
      get: (header) => (header.toLowerCase() === "x-device-change-token" ? loginErr.details.deviceChangeToken : ""),
    };
    let authErr = null;
    await authenticateDeviceChange(deviceReq, createMockRes(), (err) => { authErr = err ?? null; });
    assert.equal(authErr, null);
    assert.equal(deviceReq.deviceActor.userId, "student-native-1");
    assert.equal(deviceReq.deviceActor.role, "student");
  } finally {
    User.findFirst = origFindFirst;
    prisma.$transaction = origTx;
  }
});

test("PLAY_REVIEW_DEMO_PHONES allowlist and public settings mobileApp version policy work cleanly", async () => {
  const prevDemo = process.env.PLAY_REVIEW_DEMO_PHONES;
  const prevMin = process.env.ANDROID_MIN_VERSION_CODE;
  const prevLatest = process.env.ANDROID_LATEST_VERSION_CODE;
  const prevUrl = process.env.ANDROID_PLAY_STORE_URL;
  const origSettings = prisma.platformSettings;

  try {
    delete process.env.PLAY_REVIEW_DEMO_PHONES;
    assert.equal(isPlayReviewDemoPhone("+201099998888"), false);

    process.env.PLAY_REVIEW_DEMO_PHONES = "01099998888, +201122334455";
    assert.equal(isPlayReviewDemoPhone("+201099998888"), true);
    assert.equal(isPlayReviewDemoPhone("+201122334455"), true);
    assert.equal(isPlayReviewDemoPhone("+201000000001"), false);

    process.env.ANDROID_MIN_VERSION_CODE = "3";
    process.env.ANDROID_LATEST_VERSION_CODE = "5";
    process.env.ANDROID_PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=academy.noldg.app";
    prisma.platformSettings = {
      upsert: async () => ({
        platformName: "Noldg Academy",
        supportEmail: null,
        supportPhone: "+201000000000",
        socialLinks: null,
        paymentInstructions: null,
        transferInstructions: null,
        orderExpiryHours: 48,
        quizUnlockWatchPercentage: 75,
        androidLatestVersionCode: 7,
        androidMinVersionCode: 5,
      }),
    };

    const res = createMockRes();
    await getSettings({}, res);
    assert.equal(res.statusCode, 200);
    // DB values (latest=7, min=5) automatically enforce >= 2 versions behind -> min=6
    assert.deepEqual(res.body.data.mobileApp, {
      minAndroidVersionCode: 6,
      latestAndroidVersionCode: 7,
      playStoreUrl: "https://play.google.com/store/apps/details?id=academy.noldg.app",
    });

    // Security / immediate force update (min=7, latest=7) enforces min=7
    prisma.platformSettings = {
      upsert: async () => ({
        platformName: "Noldg Academy",
        supportEmail: null,
        supportPhone: "+201000000000",
        socialLinks: null,
        paymentInstructions: null,
        transferInstructions: null,
        orderExpiryHours: 48,
        quizUnlockWatchPercentage: 75,
        androidLatestVersionCode: 7,
        androidMinVersionCode: 7,
      }),
    };
    const resForced = createMockRes();
    await getSettings({}, resForced);
    assert.deepEqual(resForced.body.data.mobileApp, {
      minAndroidVersionCode: 7,
      latestAndroidVersionCode: 7,
      playStoreUrl: "https://play.google.com/store/apps/details?id=academy.noldg.app",
    });
  } finally {
    if (prevDemo === undefined) delete process.env.PLAY_REVIEW_DEMO_PHONES;
    else process.env.PLAY_REVIEW_DEMO_PHONES = prevDemo;
    if (prevMin === undefined) delete process.env.ANDROID_MIN_VERSION_CODE;
    else process.env.ANDROID_MIN_VERSION_CODE = prevMin;
    if (prevLatest === undefined) delete process.env.ANDROID_LATEST_VERSION_CODE;
    else process.env.ANDROID_LATEST_VERSION_CODE = prevLatest;
    if (prevUrl === undefined) delete process.env.ANDROID_PLAY_STORE_URL;
    else process.env.ANDROID_PLAY_STORE_URL = prevUrl;
    prisma.platformSettings = origSettings;
  }
});

test("native SSAID upgrade migrates matching legacy device row in-place and returns full login profile", async () => {
  const passwordHash = await bcrypt.hash("Pass12345!", 4);
  const origFindFirst = User.findFirst;
  const origTx = prisma.$transaction;

  const legacyRawId = "legacy-uuid-1234-5678";
  const ssaidRawId = "ssaid:abcdef0123456789";
  const legacyHash = hashDeviceToken(`native:${legacyRawId}`);
  const ssaidHash = hashDeviceToken(`native:${ssaidRawId}`);

  const studentUser = {
    id: "student-migrate-1",
    name: "Omar Student",
    phone: "+201055556666",
    roles: "student",
    status: "active",
    isVerified: true,
    sessionVersion: 2,
    password: passwordHash,
    track: { id: "track-1", name: "الدبلومة الأمريكية", system: "american_diploma", stage: "secondary", grade: 1 },
    teacherProfile: null,
  };

  try {
    User.findFirst = async () => studentUser;
    let migratedRecord = null;
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: studentUser.id }],
        user: {
          findUnique: async () => studentUser,
          update: async () => ({}),
        },
        device: {
          findMany: async () => [{ id: "dev-legacy-row", deviceId: legacyHash, clientType: "native", lastSeenAt: new Date(), createdAt: new Date() }],
          update: async ({ where, data }) => {
            migratedRecord = { id: where.id, deviceId: data.deviceId };
            return migratedRecord;
          },
          updateMany: async () => ({ count: 1 }),
          upsert: async () => ({}),
        },
        refreshToken: { updateMany: async () => ({ count: 0 }), create: async () => ({}) },
        platformSettings: { findUnique: async () => ({ maxDevicesPerStudent: 1 }) },
      });

    // 1) Matching legacy UUID proof migrates the Device row to the durable SSAID hash cleanly
    const res = createMockRes();
    let err = null;
    await login(
      {
        body: { phone: "01055556666", password: "Pass12345!" },
        ip: "127.0.0.1",
        get: (header) => {
          const h = header.toLowerCase();
          if (h === "x-client") return "native";
          if (h === "x-device-id") return ssaidRawId;
          if (h === "x-legacy-device-id") return legacyRawId;
          if (h === "user-agent") return "Android Capacitor";
          return "";
        },
      },
      res,
      (e) => { err = e; }
    );
    assert.equal(err, null);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(migratedRecord, { id: "dev-legacy-row", deviceId: ssaidHash });
    assert.equal(typeof res.body.refreshToken, "string");
    assert.equal(res.body.user.track.name, "الدبلومة الأمريكية");

    // 2) Spoofed/mismatched legacy ID is STILL blocked with 403 DEVICE_NOT_REGISTERED
    migratedRecord = null;
    let blockedErr = null;
    await login(
      {
        body: { phone: "01055556666", password: "Pass12345!" },
        ip: "127.0.0.1",
        get: (header) => {
          const h = header.toLowerCase();
          if (h === "x-client") return "native";
          if (h === "x-device-id") return "ssaid:otherdevice9999";
          if (h === "x-legacy-device-id") return "wrong-legacy-uuid-9999";
          if (h === "user-agent") return "Android Capacitor";
          return "";
        },
      },
      createMockRes(),
      (e) => { blockedErr = e; }
    );
    assert.equal(blockedErr?.statusCode, 403);
    assert.equal(blockedErr?.code, "DEVICE_NOT_REGISTERED");
    assert.equal(migratedRecord, null);

    // 3) Teacher login includes flattened teacherProfile fields directly (zero /auth/me needed)
    const teacherUser = {
      id: "teacher-fast-1",
      name: "Ms. Sara",
      phone: "+201077778888",
      roles: "teacher",
      status: "active",
      isVerified: true,
      sessionVersion: 1,
      password: passwordHash,
      track: null,
      teacherProfile: {
        approvalStatus: "approved",
        rejectionReason: null,
        bio: "Physics teacher",
        profileImage: { url: "https://res.cloudinary.com/demo/image/upload/t.jpg" },
      },
    };
    User.findFirst = async () => teacherUser;
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: teacherUser.id }],
        user: { findUnique: async () => teacherUser, update: async () => ({}) },
        device: { updateMany: async () => ({ count: 0 }), upsert: async () => ({}) },
        refreshToken: { updateMany: async () => ({ count: 0 }), create: async () => ({}) },
      });
    const teacherRes = createMockRes();
    let teacherErr = null;
    await login(
      {
        body: { phone: "01077778888", password: "Pass12345!" },
        ip: "127.0.0.1",
        get: (h) => (h.toLowerCase() === "x-client" ? "native" : h.toLowerCase() === "x-device-id" ? ssaidRawId : ""),
      },
      teacherRes,
      (e) => { teacherErr = e; }
    );
    assert.equal(teacherErr, null);
    assert.equal(teacherRes.statusCode, 200);
    assert.equal(teacherRes.body.user.applicationStatus, "approved");
    assert.equal(teacherRes.body.user.bio, "Physics teacher");
    assert.equal(
      teacherRes.body.user.avatarUrl,
      "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto:good,w_600,c_limit/t.jpg"
    );
    assert.equal(teacherRes.body.user.teacherProfile, undefined);
  } finally {
    User.findFirst = origFindFirst;
    prisma.$transaction = origTx;
  }
});

test("CORS preflight advertises 24h Access-Control-Max-Age to eliminate repeated mobile OPTIONS round-trips", async () => {
  const prevOrigin = process.env.CLIENT_ORIGIN;
  process.env.CLIENT_ORIGIN = "https://localhost,https://noldg-academy-eg.pages.dev";
  const app = express();
  bootStrap(app, express);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://localhost",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,x-client,x-device-id,x-legacy-device-id",
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://localhost");
    assert.equal(res.headers.get("access-control-max-age"), "86400");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevOrigin === undefined) delete process.env.CLIENT_ORIGIN;
    else process.env.CLIENT_ORIGIN = prevOrigin;
  }
});

test("finalizePermanentAccountDeletion clears student profileImage and queues media cleanup", async () => {
  const origTx = prisma.$transaction;
  let userUpdateData = null;
  let cleanupQueued = null;
  try {
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: "student-avatar-del-1" }],
        user: {
          findUnique: async () => ({
            id: "student-avatar-del-1",
            roles: "student",
            status: "pending_deletion",
            profileImage: { publicId: "noldg_academy/students/avatar1", url: "https://cdn.example/a.jpg" },
            teacherProfile: null,
          }),
          update: async ({ data }) => {
            userUpdateData = data;
            return {};
          },
        },
        mediaCleanupTask: {
          create: async ({ data }) => {
            cleanupQueued = data;
            return {};
          },
        },
      });
    const outcome = await finalizePermanentAccountDeletion("student-avatar-del-1");
    assert.equal(outcome.finalized, true);
    assert.notEqual(userUpdateData?.profileImage, undefined);
    assert.equal(cleanupQueued?.asset?.publicId, "noldg_academy/students/avatar1");
  } finally {
    prisma.$transaction = origTx;
  }
});

test("web login DEVICE_NOT_REGISTERED includes deviceChangeToken in details for cross-site cookie fallback", async () => {
  const passwordHash = await bcrypt.hash("Pass12345!", 4);
  const origFindFirst = User.findFirst;
  const origTx = prisma.$transaction;
  const prevMaxSwitches = process.env.MAX_WEB_DEVICE_SWITCHES_PER_WINDOW;
  process.env.MAX_WEB_DEVICE_SWITCHES_PER_WINDOW = "0";
  try {
    const student = {
      id: "student-web-block-1",
      name: "Nour",
      phone: "01088887777",
      roles: "student",
      status: "active",
      isVerified: true,
      sessionVersion: 1,
      password: passwordHash,
      track: null,
      teacherProfile: null,
    };
    User.findFirst = async () => student;
    prisma.$transaction = async (fn) =>
      fn({
        $queryRaw: async () => [{ id: student.id }],
        user: { findUnique: async () => student },
        platformSettings: { findUnique: async () => ({ maxDevicesPerStudent: 1 }) },
        device: {
          findMany: async () => [
            { id: "web-dev-1", deviceId: "other-web-hash", clientType: "web", lastSeenAt: new Date(), createdAt: new Date() },
          ],
        },
      });

    let blockedErr = null;
    await login(
      {
        body: { phone: "01088887777", password: "Pass12345!" },
        ip: "127.0.0.1",
        headers: {},
        get: (header) => (header.toLowerCase() === "user-agent" ? "Mozilla/5.0 Safari" : ""),
      },
      { ...createMockRes(), cookie() {} },
      (err) => { blockedErr = err; }
    );
    assert.equal(blockedErr?.statusCode, 403);
    assert.equal(blockedErr?.code, "DEVICE_NOT_REGISTERED");
    assert.equal(blockedErr?.details?.clientType, "web");
    assert.equal(typeof blockedErr?.details?.deviceChangeToken, "string");
    assert.ok(blockedErr.details.deviceChangeToken.length > 20);
  } finally {
    User.findFirst = origFindFirst;
    prisma.$transaction = origTx;
    if (prevMaxSwitches === undefined) delete process.env.MAX_WEB_DEVICE_SWITCHES_PER_WINDOW;
    else process.env.MAX_WEB_DEVICE_SWITCHES_PER_WINDOW = prevMaxSwitches;
  }
});

test("assertWhatsAppResetConfigured throws 503 with WHATSAPP_UNAVAILABLE code when disabled", () => {
  const prev = process.env.WHATSAPP_ENABLED;
  process.env.WHATSAPP_ENABLED = "false";
  try {
    assert.throws(
      () => assertWhatsAppResetConfigured(),
      (err) => err?.statusCode === 503 && err?.code === "WHATSAPP_UNAVAILABLE"
    );
  } finally {
    if (prev === undefined) delete process.env.WHATSAPP_ENABLED;
    else process.env.WHATSAPP_ENABLED = prev;
  }
});
