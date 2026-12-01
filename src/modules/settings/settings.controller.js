import { prisma } from "../../../db/index.js";
import { messages } from "../../utils/constant/messages.js";
import { roles } from "../../utils/constant/enum.js";
import { fanoutNotification } from "../notification/notification.utils.js";

const publicSettingsSelect = {
  platformName: true,
  supportEmail: true,
  supportPhone: true,
  socialLinks: true,
  paymentInstructions: true,
  orderExpiryHours: true,
  quizUnlockWatchPercentage: true,
};

const adminSettingsSelect = { ...publicSettingsSelect, maxOpenOrdersPerStudent: true, maxDevicesPerStudent: true };

export const getAdminSettings = async (req, res) => {
  const settings = await prisma.platformSettings.upsert({ where: { settingsKey: "platform" }, update: {}, create: { id: "platform", settingsKey: "platform" }, select: adminSettingsSelect });
  return res.status(200).json({ message: messages.settings.fetchedSuccessfully, success: true, data: settings });
};

// Reuse the platform singleton without exposing commission or infrastructure settings.
export const getSettings = async (req, res) => {
  const settings = await prisma.platformSettings.upsert({
    where: { settingsKey: "platform" },
    update: {},
    create: { id: "platform", settingsKey: "platform" },
    select: publicSettingsSelect,
  });
  return res.status(200).json({
    message: messages.settings.fetchedSuccessfully,
    success: true,
    data: {
      ...settings,
      supportWhatsappNumber: settings.supportPhone || null,
    },
  });
};

export const updateSettings = async (req, res) => {
  const settings = await prisma.$transaction(async (transaction) => {
    const existing = await transaction.platformSettings.findUnique({ where: { settingsKey: "platform" } });
    const unchanged = existing && Object.entries(req.body).every(([key, value]) => JSON.stringify(existing[key]) === JSON.stringify(value));
    const saved = await transaction.platformSettings.upsert({
      where: { settingsKey: "platform" },
      update: req.body,
      create: { id: "platform", settingsKey: "platform", ...req.body },
    });
    if (!unchanged) await transaction.auditLog.create({ data: { actorId: req.authUser.id, action: "settings_updated", entityType: "platform_settings", entityId: saved.id, details: { before: Object.fromEntries(Object.keys(req.body).map((key) => [key, existing?.[key] ?? null])), after: Object.fromEntries(Object.keys(req.body).map((key) => [key, saved[key]])) } } });
    if (!unchanged) await fanoutNotification({
      managerRoles: [roles.SUPER_ADMIN], type: "settings_updated", title: "Platform settings updated",
      body: Object.keys(req.body).join(", "), entityId: saved.id,
      eventKey: `settings_updated:${saved.updatedAt.toISOString()}`,
    }, transaction);
    return Object.fromEntries(Object.keys(adminSettingsSelect).map((key) => [key, saved[key]]));
  }, { maxWait: 15000, timeout: 60000 });
  return res.status(200).json({ message: messages.settings.updated, success: true, data: settings });
};
