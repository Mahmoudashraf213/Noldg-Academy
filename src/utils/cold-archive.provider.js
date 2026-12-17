import { Readable } from "stream";
import { S3Client, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { AppError } from "./appError.js";
import { messages } from "./constant/messages.js";

const DEFAULT_ARCHIVE_PREFIX = "noldg-archive";
const DEFAULT_DOWNLOAD_TTL_SECONDS = 600;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 3600;
const MULTIPART_PART_BYTES = 10 * 1024 * 1024; // 10 MB parts to keep server RAM low

let cachedClient = null;
let cachedSignature = "";
let testDriver = null;

export const __setColdArchiveDriverForTest = (driver) => {
  testDriver = driver || null;
};

const detectProviderLabel = (endpoint, explicitLabel) => {
  if (explicitLabel) return explicitLabel.trim().toLowerCase();
  const lower = String(endpoint || "").toLowerCase();
  if (lower.includes("backblazeb2.com")) return "backblaze-b2";
  if (lower.includes("r2.cloudflarestorage.com")) return "cloudflare-r2";
  if (lower.includes("amazonaws.com")) return "aws-s3";
  return "s3-compatible";
};

const inferRegion = (endpoint, explicitRegion) => {
  if (explicitRegion) return explicitRegion.trim();
  const lower = String(endpoint || "").toLowerCase();
  if (lower.includes("r2.cloudflarestorage.com")) return "auto";
  const b2Match = lower.match(/s3\.([a-z0-9-]+)\.backblazeb2\.com/i);
  if (b2Match?.[1]) return b2Match[1];
  const awsMatch = lower.match(/s3\.([a-z0-9-]+)\.amazonaws\.com/i);
  if (awsMatch?.[1]) return awsMatch[1];
  return "us-east-1";
};

export const getColdArchiveConfig = () => {
  const endpoint = (process.env.ARCHIVE_S3_ENDPOINT || "").trim().replace(/\/+$/, "");
  const bucket = (process.env.ARCHIVE_S3_BUCKET || "").trim();
  const accessKeyId = (process.env.ARCHIVE_S3_ACCESS_KEY || "").trim();
  const secretAccessKey = (process.env.ARCHIVE_S3_SECRET_KEY || "").trim();
  const region = inferRegion(endpoint, process.env.ARCHIVE_S3_REGION);
  const provider = detectProviderLabel(endpoint, process.env.ARCHIVE_S3_PROVIDER);
  const prefix = sanitizeSegment(process.env.ARCHIVE_S3_PREFIX || DEFAULT_ARCHIVE_PREFIX, DEFAULT_ARCHIVE_PREFIX);
  const forcePathStyle = (process.env.ARCHIVE_FORCE_PATH_STYLE || "true").trim().toLowerCase() !== "false";
  const rawTtl = Number(process.env.ARCHIVE_DOWNLOAD_TTL_SECONDS || DEFAULT_DOWNLOAD_TTL_SECONDS);
  const downloadTtlSeconds = Number.isFinite(rawTtl)
    ? Math.max(MIN_TTL_SECONDS, Math.min(MAX_TTL_SECONDS, Math.floor(rawTtl)))
    : DEFAULT_DOWNLOAD_TTL_SECONDS;
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region,
    provider,
    prefix,
    forcePathStyle,
    downloadTtlSeconds,
  };
};

export const isColdArchiveConfigured = () => {
  const mode = (process.env.VIDEO_COLD_ARCHIVE_ENABLED || "").trim().toLowerCase();
  if (mode === "false" || mode === "0" || mode === "off") return false;
  const cfg = getColdArchiveConfig();
  return Boolean(cfg.endpoint && cfg.bucket && cfg.accessKeyId && cfg.secretAccessKey);
};

// Keep Arabic/English human-readable folder names while stripping path-traversal and unsafe characters.
export const sanitizeSegment = (raw, fallback = "item") => {
  const cleaned = String(raw || "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\.\.+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return cleaned || fallback;
};

const shortTag = (id) => {
  const raw = String(id || "").replace(/[^a-zA-Z0-9_-]/g, "");
  return raw ? raw.slice(-6) : "item";
};

// Build an organized hierarchical S3 object key:
// {prefix}/{teacherName} ({teacherTag})/{trackName} - {subjectName} ({courseTag})/{lessonTitle} ({lessonTag}).{ext}
export const buildLessonArchiveKey = ({
  teacherName,
  teacherId,
  trackName,
  subjectName,
  courseId,
  lessonTitle,
  lessonId,
  extension = "mp4",
  prefix = getColdArchiveConfig().prefix,
}) => {
  const safeExt = String(extension || "mp4").replace(/[^a-zA-Z0-9]/g, "").toLowerCase() || "mp4";
  const safePrefix = sanitizeSegment(prefix, DEFAULT_ARCHIVE_PREFIX);
  const teacherFolder = `${sanitizeSegment(teacherName, "Teacher")} (${shortTag(teacherId)})`;
  const courseLabel = [sanitizeSegment(trackName, ""), sanitizeSegment(subjectName, "")]
    .filter((part) => part && part !== "item")
    .join(" - ") || "Course";
  const courseFolder = `${sanitizeSegment(courseLabel, "Course")} (${shortTag(courseId)})`;
  const fileName = `${sanitizeSegment(lessonTitle, "Lesson")} (${shortTag(lessonId)}).${safeExt}`;
  return `${safePrefix}/${teacherFolder}/${courseFolder}/${fileName}`;
};

export const buildArchiveDownloadFileName = (lessonTitle, extension = "mp4") => {
  const safeExt = String(extension || "mp4").replace(/[^a-zA-Z0-9]/g, "").toLowerCase() || "mp4";
  return `${sanitizeSegment(lessonTitle, "lesson")}.${safeExt}`;
};

const getS3Client = (cfg) => {
  const signature = `${cfg.endpoint}|${cfg.region}|${cfg.accessKeyId}|${cfg.forcePathStyle}`;
  if (cachedClient && cachedSignature === signature) return cachedClient;
  cachedClient = new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint,
    forcePathStyle: cfg.forcePathStyle,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
  });
  cachedSignature = signature;
  return cachedClient;
};

const toNodeReadable = (body) => {
  if (!body) throw new Error("Empty video stream for cold archive.");
  if (typeof body.pipe === "function") return body;
  if (typeof body.getReader === "function") return Readable.fromWeb(body);
  if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === "string") {
    return Readable.from([body]);
  }
  throw new Error("Unsupported stream body for cold archive.");
};

// Stream a video directly into S3-compatible cold archive without buffering the full file in RAM.
export const archiveStreamToColdStorage = async ({
  key,
  body,
  contentType = "video/mp4",
  metadata = {},
}) => {
  const cfg = getColdArchiveConfig();
  if (!isColdArchiveConfigured()) {
    throw new AppError(messages.error.invalidRequest, 503, "ARCHIVE_PROVIDER_UNCONFIGURED");
  }
  if (testDriver?.upload) {
    return testDriver.upload({ key, body, contentType, metadata, cfg });
  }

  const client = getS3Client(cfg);
  const stream = toNodeReadable(body);
  let bytesRead = 0;
  stream.on("data", (chunk) => {
    bytesRead += chunk.length;
  });

  const safeMetadata = Object.fromEntries(
    Object.entries(metadata)
      .filter(([, value]) => value !== undefined && value !== null && String(value).trim())
      .map(([k, value]) => [
        k.toLowerCase().replace(/[^a-z0-9-]/g, ""),
        encodeURIComponent(String(value).slice(0, 200)),
      ])
      .filter(([k]) => Boolean(k))
  );

  const upload = new Upload({
    client,
    params: {
      Bucket: cfg.bucket,
      Key: key,
      Body: stream,
      ContentType: contentType,
      Metadata: safeMetadata,
    },
    partSize: MULTIPART_PART_BYTES,
    queueSize: 2,
    leavePartsOnError: false,
  });

  const result = await upload.done();

  let verifiedSize = bytesRead;
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: key }));
    if (Number.isFinite(head.ContentLength) && head.ContentLength > 0) {
      verifiedSize = head.ContentLength;
    }
  } catch {
    // Keep streamed byte count if HEAD is unavailable on custom S3 proxy.
  }

  if (verifiedSize <= 0) {
    throw new Error("Cold archive upload produced an empty object.");
  }

  return {
    provider: cfg.provider,
    bucket: cfg.bucket,
    key,
    sizeBytes: verifiedSize,
    contentType,
    ...(result?.ETag ? { etag: String(result.ETag).replace(/"/g, "") } : {}),
    archivedAt: new Date().toISOString(),
    status: "archived",
  };
};

// Generate a short-lived presigned GET URL for teacher/admin download or Bunny server-to-server restore.
export const signColdArchiveDownloadUrl = async ({
  key,
  bucketOverride,
  fileName,
  expiresInSeconds,
  asAttachment = false,
}) => {
  const cfg = getColdArchiveConfig();
  if (!isColdArchiveConfigured()) {
    throw new AppError(messages.error.invalidRequest, 503, "ARCHIVE_PROVIDER_UNCONFIGURED");
  }
  const bucket = bucketOverride || cfg.bucket;
  const ttl = Number.isFinite(Number(expiresInSeconds))
    ? Math.max(MIN_TTL_SECONDS, Math.min(MAX_TTL_SECONDS, Math.floor(Number(expiresInSeconds))))
    : cfg.downloadTtlSeconds;

  if (testDriver?.signDownload) {
    return testDriver.signDownload({ bucket, key, fileName, expiresInSeconds: ttl, asAttachment, cfg });
  }

  const client = getS3Client(cfg);
  const disposition = asAttachment && fileName
    ? `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`
    : undefined;

  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ...(disposition ? { ResponseContentDisposition: disposition } : {}),
  });

  const url = await getSignedUrl(client, command, { expiresIn: ttl });
  return {
    url,
    expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
  };
};

export const deleteColdArchiveObject = async ({ key, bucketOverride }) => {
  const cfg = getColdArchiveConfig();
  if (!isColdArchiveConfigured() || !key) return { result: "skipped" };
  const bucket = bucketOverride || cfg.bucket;
  if (testDriver?.remove) {
    return testDriver.remove({ bucket, key, cfg });
  }
  const client = getS3Client(cfg);
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  return { result: "ok" };
};
