import { createHash, createHmac, randomBytes } from "crypto";
import { prisma } from "../../../db/index.js";
import { deviceStatuses } from "../../utils/constant/enum.js";
import { normalizePhone } from "../../utils/phone.js";

const DEVICE_COOKIE_NAME = "noldgDevice";
const DEVICE_COOKIE_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

const BROWSER_HINTS = [
  ["edg", "Edge"],
  ["chrome", "Chrome"],
  ["firefox", "Firefox"],
  ["safari", "Safari"],
];

const OS_HINTS = [
  ["windows", "Windows"],
  ["android", "Android"],
  ["iphone", "iPhone"],
  ["ipad", "iPad"],
  ["mac os", "macOS"],
  ["linux", "Linux"],
];

// Parse request cookies cleanly without adding an extra middleware dependency.
export const parseCookies = (req) =>
  Object.fromEntries(
    (req?.headers?.cookie || "")
      .split(";")
      .map((part) => {
        const index = part.indexOf("=");
        if (index <= 0) return null;
        return [part.slice(0, index).trim(), part.slice(index + 1).trim()];
      })
      .filter(Boolean)
  );

// Derive a human-readable, safe browser/OS label from a User-Agent string.
export const deriveDeviceLabel = (userAgent) => {
  const normalized = String(userAgent || "").trim().toLowerCase();
  if (!normalized || normalized === "unknown") return "Registered device";
  const browser = BROWSER_HINTS.find(([needle]) => normalized.includes(needle))?.[1];
  const os = OS_HINTS.find(([needle]) => normalized.includes(needle))?.[1];
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || "Registered device";
};

const devicePepper = () => process.env.DEVICE_PEPPER || process.env.SECRET_KEY || "noldg-device-pepper";

export const hashDeviceToken = (rawToken) =>
  createHmac("sha256", devicePepper()).update(`device:${rawToken}`).digest("hex");

const deviceCookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  path: "/api",
  maxAge: DEVICE_COOKIE_LIFETIME_MS,
});

// Sanitize a native client's reported hardware model label (e.g. "OPPO CPH2525 · Android 14").
export const sanitizeNativeDeviceLabel = (raw) => {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[^A-Za-z0-9._+/()\- ·]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return cleaned.length >= 2 ? cleaned : null;
};

// Resolve a persistent server-hashed device ID (native x-device-id or httpOnly browser cookie),
// falling back to IP+UA only for non-HTTP unit-test harnesses without request headers.
export const getClientDeviceInfo = (req, res) => {
  const ipAddress = req.ip || req.socket?.remoteAddress || "unknown";
  const userAgent = req.get?.("user-agent") || "unknown";
  const fallbackLabel = deriveDeviceLabel(userAgent);

  const isNative = req.get?.("x-client") === "native";
  const label = (isNative && sanitizeNativeDeviceLabel(req.get?.("x-device-label"))) || fallbackLabel;
  const nativeDeviceId = isNative ? req.get?.("x-device-id")?.trim() : undefined;
  if (nativeDeviceId && nativeDeviceId.length <= 255) {
    const rawLegacyId = req.get?.("x-legacy-device-id")?.trim();
    const legacyDeviceId =
      rawLegacyId &&
      rawLegacyId.length >= 8 &&
      rawLegacyId.length <= 255 &&
      rawLegacyId !== nativeDeviceId
        ? hashDeviceToken(`native:${rawLegacyId}`)
        : undefined;
    return {
      deviceId: hashDeviceToken(`native:${nativeDeviceId}`),
      ...(legacyDeviceId && { legacyDeviceId }),
      ipAddress,
      userAgent,
      label,
      clientType: "native",
    };
  }

  const cookies = parseCookies(req);
  const existingCookie = cookies[DEVICE_COOKIE_NAME];
  if (existingCookie && /^[A-Za-z0-9_-]{16,128}$/.test(existingCookie)) {
    return { deviceId: hashDeviceToken(`web:${existingCookie}`), ipAddress, userAgent, label, clientType: "web" };
  }

  if (req.headers && res?.cookie) {
    const freshToken = randomBytes(32).toString("base64url");
    res.cookie(DEVICE_COOKIE_NAME, freshToken, deviceCookieOptions());
    return { deviceId: hashDeviceToken(`web:${freshToken}`), ipAddress, userAgent, label, clientType: "web" };
  }

  const deviceId = createHash("sha256").update(`${ipAddress}|${userAgent}`).digest("hex");
  return { deviceId, ipAddress, userAgent, label, clientType: isNative ? "native" : "web" };
};

export const normalizeDeviceClientType = (value) => (value === "native" ? "native" : "web");

// Format a registered device record consistently across student and admin endpoints.
export const formatRegisteredDevice = (device, activeDeviceId) => ({
  id: device.id,
  label: device.label || deriveDeviceLabel(device.userAgent),
  clientType: normalizeDeviceClientType(device.clientType),
  firstSeenAt: (device.createdAt || device.lastSeenAt || new Date()).toISOString(),
  lastSeenAt: (device.lastSeenAt || device.createdAt || new Date()).toISOString(),
  current: Boolean(
    activeDeviceId &&
      device.deviceId === activeDeviceId &&
      device.status === deviceStatuses.ACTIVE &&
      !device.revokedAt
  ),
});

export const WEB_DEVICE_AUTO_SWITCH_ACTION = "student_device_auto_switched";

// Allow a bounded number of automatic web browser switches per rolling window
// (e.g. after clearing browser cookies) while single-session eviction protects against sharing.
export const getWebAutoSwitchPolicy = () => {
  const parsedMax = Number.parseInt(process.env.MAX_WEB_DEVICE_SWITCHES_PER_WINDOW, 10);
  const parsedWindow = Number.parseInt(process.env.WEB_DEVICE_SWITCH_WINDOW_DAYS, 10);
  return {
    maxAutoSwitches: Number.isInteger(parsedMax) && parsedMax >= 0 ? parsedMax : 3,
    windowDays: Number.isInteger(parsedWindow) && parsedWindow > 0 ? parsedWindow : 30,
  };
};

// Use one registered device per account unless the environment sets another limit.
export const getDeviceLimit = () => {
  const deviceLimit = Number.parseInt(process.env.MAX_DEVICES_PER_USER, 10);
  return Number.isInteger(deviceLimit) && deviceLimit > 0 ? deviceLimit : 1;
};

// Optional multi-device allowlist strictly for Google Play / App Store reviewer demo accounts.
export const isPlayReviewDemoPhone = (phone) => {
  const raw = (process.env.PLAY_REVIEW_DEMO_PHONES || "").trim();
  const target = normalizePhone(phone);
  if (!raw || !target) return false;
  const allowlist = raw
    .split(",")
    .map((entry) => normalizePhone(entry.trim()))
    .filter(Boolean);
  return allowlist.includes(target);
};

// Prefer the live platform setting for student device count, falling back cleanly to the default.
export const getMaxDevicesForStudent = async (db = prisma) => {
  if (typeof db?.platformSettings?.findUnique === "function") {
    const settings = await db.platformSettings.findUnique({
      where: { settingsKey: "platform" },
      select: { maxDevicesPerStudent: true },
    });
    if (Number.isInteger(settings?.maxDevicesPerStudent) && settings.maxDevicesPerStudent > 0) {
      return settings.maxDevicesPerStudent;
    }
  }
  return getDeviceLimit();
};
