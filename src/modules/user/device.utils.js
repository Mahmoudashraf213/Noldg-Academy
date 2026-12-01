import { createHash, createHmac, randomBytes } from "crypto";
import { prisma } from "../../../db/index.js";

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

// Resolve a persistent server-hashed device ID (native x-device-id or httpOnly browser cookie),
// falling back to IP+UA only for non-HTTP unit-test harnesses without request headers.
export const getClientDeviceInfo = (req, res) => {
  const ipAddress = req.ip || req.socket?.remoteAddress || "unknown";
  const userAgent = req.get?.("user-agent") || "unknown";
  const label = deriveDeviceLabel(userAgent);

  const isNative = req.get?.("x-client") === "native";
  const nativeDeviceId = isNative ? req.get?.("x-device-id")?.trim() : undefined;
  if (nativeDeviceId && nativeDeviceId.length <= 255) {
    return { deviceId: hashDeviceToken(`native:${nativeDeviceId}`), ipAddress, userAgent, label };
  }

  const cookies = parseCookies(req);
  const existingCookie = cookies[DEVICE_COOKIE_NAME];
  if (existingCookie && /^[A-Za-z0-9_-]{16,128}$/.test(existingCookie)) {
    return { deviceId: hashDeviceToken(`web:${existingCookie}`), ipAddress, userAgent, label };
  }

  if (req.headers && res?.cookie) {
    const freshToken = randomBytes(32).toString("base64url");
    res.cookie(DEVICE_COOKIE_NAME, freshToken, deviceCookieOptions());
    return { deviceId: hashDeviceToken(`web:${freshToken}`), ipAddress, userAgent, label };
  }

  const deviceId = createHash("sha256").update(`${ipAddress}|${userAgent}`).digest("hex");
  return { deviceId, ipAddress, userAgent, label };
};

// Use one registered device per account unless the environment sets another limit.
export const getDeviceLimit = () => {
  const deviceLimit = Number.parseInt(process.env.MAX_DEVICES_PER_USER, 10);
  return Number.isInteger(deviceLimit) && deviceLimit > 0 ? deviceLimit : 1;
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
