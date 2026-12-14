import { prisma } from "../../../db/index.js";
import { messages } from "../../utils/constant/messages.js";
import { roles } from "../../utils/constant/enum.js";
import { fanoutNotification } from "../notification/notification.utils.js";

const DEFAULT_WHATSAPP_NUMBER = "+201000000000";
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

export const formatTargetAdminSettings = (saved) => {
  const phone = typeof saved.supportPhone === "string" && saved.supportPhone.trim().length >= 4
    ? saved.supportPhone.trim()
    : DEFAULT_WHATSAPP_NUMBER;
  return {
    platformCommissionPercent: Math.round(Number(saved.commissionPercentage ?? 20) * 100) / 100,
    maxDevicesPerStudent: Math.min(5, Math.max(1, Number(saved.maxDevicesPerStudent ?? 1))),
    orderExpiryHours: Math.min(168, Math.max(1, Number(saved.orderExpiryHours ?? 48))),
    videoRetentionDays: Math.min(365, Math.max(1, Number(saved.videoRetentionDays ?? 30))),
    quizUnlockPercent: Math.min(100, Math.max(1, Number(saved.quizUnlockWatchPercentage ?? 75))),
    maxOpenOrdersPerStudent: Math.min(10, Math.max(1, Number(saved.maxOpenOrdersPerStudent ?? 3))),
    supportWhatsappNumber: phone,
    transferInstructions: normalizeTransferInstructions(saved),
    androidLatestVersionCode: Math.max(1, Number(saved.androidLatestVersionCode ?? 6)),
    androidMinVersionCode: Math.min(
      Math.max(1, Number(saved.androidLatestVersionCode ?? 6)),
      Math.max(1, Number(saved.androidMinVersionCode ?? 5))
    ),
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

const resolveMobileAppPolicy = (saved) => {
  const envMinRaw = Number.parseInt(process.env.ANDROID_MIN_VERSION_CODE || "", 10);
  const envLatestRaw = Number.parseInt(process.env.ANDROID_LATEST_VERSION_CODE || "", 10);
  const hasDbLatest = Number.isInteger(saved?.androidLatestVersionCode) && saved.androidLatestVersionCode >= 1;
  const hasDbMin = Number.isInteger(saved?.androidMinVersionCode) && saved.androidMinVersionCode >= 1;
  const latestAndroidVersionCode = hasDbLatest
    ? saved.androidLatestVersionCode
    : Number.isInteger(envLatestRaw) && envLatestRaw >= 1
      ? envLatestRaw
      : 6;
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
  const settings = await prisma.platformSettings.upsert({
    where: { settingsKey: "platform" },
    update: {},
    create: { id: "platform", settingsKey: "platform" },
    select: publicSettingsSelect,
  });
  const transferInstructions = normalizeTransferInstructions(settings);
  return res.status(200).json({
    message: messages.settings.fetchedSuccessfully,
    success: true,
    data: {
      ...settings,
      transferInstructions,
      paymentInstructions: settings.paymentInstructions || transferInstructions.ar,
      supportWhatsappNumber: settings.supportPhone || DEFAULT_WHATSAPP_NUMBER,
      mobileApp: resolveMobileAppPolicy(settings),
    },
  });
};

// PATCH /api/settings (legacy compatibility).
export const updateSettings = async (req, res) => {
  const settings = await prisma.$transaction(async (transaction) => {
    const existing = await transaction.platformSettings.findUnique({ where: { settingsKey: "platform" } });
    const unchanged = existing && Object.entries(req.body).every(([key, value]) => JSON.stringify(existing[key]) === JSON.stringify(value));
    const saved = await transaction.platformSettings.upsert({
      where: { settingsKey: "platform" },
      update: { ...req.body, updatedById: req.authUser.id },
      create: { id: "platform", settingsKey: "platform", ...req.body, updatedById: req.authUser.id },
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
  return res.status(200).json({ message: messages.settings.updated, success: true, data: settings });
};

// GET /api/admin/settings (Target Blueprint 3.0 — SUPER_ADMIN only).
export const getTargetAdminSettings = async (req, res) => {
  const saved = await prisma.platformSettings.upsert({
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
  return res.status(200).json(formatTargetAdminSettings(saved));
};

// PATCH /api/admin/settings (Target Blueprint 3.0 — SUPER_ADMIN only).
export const patchTargetAdminSettings = async (req, res) => {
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
    const nextLatest = dbPatch.androidLatestVersionCode ?? existing.androidLatestVersionCode ?? 6;
    const nextMin = dbPatch.androidMinVersionCode ?? existing.androidMinVersionCode ?? 5;
    if (nextMin > nextLatest) {
      dbPatch.androidMinVersionCode = nextLatest;
    }
    const beforeAll = formatTargetAdminSettings(existing);
    const saved = await transaction.platformSettings.update({
      where: { settingsKey: "platform" },
      data: dbPatch,
      include: { updatedBy: { select: { id: true, name: true } } },
    });
    const afterAll = formatTargetAdminSettings(saved);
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
    }

    return afterAll;
  }, { maxWait: 15000, timeout: 60000 });

  return res.status(200).json(formatted);
};
