const DEFAULT_RELEASES_REPO = "Abda11a20/noldg-academy-app";
const DEFAULT_FALLBACK_VERSION_CODE = 14;
const DEFAULT_FALLBACK_VERSION_NAME = "1.0.13";
const CACHE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 4_000;

let cachedRelease = null;
let cachedAt = 0;

const parsePositiveInt = (value) => {
  const num = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(num) && num >= 1 && num <= 999999 ? num : null;
};

const getFallbackRelease = () => {
  const versionCode =
    parsePositiveInt(process.env.ANDROID_PUBLISHED_VERSION_CODE) ?? DEFAULT_FALLBACK_VERSION_CODE;
  const rawName = (process.env.ANDROID_PUBLISHED_VERSION_NAME || "").trim();
  const versionName = rawName || DEFAULT_FALLBACK_VERSION_NAME;
  const tagName = versionName.startsWith("v") ? versionName : `v${versionName}`;
  return {
    versionCode,
    versionName: versionName.replace(/^v/i, ""),
    tagName,
    publishedAt: null,
    source: "fallback",
  };
};

// Parse `v1.0.X` tags where v1.0.0 => versionCode 1, v1.0.12 => 13, v1.0.13 => 14.
const parseTagRedirectLocation = (location) => {
  if (typeof location !== "string") return null;
  const match = location.match(/\/releases\/tag\/(v(\d+\.\d+\.(\d+)))\s*$/i);
  if (!match) return null;
  const tagName = match[1];
  const versionName = match[2];
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isInteger(patch) || patch < 0) return null;
  return {
    versionCode: patch + 1,
    versionName,
    tagName,
    publishedAt: null,
    source: "live",
  };
};

const parseVersionManifest = (payload) => {
  if (!payload || typeof payload !== "object") return null;
  const versionCode = parsePositiveInt(payload.versionCode);
  const rawName = typeof payload.versionName === "string" ? payload.versionName.trim() : "";
  if (!versionCode || !rawName) return null;
  const versionName = rawName.replace(/^v/i, "");
  const rawTag = typeof payload.tagName === "string" ? payload.tagName.trim() : "";
  const tagName = rawTag || `v${versionName}`;
  const parsedPublishedMs =
    typeof payload.publishedAt === "string" ? Date.parse(payload.publishedAt) : Number.NaN;
  const publishedAt = Number.isFinite(parsedPublishedMs)
    ? new Date(parsedPublishedMs).toISOString()
    : null;
  return { versionCode, versionName, tagName, publishedAt, source: "live" };
};

const withTimeoutSignal = () =>
  typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
    : {};

const fetchLiveRelease = async (fetchImpl) => {
  const repo = (process.env.ANDROID_RELEASES_REPO || DEFAULT_RELEASES_REPO).trim();
  const baseUrl = `https://github.com/${repo}/releases/latest`;

  // Primary: CDN-hosted version.json attached to the latest release (no GitHub API rate limit).
  try {
    const manifestRes = await fetchImpl(`${baseUrl}/download/version.json`, {
      method: "GET",
      headers: { Accept: "application/json" },
      ...withTimeoutSignal(),
    });
    if (manifestRes?.ok) {
      const parsed = parseVersionManifest(await manifestRes.json());
      if (parsed) return parsed;
    }
  } catch {
    // Fall through to redirect inspection.
  }

  // Secondary: inspect the HTTP 302 Location header from /releases/latest (also no API rate limit).
  try {
    const headRes = await fetchImpl(baseUrl, {
      method: "HEAD",
      redirect: "manual",
      ...withTimeoutSignal(),
    });
    const location = headRes?.headers?.get?.("location");
    const parsed = parseTagRedirectLocation(location);
    if (parsed) return parsed;
  } catch {
    // Fall through to safe fallback.
  }

  return null;
};

export const resetPublishedReleaseCache = () => {
  cachedRelease = null;
  cachedAt = 0;
};

/**
 * Resolves the latest actually published Android APK release from the public releases repository.
 * Uses a 60s in-memory cache by default and supports forceRefresh before saving admin settings.
 */
export const resolvePublishedAndroidRelease = async ({
  forceRefresh = false,
  fetchImpl,
} = {}) => {
  const hasCustomFetch = typeof fetchImpl === "function";
  if (!hasCustomFetch && process.env.NODE_ENV === "test") {
    return getFallbackRelease();
  }
  if (!forceRefresh && !hasCustomFetch && cachedRelease && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cachedRelease;
  }

  const live = await fetchLiveRelease(hasCustomFetch ? fetchImpl : fetch);
  const resolved = live ?? getFallbackRelease();
  if (!hasCustomFetch) {
    cachedRelease = resolved;
    cachedAt = Date.now();
  }
  return resolved;
};

export const formatPublicReleaseInfo = (release) =>
  release
    ? {
        versionCode: release.versionCode,
        versionName: release.versionName,
        tagName: release.tagName,
        publishedAt: release.publishedAt ?? null,
      }
    : null;
