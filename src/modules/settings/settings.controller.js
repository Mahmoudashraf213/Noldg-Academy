import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { roles } from "../../utils/constant/enum.js";
import { fanoutNotification, notifyOutdatedAndroidUsers } from "../notification/notification.utils.js";
import {
  formatPublicReleaseInfo,
  resolvePublishedAndroidRelease,
} from "./published-release.utils.js";
import { SEASONAL_THEMES } from "./settings.validation.js";

const DEFAULT_WHATSAPP_NUMBER = "+201000000000";
const PUBLIC_SETTINGS_CACHE_TTL_MS = 60_000;
let cachedPublicSettingsPayload = null;
let cachedPublicSettingsExpiresAt = 0;

export const clearPublicSettingsCache = () => {
  cachedPublicSettingsPayload = null;
  cachedPublicSettingsExpiresAt = 0;
};
const DEFAULT_TRANSFER_INSTRUCTIONS = {
  ar: "يرجى التحويل وإرسال صورة الإيصال عبر واتساب الدعم.",
  en: "Please transfer the amount and send the receipt screenshot via WhatsApp support.",
};

const publicSettingsSelect = {
  platformName: true,
  supportEmail: true,
  supportPhone: true,
  socialLinks: true,
  paymentInstructions: true,
  transferInstructions: true,
  orderExpiryHours: true,
  quizUnlockWatchPercentage: true,
  androidLatestVersionCode: true,
  androidMinVersionCode: true,
};

const adminSettingsSelect = {
  ...publicSettingsSelect,
  videoRetentionDays: true,
  maxOpenOrdersPerStudent: true,
  maxDevicesPerStudent: true,
};

const normalizeTransferInstructions = (saved) => {
  const raw = saved?.transferInstructions && typeof saved.transferInstructions === "object"
    ? saved.transferInstructions
    : {};
  const ar = (typeof raw.ar === "string" && raw.ar.trim())
    || (typeof saved?.paymentInstructions === "string" && saved.paymentInstructions.trim())
    || DEFAULT_TRANSFER_INSTRUCTIONS.ar;
  const en = (typeof raw.en === "string" && raw.en.trim())
    || DEFAULT_TRANSFER_INSTRUCTIONS.en;
  return { ar, en };
};

export const resolveSeasonalTheme = (saved) => {
  const raw =
    saved?.socialLinks && typeof saved.socialLinks === "object" && !Array.isArray(saved.socialLinks)
      ? saved.socialLinks.seasonalTheme
      : undefined;
  return typeof raw === "string" && SEASONAL_THEMES.includes(raw) ? raw : "none";
};

const stripInternalSocialLinks = (socialLinks) => {
  if (!socialLinks || typeof socialLinks !== "object" || Array.isArray(socialLinks)) {
    return {};
  }
  const { seasonalTheme: _seasonalTheme, ...publicLinks } = socialLinks;
  return publicLinks;
};

export const formatTargetAdminSettings = (saved, publishedRelease = null) => {
  const phone = typeof saved.supportPhone === "string" && saved.supportPhone.trim().length >= 4
    ? saved.supportPhone.trim()
    : DEFAULT_WHATSAPP_NUMBER;
  const publishedAndroidRelease = formatPublicReleaseInfo(publishedRelease);
  return {
    platformCommissionPercent: Math.round(Number(saved.commissionPercentage ?? 20) * 100) / 100,
    maxDevicesPerStudent: Math.min(5, Math.max(1, Number(saved.maxDevicesPerStudent ?? 1))),
    orderExpiryHours: Math.min(168, Math.max(1, Number(saved.orderExpiryHours ?? 48))),
    videoRetentionDays: Math.min(365, Math.max(1, Number(saved.videoRetentionDays ?? 30))),
    quizUnlockPercent: Math.min(100, Math.max(1, Number(saved.quizUnlockWatchPercentage ?? 75))),
    maxOpenOrdersPerStudent: Math.min(10, Math.max(1, Number(saved.maxOpenOrdersPerStudent ?? 3))),
    supportWhatsappNumber: phone,
    transferInstructions: normalizeTransferInstructions(saved),
    seasonalTheme: resolveSeasonalTheme(saved),
    androidLatestVersionCode: Math.max(1, Number(saved.androidLatestVersionCode ?? 7)),
    androidMinVersionCode: Math.min(
      Math.max(1, Number(saved.androidLatestVersionCode ?? 7)),
      Math.max(1, Number(saved.androidMinVersionCode ?? 6))
    ),
    ...(publishedAndroidRelease ? { publishedAndroidRelease } : {}),
    updatedBy: saved.updatedBy ? { id: saved.updatedBy.id, name: saved.updatedBy.name } : null,
    updatedAt: saved.updatedAt.toISOString(),
  };
};

// GET /api/settings/admin (legacy compatibility).
export const getAdminSettings = async (req, res) => {
  const settings = await prisma.platformSettings.upsert({
    where: { settingsKey: "platform" },
    update: {},
    create: { id: "platform", settingsKey: "platform" },
    select: adminSettingsSelect,
  });
  return res.status(200).json({ message: messages.settings.fetchedSuccessfully, success: true, data: settings });
};

export const resolveMobileAppPolicy = (saved, publishedRelease = null) => {
  const envMinRaw = Number.parseInt(process.env.ANDROID_MIN_VERSION_CODE || "", 10);
  const envLatestRaw = Number.parseInt(process.env.ANDROID_LATEST_VERSION_CODE || "", 10);
  const hasDbLatest = Number.isInteger(saved?.androidLatestVersionCode) && saved.androidLatestVersionCode >= 1;
  const hasDbMin = Number.isInteger(saved?.androidMinVersionCode) && saved.androidMinVersionCode >= 1;
  const rawLatest = hasDbLatest
    ? saved.androidLatestVersionCode
    : Number.isInteger(envLatestRaw) && envLatestRaw >= 1
      ? envLatestRaw
      : 7;
  // Defense in depth: never require a version code higher than the live published APK release.
  const latestAndroidVersionCode =
    publishedRelease?.source === "live" && Number.isInteger(publishedRelease.versionCode) && publishedRelease.versionCode >= 1
      ? Math.min(rawLatest, publishedRelease.versionCode)
      : rawLatest;
  const configuredMin = hasDbMin
    ? saved.androidMinVersionCode
    : Number.isInteger(envMinRaw) && envMinRaw >= 1
      ? envMinRaw
      : Math.max(1, latestAndroidVersionCode - 1);
  // Automatically enforce a mandatory update whenever a client is >= 2 versions behind latest.
  const minAndroidVersionCode = Math.min(
    latestAndroidVersionCode,
    Math.max(configuredMin, Math.max(1, latestAndroidVersionCode - 1))
  );
  const playStoreUrl = (process.env.ANDROID_PLAY_STORE_URL || "").trim();
  return {
    minAndroidVersionCode,
    latestAndroidVersionCode,
    ...(playStoreUrl ? { playStoreUrl } : {}),
  };
};

// Reuse the platform singleton without exposing commission or infrastructure settings.
export const getSettings = async (req, res) => {
  const useCache = process.env.NODE_ENV === "production";
  if (useCache && cachedPublicSettingsPayload && Date.now() < cachedPublicSettingsExpiresAt) {
    res.setHeader("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
    return res.status(200).json(cachedPublicSettingsPayload);
  }
  const [settings, publishedRelease] = await Promise.all([
    prisma.platformSettings.upsert({
      where: { settingsKey: "platform" },
      update: {},
      create: { id: "platform", settingsKey: "platform" },
      select: publicSettingsSelect,
    }),
    resolvePublishedAndroidRelease(),
  ]);
  const transferInstructions = normalizeTransferInstructions(settings);
  const seasonalTheme = resolveSeasonalTheme(settings);
  const payload = {
    message: messages.settings.fetchedSuccessfully,
    success: true,
    data: {
      ...settings,
      socialLinks: stripInternalSocialLinks(settings.socialLinks),
      seasonalTheme,
      transferInstructions,
      paymentInstructions: settings.paymentInstructions || transferInstructions.ar,
      supportWhatsappNumber: settings.supportPhone || DEFAULT_WHATSAPP_NUMBER,
      mobileApp: resolveMobileAppPolicy(settings, publishedRelease),
    },
  };
  if (useCache) {
    cachedPublicSettingsPayload = payload;
    cachedPublicSettingsExpiresAt = Date.now() + PUBLIC_SETTINGS_CACHE_TTL_MS;
    res.setHeader("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
  }
  return res.status(200).json(payload);
};

// PATCH /api/settings (legacy compatibility).
export const updateSettings = async (req, res) => {
  const settings = await prisma.$transaction(async (transaction) => {
    const existing = await transaction.platformSettings.findUnique({ where: { settingsKey: "platform" } });
    const existingSeasonalTheme = resolveSeasonalTheme(existing);
    const updatePayload = { ...req.body };
    if (updatePayload.socialLinks && typeof updatePayload.socialLinks === "object") {
      updatePayload.socialLinks = {
        ...updatePayload.socialLinks,
        ...(existingSeasonalTheme !== "none" ? { seasonalTheme: existingSeasonalTheme } : {}),
      };
    }
    const unchanged = existing && Object.entries(updatePayload).every(([key, value]) => JSON.stringify(existing[key]) === JSON.stringify(value));
    const saved = await transaction.platformSettings.upsert({
      where: { settingsKey: "platform" },
      update: { ...updatePayload, updatedById: req.authUser.id },
      create: { id: "platform", settingsKey: "platform", ...updatePayload, updatedById: req.authUser.id },
    });
    if (!unchanged) await transaction.auditLog.create({
      data: {
        actorId: req.authUser.id,
        action: "settings_updated",
        entityType: "platform_settings",
        entityId: saved.id,
        details: {
          before: Object.fromEntries(Object.keys(req.body).map((key) => [key, existing?.[key] ?? null])),
          after: Object.fromEntries(Object.keys(req.body).map((key) => [key, saved[key]])),
        },
      },
    });
    if (!unchanged) await fanoutNotification({
      managerRoles: [roles.SUPER_ADMIN],
      type: "settings_updated",
      title: "Platform settings updated",
      body: Object.keys(req.body).join(", "),
      entityId: saved.id,
      eventKey: `settings_updated:${saved.updatedAt.toISOString()}`,
    }, transaction);
    return Object.fromEntries(Object.keys(adminSettingsSelect).map((key) => [key, saved[key]]));
  }, { maxWait: 15000, timeout: 60000 });
  clearPublicSettingsCache();
  return res.status(200).json({ message: messages.settings.updated, success: true, data: settings });
};

// GET /api/admin/settings (Target Blueprint 3.0 — SUPER_ADMIN only).
export const getTargetAdminSettings = async (req, res) => {
  const [saved, publishedRelease] = await Promise.all([
    prisma.platformSettings.upsert({
      where: { settingsKey: "platform" },
      update: {},
      create: {
        id: "platform",
        settingsKey: "platform",
        supportPhone: DEFAULT_WHATSAPP_NUMBER,
        paymentInstructions: DEFAULT_TRANSFER_INSTRUCTIONS.ar,
        transferInstructions: DEFAULT_TRANSFER_INSTRUCTIONS,
      },
      include: { updatedBy: { select: { id: true, name: true } } },
    }),
    resolvePublishedAndroidRelease(),
  ]);
  return res.status(200).json(formatTargetAdminSettings(saved, publishedRelease));
};

// PATCH /api/admin/settings (Target Blueprint 3.0 — SUPER_ADMIN only).
export const patchTargetAdminSettings = async (req, res, next) => {
  const patch = req.body;
  const dbPatch = { updatedById: req.authUser.id };
  if (patch.platformCommissionPercent !== undefined) dbPatch.commissionPercentage = patch.platformCommissionPercent;
  if (patch.maxDevicesPerStudent !== undefined) dbPatch.maxDevicesPerStudent = patch.maxDevicesPerStudent;
  if (patch.orderExpiryHours !== undefined) dbPatch.orderExpiryHours = patch.orderExpiryHours;
  if (patch.videoRetentionDays !== undefined) dbPatch.videoRetentionDays = patch.videoRetentionDays;
  if (patch.quizUnlockPercent !== undefined) dbPatch.quizUnlockWatchPercentage = patch.quizUnlockPercent;
  if (patch.maxOpenOrdersPerStudent !== undefined) dbPatch.maxOpenOrdersPerStudent = patch.maxOpenOrdersPerStudent;
  if (patch.supportWhatsappNumber !== undefined) dbPatch.supportPhone = patch.supportWhatsappNumber;
  if (patch.transferInstructions !== undefined) {
    dbPatch.transferInstructions = patch.transferInstructions;
    dbPatch.paymentInstructions = patch.transferInstructions.ar;
  }
  if (patch.androidLatestVersionCode !== undefined) {
    dbPatch.androidLatestVersionCode = patch.androidLatestVersionCode;
  }
  if (patch.androidMinVersionCode !== undefined) {
    dbPatch.androidMinVersionCode = patch.androidMinVersionCode;
  }

  const updatingAndroidVersion =
    patch.androidLatestVersionCode !== undefined || patch.androidMinVersionCode !== undefined;
  const publishedRelease = await resolvePublishedAndroidRelease({ forceRefresh: updatingAndroidVersion });

  if (updatingAndroidVersion && publishedRelease?.versionCode >= 1) {
    const capErrorDetails = {};
    const maxAllowed = publishedRelease.versionCode;
    const capMsg = `Cannot exceed latest published APK version (${publishedRelease.tagName}, code ${maxAllowed})`;
    if (patch.androidLatestVersionCode !== undefined && patch.androidLatestVersionCode > maxAllowed) {
      capErrorDetails.androidLatestVersionCode = capMsg;
    }
    if (patch.androidMinVersionCode !== undefined && patch.androidMinVersionCode > maxAllowed) {
      capErrorDetails.androidMinVersionCode = capMsg;
    }
    if (Object.keys(capErrorDetails).length > 0) {
      const error = new AppError("Invalid platform settings", 400, "SETTINGS_INVALID", {
        fields: capErrorDetails,
        ...capErrorDetails,
      });
      if (typeof next === "function") return next(error);
      throw error;
    }
  }

  const formatted = await prisma.$transaction(async (transaction) => {
    const existing = await transaction.platformSettings.upsert({
      where: { settingsKey: "platform" },
      update: {},
      create: {
        id: "platform",
        settingsKey: "platform",
        supportPhone: DEFAULT_WHATSAPP_NUMBER,
        paymentInstructions: DEFAULT_TRANSFER_INSTRUCTIONS.ar,
        transferInstructions: DEFAULT_TRANSFER_INSTRUCTIONS,
      },
      include: { updatedBy: { select: { id: true, name: true } } },
    });
    const previousLatest = existing.androidLatestVersionCode ?? 7;
    const previousMin = existing.androidMinVersionCode ?? 6;
    const nextLatest = dbPatch.androidLatestVersionCode ?? previousLatest;
    const nextMin = dbPatch.androidMinVersionCode ?? previousMin;
    if (patch.androidMinVersionCode !== undefined && nextMin > nextLatest) {
      throw new AppError("Invalid platform settings", 400, "SETTINGS_INVALID", {
        fields: { androidMinVersionCode: "Minimum version code cannot exceed latest version code" },
        androidMinVersionCode: "Minimum version code cannot exceed latest version code",
      });
    }
    if (nextMin > nextLatest) {
      dbPatch.androidMinVersionCode = nextLatest;
    }
    if (patch.seasonalTheme !== undefined) {
      const baseSocialLinks =
        existing.socialLinks && typeof existing.socialLinks === "object" && !Array.isArray(existing.socialLinks)
          ? { ...existing.socialLinks }
          : {};
      if (patch.seasonalTheme === "none") {
        delete baseSocialLinks.seasonalTheme;
      } else {
        baseSocialLinks.seasonalTheme = patch.seasonalTheme;
      }
      dbPatch.socialLinks = baseSocialLinks;
    }
    const beforeAll = formatTargetAdminSettings(existing, publishedRelease);
    const saved = await transaction.platformSettings.update({
      where: { settingsKey: "platform" },
      data: dbPatch,
      include: { updatedBy: { select: { id: true, name: true } } },
    });
    const afterAll = formatTargetAdminSettings(saved, publishedRelease);
    const changedKeys = Object.keys(patch).filter(
      (key) => JSON.stringify(beforeAll[key]) !== JSON.stringify(afterAll[key])
    );

    if (changedKeys.length > 0) {
      await transaction.auditLog.create({
        data: {
          actorId: req.authUser.id,
          action: "settings_updated",
          entityType: "platform_settings",
          entityId: saved.id,
          details: {
            before: Object.fromEntries(changedKeys.map((key) => [key, beforeAll[key]])),
            after: Object.fromEntries(changedKeys.map((key) => [key, afterAll[key]])),
          },
        },
      });
      await fanoutNotification({
        managerRoles: [roles.SUPER_ADMIN],
        type: "settings_updated",
        title: "Platform settings updated",
        body: changedKeys.join(", "),
        entityId: saved.id,
        eventKey: `settings_updated:${saved.updatedAt.toISOString()}`,
        data: { updatedKeys: changedKeys.join(",") },
      }, transaction);

      const latestIncreased = saved.androidLatestVersionCode > previousLatest;
      const becameForced =
        saved.androidMinVersionCode >= saved.androidLatestVersionCode &&
        previousMin < saved.androidLatestVersionCode;
      if (latestIncreased || becameForced) {
        const isForced = saved.androidMinVersionCode >= saved.androidLatestVersionCode;
        const versionName =
          publishedRelease?.versionCode === saved.androidLatestVersionCode
            ? publishedRelease.tagName
            : "";
        await notifyOutdatedAndroidUsers(
          {
            latestVersionCode: saved.androidLatestVersionCode,
            versionName,
            isForced,
          },
          transaction,
        );
      }
    }

    return afterAll;
  }, { maxWait: 15000, timeout: 60000 });

  clearPublicSettingsCache();
  return res.status(200).json(formatted);
};
