import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import cloudinary from "../src/utils/cloud.js";
import {
  clearPublicSettingsCache,
  getSettings,
  patchTargetAdminSettings,
  resolveSeasonalTheme,
} from "../src/modules/settings/settings.controller.js";
import {
  adminPatchSettingsSchema,
  SEASONAL_THEMES,
} from "../src/modules/settings/settings.validation.js";
import { updateMyTeacherProfile } from "../src/modules/teacher/teacher.controller.js";

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: undefined,
  setHeader(key, value) {
    this.headers[key] = value;
  },
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return payload;
  },
});

test("seasonal theme validation accepts allowed values and rejects invalid ones", () => {
  for (const theme of SEASONAL_THEMES) {
    const { error } = adminPatchSettingsSchema.validate({ seasonalTheme: theme });
    assert.equal(error, undefined);
  }
  const invalid = adminPatchSettingsSchema.validate({ seasonalTheme: "halloween" });
  assert.ok(invalid.error);
  assert.equal(resolveSeasonalTheme(null), "none");
  assert.equal(resolveSeasonalTheme({ socialLinks: { seasonalTheme: "ramadan" } }), "ramadan");
  assert.equal(resolveSeasonalTheme({ socialLinks: { seasonalTheme: "unknown" } }), "none");
});

test("patchTargetAdminSettings stores seasonalTheme in socialLinks without wiping links and exposes it publicly", async () => {
  const prevTransaction = prisma.$transaction;
  const prevUpsert = prisma.platformSettings.upsert;
  const prevNodeEnv = process.env.NODE_ENV;
  let storedRow = {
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
    socialLinks: { facebook: "https://facebook.com/noldg" },
    androidLatestVersionCode: 30,
    androidMinVersionCode: 29,
    updatedBy: { id: "super-1", name: "Super Admin" },
    updatedAt: new Date("2026-12-31T12:00:00.000Z"),
  };
  const auditLogs = [];

  try {
    process.env.NODE_ENV = "test";
    clearPublicSettingsCache();
    prisma.$transaction = async (callback) =>
      callback({
        platformSettings: {
          upsert: async () => storedRow,
          update: async ({ data }) => {
            storedRow = {
              ...storedRow,
              ...data,
              updatedAt: new Date("2026-12-31T12:05:00.000Z"),
            };
            return storedRow;
          },
        },
        auditLog: {
          create: async ({ data }) => {
            auditLogs.push(data);
            return { id: `audit-${auditLogs.length}` };
          },
        },
        user: { findMany: async () => [] },
        notificationFanout: { upsert: async () => ({}) },
      });

    prisma.platformSettings.upsert = async () => storedRow;

    const patchRes = mockRes();
    await patchTargetAdminSettings(
      { authUser: { id: "super-1" }, body: { seasonalTheme: "ramadan" } },
      patchRes,
      (err) => {
        if (err) throw err;
      },
    );
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.body.seasonalTheme, "ramadan");
    assert.equal(storedRow.socialLinks.facebook, "https://facebook.com/noldg");
    assert.equal(storedRow.socialLinks.seasonalTheme, "ramadan");
    assert.deepEqual(auditLogs[0].details, {
      before: { seasonalTheme: "none" },
      after: { seasonalTheme: "ramadan" },
    });

    const publicRes = mockRes();
    await getSettings({}, publicRes);
    assert.equal(publicRes.statusCode, 200);
    assert.equal(publicRes.body.data.seasonalTheme, "ramadan");
    assert.deepEqual(publicRes.body.data.socialLinks, { facebook: "https://facebook.com/noldg" });

    // Resetting back to "none" cleanly removes internal key while keeping public social links
    const resetRes = mockRes();
    await patchTargetAdminSettings(
      { authUser: { id: "super-1" }, body: { seasonalTheme: "none" } },
      resetRes,
      (err) => {
        if (err) throw err;
      },
    );
    assert.equal(resetRes.body.seasonalTheme, "none");
    assert.deepEqual(storedRow.socialLinks, { facebook: "https://facebook.com/noldg" });
  } finally {
    prisma.$transaction = prevTransaction;
    prisma.platformSettings.upsert = prevUpsert;
    process.env.NODE_ENV = prevNodeEnv;
    clearPublicSettingsCache();
  }
});

test("updateMyTeacherProfile immediately destroys previous Cloudinary avatar after DB commit", async () => {
  const prevFindFirst = prisma.teacherProfile.findFirst;
  const prevFindUnique = prisma.user.findUnique;
  const prevTransaction = prisma.$transaction;
  const prevUpload = cloudinary.uploader.upload;
  const prevDestroy = cloudinary.uploader.destroy;
  const destroyedIds = [];

  try {
    prisma.teacherProfile.findFirst = async () => ({
      id: "tp-1",
      userId: "teacher-1",
      approvalStatus: "approved",
      bio: "Old bio",
      profileImage: {
        url: "https://res.cloudinary.com/demo/image/upload/old_teacher.jpg",
        publicId: "noldg_academy/teachers/old_teacher",
      },
      offerings: [],
    });
    prisma.user.findUnique = async () => ({
      id: "teacher-1",
      name: "Teacher One",
      phone: "01012345678",
    });
    cloudinary.uploader.upload = async () => ({
      secure_url: "https://res.cloudinary.com/demo/image/upload/new_teacher.jpg",
      public_id: "noldg_academy/teachers/new_teacher",
    });
    cloudinary.uploader.destroy = async (publicId) => {
      destroyedIds.push(publicId);
      return { result: "ok" };
    };
    prisma.$transaction = async (callback) =>
      callback({
        user: { update: async () => ({}) },
        teacherProfile: {
          update: async ({ data }) => ({
            id: "tp-1",
            userId: "teacher-1",
            bio: "Old bio",
            profileImage: data.profileImage,
            offerings: [],
          }),
        },
      });

    const res = mockRes();
    await updateMyTeacherProfile(
      {
        authUser: { id: "teacher-1" },
        body: {},
        file: { path: "non-existent-temp-upload.jpg" },
      },
      res,
      (err) => {
        if (err) throw err;
      },
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(destroyedIds, ["noldg_academy/teachers/old_teacher"]);
  } finally {
    prisma.teacherProfile.findFirst = prevFindFirst;
    prisma.user.findUnique = prevFindUnique;
    prisma.$transaction = prevTransaction;
    cloudinary.uploader.upload = prevUpload;
    cloudinary.uploader.destroy = prevDestroy;
  }
});
