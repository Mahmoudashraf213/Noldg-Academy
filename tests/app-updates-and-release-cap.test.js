import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import {
  resetPublishedReleaseCache,
  resolvePublishedAndroidRelease,
} from "../src/modules/settings/published-release.utils.js";
import {
  patchTargetAdminSettings,
  resolveMobileAppPolicy,
} from "../src/modules/settings/settings.controller.js";

const mockRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return payload;
  },
});

test("resolvePublishedAndroidRelease parses version.json, falls back to redirect header, then safe fallback", async () => {
  resetPublishedReleaseCache();
  const fromManifest = await resolvePublishedAndroidRelease({
    forceRefresh: true,
    fetchImpl: async (url) => {
      assert.match(url, /\/releases\/latest\/download\/version\.json$/);
      return {
        ok: true,
        json: async () => ({
          versionCode: 14,
          versionName: "1.0.13",
          tagName: "v1.0.13",
          publishedAt: "2026-12-16T20:00:00.000Z",
        }),
      };
    },
  });
  assert.deepEqual(fromManifest, {
    versionCode: 14,
    versionName: "1.0.13",
    tagName: "v1.0.13",
    publishedAt: "2026-12-16T20:00:00.000Z",
    source: "live",
  });

  const fromRedirect = await resolvePublishedAndroidRelease({
    forceRefresh: true,
    fetchImpl: async (url, init) => {
      if (init.method === "GET") return { ok: false, status: 404 };
      return {
        ok: false,
        status: 302,
        headers: new Headers({
          location: "https://github.com/Abda11a20/noldg-academy-app/releases/tag/v1.0.12",
        }),
      };
    },
  });
  assert.equal(fromRedirect.versionCode, 13);
  assert.equal(fromRedirect.versionName, "1.0.12");
  assert.equal(fromRedirect.tagName, "v1.0.12");
  assert.equal(fromRedirect.source, "live");

  const fromFallback = await resolvePublishedAndroidRelease({
    forceRefresh: true,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(fromFallback.source, "fallback");
  assert.ok(fromFallback.versionCode >= 1);
});

test("resolveMobileAppPolicy clamps DB version against live published release as defense in depth", () => {
  const clamped = resolveMobileAppPolicy(
    { androidLatestVersionCode: 99, androidMinVersionCode: 99 },
    { versionCode: 14, versionName: "1.0.13", tagName: "v1.0.13", source: "live" },
  );
  assert.equal(clamped.latestAndroidVersionCode, 14);
  assert.equal(clamped.minAndroidVersionCode, 14);
});

test("patchTargetAdminSettings blocks unpublished version codes and notifies only outdated Android devices on valid bump", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevPublishedCode = process.env.ANDROID_PUBLISHED_VERSION_CODE;
  const prevPublishedName = process.env.ANDROID_PUBLISHED_VERSION_NAME;
  const oldTransaction = prisma.$transaction;
  try {
    process.env.NODE_ENV = "test";
    process.env.ANDROID_PUBLISHED_VERSION_CODE = "14";
    process.env.ANDROID_PUBLISHED_VERSION_NAME = "1.0.13";
    resetPublishedReleaseCache();

    // Attempt to set version 15 when published is 14 -> rejected with 400 SETTINGS_INVALID
    let rejectedErr;
    await patchTargetAdminSettings(
      {
        authUser: { id: "super-1" },
        body: { androidLatestVersionCode: 15, androidMinVersionCode: 15 },
      },
      mockRes(),
      (err) => {
        rejectedErr = err;
      },
    );
    assert.equal(rejectedErr?.statusCode, 400);
    assert.equal(rejectedErr?.code, "SETTINGS_INVALID");
    assert.ok(rejectedErr?.details?.androidLatestVersionCode);
    assert.ok(rejectedErr?.details?.androidMinVersionCode);

    // Valid bump from 13 -> 14 creates in-app update notifications ONLY for outdated Android tokens
    const createdNotifications = [];
    const seenTokenFilters = [];
    const existingRow = {
      id: "platform",
      commissionPercentage: 20,
      maxDevicesPerStudent: 1,
      orderExpiryHours: 48,
      videoRetentionDays: 30,
      quizUnlockWatchPercentage: 75,
      maxOpenOrdersPerStudent: 3,
      supportPhone: "+201016864615",
      paymentInstructions: "ar",
      transferInstructions: { ar: "ar", en: "en" },
      androidLatestVersionCode: 13,
      androidMinVersionCode: 12,
      updatedBy: { id: "super-1", name: "Super Admin" },
      updatedAt: new Date("2026-12-16T19:00:00.000Z"),
    };

    prisma.$transaction = async (callback) =>
      callback({
        platformSettings: {
          upsert: async () => existingRow,
          update: async ({ data }) => ({
            ...existingRow,
            ...data,
            updatedAt: new Date("2026-12-16T20:05:00.000Z"),
          }),
        },
        auditLog: { create: async () => ({ id: "aud-1" }) },
        user: {
          findMany: async () => [{ id: "super-1" }],
        },
        devicePushToken: {
          findMany: async ({ where }) => {
            seenTokenFilters.push(where);
            return [
              { id: "tok-1", userId: "stu-old-1" },
              { id: "tok-2", userId: "stu-old-2" },
              { id: "tok-3", userId: "stu-old-1" },
            ];
          },
        },
        notification: {
          createMany: async ({ data }) => {
            createdNotifications.push(...data);
            return { count: data.length };
          },
        },
      });

    const res = mockRes();
    const updated = await patchTargetAdminSettings(
      {
        authUser: { id: "super-1" },
        body: { androidLatestVersionCode: 14, androidMinVersionCode: 13 },
      },
      res,
      (err) => {
        if (err) throw err;
      },
    );
    assert.equal(res.statusCode, 200);
    assert.equal(updated.androidLatestVersionCode, 14);
    assert.equal(updated.androidMinVersionCode, 13);
    assert.deepEqual(updated.publishedAndroidRelease, {
      versionCode: 14,
      versionName: "1.0.13",
      tagName: "v1.0.13",
      publishedAt: null,
    });

    assert.equal(seenTokenFilters.length, 1);
    assert.equal(seenTokenFilters[0].platform, "android");
    assert.deepEqual(seenTokenFilters[0].OR, [
      { appVersionCode: null },
      { appVersionCode: { lt: 14 } },
    ]);

    const appUpdateNotifs = createdNotifications.filter((n) => n.type === "app_update_available");
    assert.equal(appUpdateNotifs.length, 2);
    assert.deepEqual(
      appUpdateNotifs.map((n) => n.userId).sort(),
      ["stu-old-1", "stu-old-2"],
    );
    assert.equal(appUpdateNotifs[0].title, "New app update available");
    assert.equal(appUpdateNotifs[0].data.versionCode, 14);
    assert.equal(appUpdateNotifs[0].data.mandatory, false);
  } finally {
    prisma.$transaction = oldTransaction;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevPublishedCode === undefined) delete process.env.ANDROID_PUBLISHED_VERSION_CODE;
    else process.env.ANDROID_PUBLISHED_VERSION_CODE = prevPublishedCode;
    if (prevPublishedName === undefined) delete process.env.ANDROID_PUBLISHED_VERSION_NAME;
    else process.env.ANDROID_PUBLISHED_VERSION_NAME = prevPublishedName;
    resetPublishedReleaseCache();
  }
});
