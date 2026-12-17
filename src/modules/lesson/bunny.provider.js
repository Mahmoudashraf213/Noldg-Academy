import { createHash, createHmac, timingSafeEqual } from "crypto";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";

const BUNNY_API_BASE = "https://video.bunnycdn.com";
export const BUNNY_TUS_ENDPOINT = "https://video.bunnycdn.com/tusupload";
export const BUNNY_MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
export const BUNNY_TUS_CHUNK_BYTES = 10 * 1024 * 1024; // 10 MB

export const getBunnyConfig = () => {
  const libraryId = (process.env.BUNNY_STREAM_LIBRARY_ID || "").trim();
  const apiKey = (process.env.BUNNY_STREAM_API_KEY || "").trim();
  const cdnHostname = (process.env.BUNNY_STREAM_CDN_HOSTNAME || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  const tokenKey = (process.env.BUNNY_STREAM_TOKEN_KEY || "").trim();
  const webhookSecret = (process.env.BUNNY_WEBHOOK_SECRET || "").trim();
  const archiveHeaderSecret = (process.env.BUNNY_ARCHIVE_HEADER_SECRET || "").trim();
  const storageZone = (process.env.BUNNY_STREAM_STORAGE_ZONE || "").trim();
  const storageKey = (process.env.BUNNY_STREAM_STORAGE_KEY || "").trim();
  const storageHost = (process.env.BUNNY_STREAM_STORAGE_HOST || "storage.bunnycdn.com")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  return {
    libraryId,
    apiKey,
    cdnHostname,
    tokenKey,
    webhookSecret,
    archiveHeaderSecret,
    storageZone,
    storageKey,
    storageHost,
  };
};

export const isBunnyVideoEnabled = () => {
  const mode = (process.env.VIDEO_PROVIDER || "").trim().toLowerCase();
  const cfg = getBunnyConfig();
  const configured = Boolean(cfg.libraryId && cfg.apiKey && cfg.cdnHostname && cfg.tokenKey);
  if (mode === "cloudinary") return false;
  if (mode === "bunny") return configured;
  // Auto-activate Bunny Stream the moment all 4 required keys are configured.
  return configured;
};

export const mapBunnyVideoStatus = (statusCode) => {
  const code = Number(statusCode);
  if (code === 3 || code === 4) return "ready";
  if (code === 5 || code === 8) return "failed";
  return "processing";
};

export const parseBunnyResolutions = (raw) => {
  if (Array.isArray(raw)) return raw.filter((item) => typeof item === "string" && item.trim());
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
};

export const generateBunnyTusSignature = ({ libraryId, apiKey, expiresAtUnix, videoGuid }) =>
  createHash("sha256")
    .update(`${libraryId}${apiKey}${expiresAtUnix}${videoGuid}`)
    .digest("hex");

// Official BunnyCDN Token Authentication (HMAC-SHA256 HS256- directory token for HLS playlists, chunks, and originals).
export const signBunnyAssetUrl = ({
  videoGuid,
  assetPath = "playlist.m3u8",
  expiresAtUnix,
  cdnHostname = getBunnyConfig().cdnHostname,
  tokenKey = getBunnyConfig().tokenKey,
  scopeToAsset = false,
}) => {
  if (!videoGuid || !cdnHostname || !tokenKey) {
    throw new AppError(messages.learning.videoUnavailable, 503, "VIDEO_UNAVAILABLE");
  }
  const cleanGuid = String(videoGuid).replace(/^\/+|\/+$/g, "");
  const cleanAsset = String(assetPath || "playlist.m3u8").replace(/^\/+/, "");
  const tokenPath = scopeToAsset ? `/${cleanGuid}/${cleanAsset}` : `/${cleanGuid}/`;
  const expires = String(Math.floor(expiresAtUnix));
  const signingData = `token_path=${tokenPath}`;

  const hmac = createHmac("sha256", tokenKey);
  hmac.update(tokenPath);
  hmac.update(expires);
  hmac.update(Buffer.alloc(0));
  hmac.update(signingData);
  const digest = hmac
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const token = `HS256-${digest}`;
  const encodedPath = encodeURIComponent(tokenPath);
  return `https://${cdnHostname}/bcdn_token=${token}&token_path=${encodedPath}&expires=${expires}/${cleanGuid}/${cleanAsset}`;
};

export const signBunnyHlsUrl = (options) =>
  signBunnyAssetUrl({ ...options, assetPath: "playlist.m3u8" });

export const signBunnyThumbnailUrl = (options) =>
  signBunnyAssetUrl({
    ...options,
    assetPath: options.thumbnailFileName || "thumbnail.jpg",
    scopeToAsset: true,
  });

const safeStringEqual = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
};

export const verifyBunnyWebhookAuth = (req, rawBody = "") => {
  const cfg = getBunnyConfig();
  const signatureHeader =
    req.headers?.["x-bunnystream-signature"] || req.headers?.["X-BunnyStream-Signature"];
  if (typeof signatureHeader === "string" && signatureHeader.trim() && cfg.apiKey) {
    const expectedHex = createHmac("sha256", cfg.apiKey).update(rawBody).digest("hex");
    const expectedBase64 = createHmac("sha256", cfg.apiKey).update(rawBody).digest("base64");
    const provided = signatureHeader.trim();
    if (safeStringEqual(provided.toLowerCase(), expectedHex.toLowerCase()) || safeStringEqual(provided, expectedBase64)) {
      return true;
    }
  }

  const secretCandidate =
    req.headers?.["x-webhook-secret"] ||
    req.headers?.["X-Webhook-Secret"] ||
    req.query?.secret;
  if (typeof secretCandidate === "string" && cfg.webhookSecret) {
    return safeStringEqual(secretCandidate.trim(), cfg.webhookSecret);
  }
  return false;
};

let fetchImpl = (...args) => globalThis.fetch(...args);

export const __setBunnyFetchForTest = (fn) => {
  fetchImpl = fn || ((...args) => globalThis.fetch(...args));
};

// Create an organized Bunny Stream Collection folder (e.g., "Teacher - Track - Subject").
export const createBunnyCollection = async ({ name, libraryIdOverride }) => {
  const cfg = getBunnyConfig();
  const libraryId = String(libraryIdOverride || cfg.libraryId || "").trim();
  if (!libraryId || !cfg.apiKey) {
    throw new AppError(messages.error.invalidRequest, 503, "VIDEO_PROVIDER_UNCONFIGURED");
  }
  const response = await fetchImpl(
    `${BUNNY_API_BASE}/library/${encodeURIComponent(libraryId)}/collections`,
    {
      method: "POST",
      headers: {
        AccessKey: cfg.apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ name: String(name || "Course").slice(0, 120) }),
      signal: AbortSignal.timeout(10000),
    }
  );
  if (!response.ok) {
    throw new Error(`Bunny collection create failed with status ${response.status}`);
  }
  const payload = await response.json();
  const guid = payload?.guid || payload?.id;
  if (!guid) throw new Error("Bunny collection response missing guid");
  return String(guid);
};

export const createBunnyVideoSlot = async ({ title, collectionId, expiresInSeconds = 3600 }) => {
  const cfg = getBunnyConfig();
  if (!cfg.libraryId || !cfg.apiKey) {
    throw new AppError(messages.error.invalidRequest, 503, "VIDEO_PROVIDER_UNCONFIGURED");
  }
  const body = {
    title: String(title || "Lesson video").slice(0, 200),
    ...(collectionId ? { collectionId: String(collectionId) } : {}),
  };
  const response = await fetchImpl(`${BUNNY_API_BASE}/library/${encodeURIComponent(cfg.libraryId)}/videos`, {
    method: "POST",
    headers: {
      AccessKey: cfg.apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new AppError(messages.error.invalidRequest, 502, "UPLOAD_PROVIDER_ERROR");
  }
  const payload = await response.json();
  const guid = payload?.guid;
  if (!guid) {
    throw new AppError(messages.error.invalidRequest, 502, "UPLOAD_PROVIDER_ERROR");
  }
  const expiresAtUnix = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const authorizationSignature = generateBunnyTusSignature({
    libraryId: cfg.libraryId,
    apiKey: cfg.apiKey,
    expiresAtUnix,
    videoGuid: guid,
  });
  return {
    guid,
    libraryId: cfg.libraryId,
    url: BUNNY_TUS_ENDPOINT,
    headers: {
      AuthorizationSignature: authorizationSignature,
      AuthorizationExpire: String(expiresAtUnix),
      VideoId: guid,
      LibraryId: String(cfg.libraryId),
    },
    expiresAt: new Date(expiresAtUnix * 1000).toISOString(),
  };
};

// Trigger a server-to-server import directly from a short-lived presigned cold-archive URL into Bunny Stream.
export const fetchBunnyVideoFromUrl = async ({ sourceUrl, title, collectionId, libraryIdOverride }) => {
  const cfg = getBunnyConfig();
  const libraryId = String(libraryIdOverride || cfg.libraryId || "").trim();
  if (!libraryId || !cfg.apiKey || !sourceUrl) {
    throw new AppError(messages.error.invalidRequest, 503, "VIDEO_PROVIDER_UNCONFIGURED");
  }
  const query = collectionId ? `?collectionId=${encodeURIComponent(String(collectionId))}` : "";
  const response = await fetchImpl(
    `${BUNNY_API_BASE}/library/${encodeURIComponent(libraryId)}/videos/fetch${query}`,
    {
      method: "POST",
      headers: {
        AccessKey: cfg.apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        url: sourceUrl,
        title: String(title || "Restored lesson video").slice(0, 200),
      }),
      signal: AbortSignal.timeout(20000),
    }
  );
  if (!response.ok) {
    throw new AppError(messages.error.invalidRequest, 502, "VIDEO_RESTORE_FAILED");
  }
  const payload = await response.json();
  const guid = payload?.id || payload?.guid;
  if (!guid) {
    throw new AppError(messages.error.invalidRequest, 502, "VIDEO_RESTORE_FAILED");
  }
  return {
    provider: "bunny",
    libraryId,
    publicId: String(guid),
    format: "m3u8",
    status: "processing",
  };
};

export const fetchBunnyVideoMetadata = async (videoGuid, libraryIdOverride) => {
  const cfg = getBunnyConfig();
  const libraryId = String(libraryIdOverride || cfg.libraryId || "").trim();
  if (!libraryId || !cfg.apiKey || !videoGuid) {
    throw new AppError(messages.error.invalidRequest, 400, "UPLOAD_REJECTED");
  }
  const response = await fetchImpl(
    `${BUNNY_API_BASE}/library/${encodeURIComponent(libraryId)}/videos/${encodeURIComponent(videoGuid)}`,
    {
      method: "GET",
      headers: { AccessKey: cfg.apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    }
  );
  if (response.status === 404) {
    throw new AppError(messages.error.invalidRequest, 400, "UPLOAD_REJECTED");
  }
  if (!response.ok) {
    throw new AppError(messages.error.invalidRequest, 502, "UPLOAD_PROVIDER_ERROR");
  }
  const data = await response.json();
  const status = mapBunnyVideoStatus(data?.status);
  const lengthSeconds = Number(data?.length);
  const storageSize = Number(data?.storageSize);
  const availableResolutions = parseBunnyResolutions(data?.availableResolutions);
  return {
    provider: "bunny",
    libraryId,
    publicId: String(data?.guid || videoGuid),
    format: "m3u8",
    status,
    ...(typeof data?.hasOriginal === "boolean" && { hasOriginal: data.hasOriginal }),
    ...(Number.isFinite(lengthSeconds) && lengthSeconds > 0 && { duration: Math.round(lengthSeconds) }),
    ...(Number.isFinite(storageSize) && storageSize > 0 && { bytes: storageSize }),
    ...(availableResolutions.length && { availableResolutions }),
  };
};

const pickHighestMp4Path = (resolutions = []) => {
  const heights = resolutions
    .map((entry) => parseInt(String(entry).replace(/p$/i, ""), 10))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => b - a);
  return heights.length ? `play_${heights[0]}p.mp4` : null;
};

// Pull the original (or highest MP4) stream from Bunny so the archiver can pipe it straight to S3 cold storage.
export const downloadBunnyOriginalStream = async (videoGuid, libraryIdOverride) => {
  const cfg = getBunnyConfig();
  if (!videoGuid) throw new Error("Missing Bunny videoGuid for archiving.");

  // Preferred private path when Bunny Storage Zone credentials are provided (works even with CDN MP4/original disabled).
  if (cfg.storageZone && cfg.storageKey) {
    const storageUrl = `https://${cfg.storageHost}/${encodeURIComponent(cfg.storageZone)}/${encodeURIComponent(videoGuid)}/original`;
    const response = await fetchImpl(storageUrl, {
      method: "GET",
      headers: { AccessKey: cfg.storageKey },
      signal: AbortSignal.timeout(120000),
    });
    if (response.ok && response.body) {
      return {
        stream: response.body,
        contentType: response.headers?.get?.("content-type") || "video/mp4",
        extension: "mp4",
      };
    }
  }

  if (!cfg.cdnHostname || !cfg.tokenKey) {
    throw new Error("Bunny CDN hostname/token key missing for archive download.");
  }

  let candidates = ["original", "play_original.mp4"];
  try {
    const meta = await fetchBunnyVideoMetadata(videoGuid, libraryIdOverride);
    const highestMp4 = pickHighestMp4Path(meta.availableResolutions);
    if (highestMp4) candidates.push(highestMp4);
  } catch {
    // Fall back to standard original candidate paths.
  }

  const primaryOrigin = (process.env.CLIENT_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .find(Boolean);
  const cdnHeaders = {
    ...(primaryOrigin ? { Referer: `${primaryOrigin}/` } : {}),
    ...(cfg.archiveHeaderSecret ? { "x-noldg-archive-key": cfg.archiveHeaderSecret } : {}),
  };

  const expiresAtUnix = Math.floor(Date.now() / 1000) + 300;
  let lastStatus = 404;
  for (const assetPath of candidates) {
    const signedUrl = signBunnyAssetUrl({
      videoGuid,
      assetPath,
      expiresAtUnix,
      cdnHostname: cfg.cdnHostname,
      tokenKey: cfg.tokenKey,
    });
    const response = await fetchImpl(signedUrl, {
      method: "GET",
      ...(Object.keys(cdnHeaders).length ? { headers: cdnHeaders } : {}),
      signal: AbortSignal.timeout(120000),
    });
    if (response.ok && response.body) {
      return {
        stream: response.body,
        contentType: response.headers?.get?.("content-type") || "video/mp4",
        extension: "mp4",
      };
    }
    lastStatus = response.status;
  }

  throw new Error(
    `Unable to download Bunny original video for archiving (last status ${lastStatus}). Enable 'Keep Original Files' or set BUNNY_STREAM_STORAGE_ZONE/KEY.`
  );
};

export const deleteBunnyVideo = async (videoGuid, libraryIdOverride) => {
  const cfg = getBunnyConfig();
  const libraryId = String(libraryIdOverride || cfg.libraryId || "").trim();
  if (!libraryId || !cfg.apiKey || !videoGuid) return { result: "not found" };
  const response = await fetchImpl(
    `${BUNNY_API_BASE}/library/${encodeURIComponent(libraryId)}/videos/${encodeURIComponent(videoGuid)}`,
    {
      method: "DELETE",
      headers: { AccessKey: cfg.apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    }
  );
  if (response.status === 404) return { result: "not found" };
  if (!response.ok) throw new Error(`Bunny delete failed with status ${response.status}`);
  return { result: "ok" };
};
