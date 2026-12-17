import path from "path";
import { createHash } from "crypto";
import { Prisma } from "@prisma/client";
import { Course, Lesson, prisma } from "../../../db/index.js";
import { queueMediaCleanup } from "../../utils/media-cleanup.js";
import cloudinary from "../../utils/cloud.js";
import {
  createBunnyCollection,
  deleteBunnyVideo,
  downloadBunnyOriginalStream,
} from "./bunny.provider.js";
import {
  archiveStreamToColdStorage,
  buildLessonArchiveKey,
  isColdArchiveConfigured,
} from "../../utils/cold-archive.provider.js";
import { deleteFile } from "../../utils/file-functions.js";
import { lessonStatuses } from "../../utils/constant/enum.js";
import { messages } from "../../utils/constant/messages.js";

const DEFAULT_VIDEO_RETENTION_DAYS = 30;
const DEFAULT_ARCHIVE_BATCH_LIMIT = 2;
const MAX_ARCHIVE_BATCH_LIMIT = 5;

export const resolveArchiveBatchLimit = (override) => {
  const raw = override ?? process.env.ARCHIVE_JOB_BATCH_LIMIT ?? DEFAULT_ARCHIVE_BATCH_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_ARCHIVE_BATCH_LIMIT;
  return Math.min(MAX_ARCHIVE_BATCH_LIMIT, Math.floor(parsed));
};

export const getVideoRetentionDays = async () => {
  try {
    const settings = await prisma.platformSettings?.findUnique?.({
      where: { settingsKey: "platform" },
      select: { videoRetentionDays: true },
    });
    if (settings?.videoRetentionDays && settings.videoRetentionDays >= 1) {
      return settings.videoRetentionDays;
    }
  } catch {
    // Fall back safely when platform settings row is unavailable.
  }
  return DEFAULT_VIDEO_RETENTION_DAYS;
};

export const attachmentId = (attachment) => createHash("sha256").update(attachment.publicId).digest("hex").slice(0, 24);

// Calculate lesson availability from its saved time window and the current server time.
export const isLessonAvailableAt = (lesson, now = new Date()) =>
  lesson.status === lessonStatuses.PUBLISHED &&
  Boolean(lesson.availableFrom && lesson.availableUntil) &&
  lesson.availableFrom <= now &&
  lesson.availableUntil > now;

// Build a clean human-readable Bunny Stream collection title: "Teacher - Track - Subject".
export const buildCourseCollectionName = (course) => {
  const parts = [course?.teacher?.name, course?.track?.name, course?.subject?.name]
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
  return (parts.length ? parts.join(" - ") : `Course ${course?.id || ""}`).slice(0, 120);
};

// Lazily create and persist a Bunny Stream Collection per course so uploads stay organized automatically.
export const ensureCourseBunnyCollection = async (course) => {
  if (!course?.id) return undefined;
  if (course.bunnyCollectionId) return course.bunnyCollectionId;
  try {
    let hydrated = course;
    if (!course.teacher?.name || !course.track?.name || !course.subject?.name) {
      const found = await Course.findUnique?.({
        where: { id: course.id },
        include: {
          teacher: { select: { name: true } },
          track: { select: { name: true } },
          subject: { select: { name: true } },
        },
      });
      if (found) hydrated = found;
    }
    if (hydrated.bunnyCollectionId) return hydrated.bunnyCollectionId;
    const collectionId = await createBunnyCollection({ name: buildCourseCollectionName(hydrated) });
    await Course.update?.({
      where: { id: course.id },
      data: { bunnyCollectionId: collectionId },
    });
    return collectionId;
  } catch {
    // Best-effort organization: never block a video upload if Bunny Collections API has a transient hiccup.
    return undefined;
  }
};

// Remove a protected lesson asset from its configured provider (Bunny Stream or Cloudinary).
export const deleteLessonAsset = async (asset, resourceType) => {
  if (!asset?.publicId) return;

  if (asset.provider === "bunny") {
    await deleteBunnyVideo(asset.publicId, asset.libraryId);
    return;
  }

  await cloudinary.uploader.destroy(asset.publicId, {
    resource_type: resourceType,
    type: "authenticated",
    timeout: 10000,
  });
};

// Remove uploaded media if the matching lesson database change fails.
export const discardUploadedLessonMedia = async (media) => {
  await Promise.allSettled(
    (media?.uploadedAssets ?? []).map(({ asset, resourceType }) =>
      queueMediaCleanup(asset, resourceType).catch(async () => {
        try { await deleteLessonAsset(asset, resourceType); } catch (error) { console.error(messages.error.cleanupFailed, error.code || error.name); }
      })
    )
  );
};

// Upload protected lesson media and always remove the local temporary files.
export const uploadLessonMedia = async (files = {}) => {
  const videoFile = files.video?.[0];
  const attachmentFiles = files.attachments ?? [];
  const uploadedAssets = [];

  try {
    let video;
    if (videoFile) {
      const uploadedVideo = await cloudinary.uploader.upload(videoFile.path, {
        folder: "noldg_academy/lessons/videos",
        resource_type: "video",
        type: "authenticated",
      });
      video = {
        publicId: uploadedVideo.public_id,
        format: uploadedVideo.format,
        duration: uploadedVideo.duration,
      };
      uploadedAssets.push({ asset: video, resourceType: "video" });
    }

    const attachments = [];
    for (const file of attachmentFiles) {
      const uploadedAttachment = await cloudinary.uploader.upload(file.path, {
        folder: "noldg_academy/lessons/attachments",
        resource_type: "raw",
        type: "authenticated",
      });
      const attachment = {
        name: file.originalname,
        publicId: uploadedAttachment.public_id,
        format: uploadedAttachment.format || path.extname(file.originalname).slice(1).toLowerCase(),
        sizeBytes: file.size,
      };
      attachments.push(attachment);
      uploadedAssets.push({ asset: attachment, resourceType: "raw" });
    }

    return { video, attachments, uploadedAssets };
  } catch (error) {
    await discardUploadedLessonMedia({ uploadedAssets });
    throw error;
  } finally {
    for (const file of [videoFile, ...attachmentFiles].filter(Boolean)) {
      try {
        deleteFile(file.path);
      } catch {
        // Ignore temporary-file cleanup errors after the upload attempt.
      }
    }
  }
};

const downloadCloudinaryVideoStream = async (video) => {
  const ext = String(video.format || "mp4").replace(/[^a-zA-Z0-9]/g, "").toLowerCase() || "mp4";
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const url = cloudinary.utils.private_download_url(video.publicId, ext, {
    resource_type: "video",
    type: "authenticated",
    expires_at: expiresAt,
  });
  const response = await globalThis.fetch(url, { method: "GET", signal: AbortSignal.timeout(120000) });
  if (!response.ok || !response.body) {
    throw new Error(`Cloudinary archive download failed with status ${response.status}`);
  }
  return {
    stream: response.body,
    contentType: response.headers?.get?.("content-type") || `video/${ext}`,
    extension: ext,
  };
};

// Stream an expiring lesson video from Bunny or Cloudinary into the organized S3 cold archive before deleting it.
export const archiveLessonVideoToColdStorage = async (lesson) => {
  if (!lesson?.video?.publicId) {
    throw new Error("Lesson has no active video to archive.");
  }
  const source =
    lesson.video.provider === "bunny"
      ? await downloadBunnyOriginalStream(lesson.video.publicId, lesson.video.libraryId)
      : await downloadCloudinaryVideoStream(lesson.video);

  const key = buildLessonArchiveKey({
    teacherName: lesson.course?.teacher?.name,
    teacherId: lesson.course?.teacherId,
    trackName: lesson.course?.track?.name,
    subjectName: lesson.course?.subject?.name,
    courseId: lesson.courseId,
    lessonTitle: lesson.title,
    lessonId: lesson.id,
    extension: source.extension,
  });

  const archived = await archiveStreamToColdStorage({
    key,
    body: source.stream,
    contentType: source.contentType,
    metadata: {
      lessonId: lesson.id,
      courseId: lesson.courseId,
      teacherId: lesson.course?.teacherId || "",
      sourceProvider: lesson.video.provider || "cloudinary",
      sourcePublicId: lesson.video.publicId,
    },
  });

  return {
    ...archived,
    sourceProvider: lesson.video.provider || "cloudinary",
    sourcePublicId: lesson.video.publicId,
    originalFormat: source.extension,
    ...(Number(lesson.video.duration) > 0 ? { duration: Math.round(Number(lesson.video.duration)) } : {}),
  };
};

// Archive (when cold archive keys are set) and delete videos whose availability window ended at least videoRetentionDays ago (default 30).
// Capped per run when archiving so serverless executions never exceed Vercel's timeout on large video files.
export const cleanupExpiredLessonVideos = async ({ maxBatch } = {}) => {
  const retentionDays = await getVideoRetentionDays();
  const retentionCutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const archiveEnabled = isColdArchiveConfigured();
  const batchLimit = resolveArchiveBatchLimit(maxBatch);
  const where = {
    availableUntil: { lte: retentionCutoff },
    video: { not: Prisma.DbNull },
  };
  const lessons = await Lesson.findMany({
    where,
    orderBy: { availableUntil: "asc" },
    ...(archiveEnabled
      ? {
          take: batchLimit,
          include: {
            course: {
              select: {
                id: true,
                teacherId: true,
                teacher: { select: { name: true } },
                track: { select: { name: true } },
                subject: { select: { name: true } },
              },
            },
          },
        }
      : {}),
  });

  let archived = 0;
  let deleted = 0;
  let failed = 0;

  for (const lesson of lessons) {
    let archivedRecord;
    if (archiveEnabled) {
      const alreadyArchivedSameVideo =
        Boolean(lesson.videoArchive?.key) &&
        lesson.videoArchive?.sourcePublicId === lesson.video?.publicId;
      if (alreadyArchivedSameVideo) {
        archivedRecord = { ...lesson.videoArchive, status: "archived" };
      } else {
        try {
          archivedRecord = await archiveLessonVideoToColdStorage(lesson);
        } catch (error) {
          // Fail-safe: NEVER delete the active video if cold-archiving failed; retry on the next pass.
          failed += 1;
          console.error(messages.lesson.videoCleanupFailed, "archive-before-delete", lesson.id, error.message);
          continue;
        }
      }
    }

    const didDetach = await prisma.$transaction(async (transaction) => {
      const detached = await transaction.lesson.updateMany({
        where: {
          id: lesson.id,
          updatedAt: lesson.updatedAt,
          availableUntil: { lte: retentionCutoff },
          video: { equals: lesson.video },
        },
        data: {
          video: Prisma.DbNull,
          ...(archivedRecord ? { videoArchive: archivedRecord } : {}),
        },
      });
      if (detached.count) await queueMediaCleanup(lesson.video, "video", true, transaction);
      return detached.count > 0;
    });
    if (didDetach) {
      deleted += 1;
      if (archivedRecord) archived += 1;
    }
  }

  let remaining = 0;
  if (archiveEnabled && lessons.length >= batchLimit && typeof Lesson.count === "function") {
    try {
      remaining = await Lesson.count({ where });
    } catch {
      remaining = 0;
    }
  }
  return {
    processed: lessons.length,
    archived,
    deleted,
    failed,
    remaining,
    retentionDays,
    archiveEnabled,
    batchLimit,
  };
};

// Run video retention cleanup at startup and once per day.
export const startLessonVideoCleanup = () => {
  const runCleanup = () => {
    cleanupExpiredLessonVideos().catch((error) => {
      console.error(messages.lesson.videoCleanupFailed, error.message);
    });
  };

  runCleanup();
  const cleanupInterval = setInterval(runCleanup, 24 * 60 * 60 * 1000);
  cleanupInterval.unref();
};
