import cloudinary from "../../utils/cloud.js";
import { getBunnyConfig, signBunnyHlsUrl, signBunnyThumbnailUrl } from "../lesson/bunny.provider.js";

const DEFAULT_VIDEO_URL_TTL_SECONDS = 5 * 60;
const MIN_VIDEO_URL_TTL_SECONDS = 60;
const MAX_VIDEO_URL_TTL_SECONDS = 15 * 60;
const THUMBNAIL_URL_TTL_SECONDS = 15 * 60;

export const getVideoUrlTtlSeconds = () => {
  const raw = Number(process.env.VIDEO_URL_TTL_SECONDS);
  if (!Number.isFinite(raw)) return DEFAULT_VIDEO_URL_TTL_SECONDS;
  return Math.max(MIN_VIDEO_URL_TTL_SECONDS, Math.min(MAX_VIDEO_URL_TTL_SECONDS, Math.floor(raw)));
};

export const getVideoDeliveryMode = () =>
  process.env.VIDEO_DELIVERY_MODE === "hls" ? "hls" : "file";

export const applyNoStoreHeaders = (res) => {
  if (typeof res?.setHeader !== "function") return;
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
};

// Build a short-lived signed video source (Bunny Stream HS256 HLS directory token, or Cloudinary HLS/authenticated stream).
export const createProtectedVideoSource = (video, availableUntil) => {
  const ttlSeconds = getVideoUrlTtlSeconds();
  const cappedMs = Math.min(availableUntil.getTime(), Date.now() + ttlSeconds * 1000);
  const expiresAt = new Date(cappedMs);
  const expiresAtUnix = Math.floor(cappedMs / 1000);

  if (video?.provider === "bunny") {
    const url = signBunnyHlsUrl({ videoGuid: video.publicId, expiresAtUnix });
    return { method: "hls", url, expiresAt };
  }

  const mode = getVideoDeliveryMode();

  if (mode === "hls") {
    const url = cloudinary.url(video.publicId, {
      resource_type: "video",
      type: "authenticated",
      format: "m3u8",
      streaming_profile: process.env.CLOUDINARY_STREAMING_PROFILE || "auto",
      sign_url: true,
      secure: true,
    });
    return { method: "hls", url, expiresAt };
  }

  const url = cloudinary.utils.private_download_url(video.publicId, video.format, {
    resource_type: "video",
    type: "authenticated",
    expires_at: expiresAtUnix,
    attachment: false,
  });
  return { method: "file", url, expiresAt };
};

// Build a short-lived file-scoped thumbnail URL (cannot be reused to access playlist.m3u8).
export const createProtectedThumbnailUrl = (video, availableUntil) => {
  if (video?.provider !== "bunny" || !video?.publicId || video?.status !== "ready") return undefined;
  const cfg = getBunnyConfig();
  if (!cfg.cdnHostname || !cfg.tokenKey) return undefined;
  const nowMs = Date.now();
  const defaultExpiryMs = nowMs + THUMBNAIL_URL_TTL_SECONDS * 1000;
  const untilMs = availableUntil instanceof Date ? availableUntil.getTime() : Number.NaN;
  const cappedMs = Number.isFinite(untilMs) ? Math.min(untilMs, defaultExpiryMs) : defaultExpiryMs;
  if (cappedMs <= nowMs) return undefined;
  return signBunnyThumbnailUrl({
    videoGuid: video.publicId,
    expiresAtUnix: Math.floor(cappedMs / 1000),
    cdnHostname: cfg.cdnHostname,
    tokenKey: cfg.tokenKey,
  });
};

export const formatForensicWatermark = (authUser, sessionId) => {
  const phone = authUser.phone || "";
  const identity = phone ? `****${phone.slice(-4)}` : String(authUser.id || "").slice(-6);
  const sessionTag = sessionId ? ` · #${String(sessionId).slice(-4)}` : "";
  return `${authUser.name} · ${identity}${sessionTag}`;
};
