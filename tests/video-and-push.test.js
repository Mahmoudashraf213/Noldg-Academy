import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import cloudinary from "../src/utils/cloud.js";
import { prisma } from "../db/index.js";
import {
  applyNoStoreHeaders,
  createProtectedVideoSource,
  formatForensicWatermark,
  getVideoDeliveryMode,
  getVideoUrlTtlSeconds,
} from "../src/modules/learning/video-delivery.utils.js";
import {
  isPushConfigured,
  resetPushProviderCache,
  sendPushToUsers,
} from "../src/modules/notification/push.provider.js";
import {
  registerPushToken,
  unregisterPushToken,
} from "../src/modules/notification/notification.controller.js";
import { localizePushNotification } from "../src/modules/notification/push-i18n.js";
import { getClientDeviceInfo, sanitizeNativeDeviceLabel } from "../src/modules/user/device.utils.js";

test("video delivery utils enforce bounded short TTL, HLS vs file mode, forensic watermark, and no-store headers", () => {
  const prevTtl = process.env.VIDEO_URL_TTL_SECONDS;
  const prevMode = process.env.VIDEO_DELIVERY_MODE;
  const oldPrivateUrl = cloudinary.utils.private_download_url;
  const oldUrl = cloudinary.url;
  try {
    delete process.env.VIDEO_URL_TTL_SECONDS;
    delete process.env.VIDEO_DELIVERY_MODE;
    assert.equal(getVideoUrlTtlSeconds(), 300);
    assert.equal(getVideoDeliveryMode(), "file");

    process.env.VIDEO_URL_TTL_SECONDS = "10";
    assert.equal(getVideoUrlTtlSeconds(), 60);
    process.env.VIDEO_URL_TTL_SECONDS = "9999";
    assert.equal(getVideoUrlTtlSeconds(), 900);
    process.env.VIDEO_URL_TTL_SECONDS = "180";
    assert.equal(getVideoUrlTtlSeconds(), 180);

    const headers = {};
    applyNoStoreHeaders({
      setHeader(key, value) {
        headers[key] = value;
      },
    });
    assert.equal(headers["Cache-Control"], "no-store, no-cache, must-revalidate, private");
    assert.equal(headers.Pragma, "no-cache");
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
    applyNoStoreHeaders({});

    cloudinary.utils.private_download_url = (publicId, format, options) => {
      assert.equal(publicId, "noldg/v1");
      assert.equal(format, "mp4");
      assert.equal(options.attachment, false);
      assert.equal(options.type, "authenticated");
      return "https://signed.invalid/file.mp4";
    };
    const fileSource = createProtectedVideoSource(
      { publicId: "noldg/v1", format: "mp4" },
      new Date(Date.now() + 3600_000),
    );
    assert.equal(fileSource.method, "file");
    assert.equal(fileSource.url, "https://signed.invalid/file.mp4");

    process.env.VIDEO_DELIVERY_MODE = "hls";
    assert.equal(getVideoDeliveryMode(), "hls");
    cloudinary.url = (publicId, options) => {
      assert.equal(publicId, "noldg/v1");
      assert.equal(options.format, "m3u8");
      assert.equal(options.sign_url, true);
      assert.equal(options.type, "authenticated");
      return "https://signed.invalid/stream.m3u8";
    };
    const hlsSource = createProtectedVideoSource(
      { publicId: "noldg/v1", format: "mp4" },
      new Date(Date.now() + 3600_000),
    );
    assert.equal(hlsSource.method, "hls");
    assert.equal(hlsSource.url, "https://signed.invalid/stream.m3u8");

    const mark = formatForensicWatermark(
      { id: "user123456", name: "Ahmed", phone: "01012345678" },
      "sess9876",
    );
    assert.equal(mark, "Ahmed · ****5678 · #9876");
  } finally {
    if (prevTtl === undefined) delete process.env.VIDEO_URL_TTL_SECONDS;
    else process.env.VIDEO_URL_TTL_SECONDS = prevTtl;
    if (prevMode === undefined) delete process.env.VIDEO_DELIVERY_MODE;
    else process.env.VIDEO_DELIVERY_MODE = prevMode;
    cloudinary.utils.private_download_url = oldPrivateUrl;
    cloudinary.url = oldUrl;
  }
});

test("push provider safely no-ops when unconfigured and dispatches + prunes unregistered tokens when configured", async () => {
  const prevJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const prevPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  try {
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    resetPushProviderCache();
    assert.equal(isPushConfigured(), false);
    const skipped = await sendPushToUsers({ userIds: ["u1"], title: "Hi", body: "Body" });
    assert.deepEqual(skipped, { configured: false, sent: 0, failed: 0, pruned: 0 });

    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      project_id: "noldg-test-project",
      client_email: "fcm@noldg-test-project.iam.gserviceaccount.com",
      private_key: privateKey,
    });
    resetPushProviderCache();
    assert.equal(isPushConfigured(), true);

    const deletedIds = [];
    const mockDb = {
      devicePushToken: {
        findMany: async () => [
          { id: "tok-ok", token: "fcm-token-valid-123456" },
          { id: "tok-dead", token: "fcm-token-dead-123456" },
        ],
        deleteMany: async ({ where }) => {
          deletedIds.push(...where.id.in);
          return { count: where.id.in.length };
        },
      },
    };

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.includes("oauth2.googleapis.com")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: "mock-google-token", expires_in: 3600 }),
        };
      }
      const payload = JSON.parse(init.body);
      if (payload.message.token === "fcm-token-dead-123456") {
        return {
          ok: false,
          status: 404,
          json: async () => ({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ name: "projects/noldg-test-project/messages/1" }) };
    };

    const summary = await sendPushToUsers(
      { userIds: ["u1"], title: "درس جديد", body: "اتفتحلك درس جديد", type: "lesson_new", entityId: "les-1" },
      { fetchImpl: mockFetch, db: mockDb },
    );
    assert.deepEqual(summary, { configured: true, sent: 1, failed: 1, pruned: 1 });
    assert.deepEqual(deletedIds, ["tok-dead"]);
    assert.equal(calls.length, 3);
  } finally {
    if (prevJson === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevJson;
    if (prevPath === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    else process.env.FIREBASE_SERVICE_ACCOUNT_PATH = prevPath;
    resetPushProviderCache();
  }
});

test("push token controller registers and unregisters tokens for the authenticated user", async () => {
  const originalUpsert = prisma.devicePushToken.upsert;
  const originalDeleteMany = prisma.devicePushToken.deleteMany;
  try {
    const now = new Date("2026-12-03T01:00:00.000Z");
    prisma.devicePushToken.upsert = async ({ where, create }) => {
      assert.equal(where.token, "fcm-device-token-12345");
      assert.equal(create.userId, "user-1");
      assert.equal(create.platform, "android");
      assert.equal(create.deviceId, "dev-1");
      assert.equal(create.appVersionCode, 14);
      return { id: "row-1", platform: "android", locale: "ar", appVersionCode: 14, updatedAt: now };
    };
    prisma.devicePushToken.deleteMany = async ({ where }) => {
      assert.deepEqual(where, { token: "fcm-device-token-12345", userId: "user-1" });
      return { count: 1 };
    };

    const res = { status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
    const registered = await registerPushToken(
      {
        authUser: { id: "user-1", activeDeviceId: "dev-1" },
        body: { token: "fcm-device-token-12345", platform: "android", appVersionCode: 14 },
      },
      res,
    );
    assert.deepEqual(registered, {
      id: "row-1",
      platform: "android",
      locale: "ar",
      appVersionCode: 14,
      registered: true,
      updatedAt: now.toISOString(),
    });

    const unregistered = await unregisterPushToken(
      {
        authUser: { id: "user-1" },
        body: { token: "fcm-device-token-12345" },
      },
      res,
    );
    assert.deepEqual(unregistered, { unregistered: true, removed: 1 });
  } finally {
    prisma.devicePushToken.upsert = originalUpsert;
    prisma.devicePushToken.deleteMany = originalDeleteMany;
  }
});

test("localizePushNotification translates external FCM copy for Arabic tokens and preserves English", () => {
  const suspendedAr = localizePushNotification({
    type: "account_status_changed",
    title: "Account status changed",
    body: "محمود أشرف: suspended",
    locale: "ar",
  });
  assert.deepEqual(suspendedAr, { title: "تغيير حالة حساب", body: "محمود أشرف: موقوف" });

  const orderAr = localizePushNotification({
    type: "order_completed",
    title: "Purchase approved",
    body: "Order ORD-12: الفيزياء",
    locale: "ar",
  });
  assert.deepEqual(orderAr, { title: "تم قبول طلب الشراء", body: "الطلب ORD-12: الفيزياء" });

  const keptEn = localizePushNotification({
    type: "account_status_changed",
    title: "Account status changed",
    body: "Ahmed: active",
    locale: "en",
  });
  assert.deepEqual(keptEn, { title: "Account status changed", body: "Ahmed: active" });

  const appUpdateAr = localizePushNotification({
    type: "app_update_available",
    title: "New app update available",
    body: "Update Noldg to v1.0.13 for the latest improvements.",
    locale: "ar",
  });
  assert.deepEqual(appUpdateAr, {
    title: "يتوفر تحديث جديد للتطبيق",
    body: "تتوفر نسخة أحدث من تطبيق نولدج (v1.0.13). اضغط لتحديث التطبيق الآن.",
  });

  const forcedUpdateAr = localizePushNotification({
    type: "app_update_available",
    title: "Required app update available",
    body: "Please update Noldg to v1.0.13 now to continue safely.",
    locale: "ar",
  });
  assert.deepEqual(forcedUpdateAr, {
    title: "يلزم تحديث تطبيق نولدج",
    body: "يرجى تحديث تطبيق نولدج إلى الإصدار (v1.0.13) الآن للاستمرار بأمان.",
  });
});

test("getClientDeviceInfo trusts sanitized x-device-label for native clients only", () => {
  assert.equal(sanitizeNativeDeviceLabel("OPPO CPH2525 (Android 14)\n<script>"), "OPPO CPH2525 (Android 14) script");
  assert.equal(sanitizeNativeDeviceLabel("!"), null);

  const makeReq = (headers) => ({
    ip: "127.0.0.1",
    headers,
    get: (name) => headers[name.toLowerCase()],
  });
  const nativeInfo = getClientDeviceInfo(
    makeReq({
      "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/120.0",
      "x-client": "native",
      "x-device-id": "ssaid:1234567890abcdef",
      "x-device-label": "OPPO CPH2525 · Android 14",
    }),
  );
  assert.equal(nativeInfo.label, "OPPO CPH2525 · Android 14");

  const webInfo = getClientDeviceInfo(
    makeReq({
      "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/120.0",
      "x-device-label": "Spoofed Phone",
    }),
  );
  assert.equal(webInfo.label, "Chrome on Android");
});
