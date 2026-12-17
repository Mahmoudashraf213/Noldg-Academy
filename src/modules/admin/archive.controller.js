import { Prisma } from "@prisma/client";
import { Lesson } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { getColdArchiveConfig, isColdArchiveConfigured } from "../../utils/cold-archive.provider.js";
import { isBunnyVideoEnabled } from "../lesson/bunny.provider.js";
import { formatVideoArchive } from "../lesson/lesson.controller.js";
import {
  cleanupExpiredLessonVideos,
  getVideoRetentionDays,
  resolveArchiveBatchLimit,
} from "../lesson/lesson.utils.js";
import { messages } from "../../utils/constant/messages.js";

const FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024; // Backblaze B2 / R2 10 GB free allowance
const EXPIRING_SOON_DAYS = 7;

const resolveVideoState = (video, videoArchive) => {
  if (!video?.publicId) return videoArchive?.key ? "archived" : "none";
  if (video.status === "failed") return "failed";
  if (video.status === "processing") return "processing";
  if (video.provider === "bunny" && !(Number(video.duration) > 0)) return "processing";
  return "ready";
};

const toIsoOrNull = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const mapArchiveItem = (lesson) => {
  const videoArchive = formatVideoArchive(lesson.videoArchive);
  if (!videoArchive) return null;
  const course = lesson.course || {};
  return {
    lessonId: lesson.id,
    lessonTitle: lesson.title || "",
    courseId: lesson.courseId,
    subjectName: course.subject?.name || "",
    trackName: course.track?.name || "",
    teacherId: course.teacherId || "",
    teacherName: course.teacher?.name || "",
    availableUntil: toIsoOrNull(lesson.availableUntil),
    videoState: resolveVideoState(lesson.video, lesson.videoArchive),
    videoArchive,
  };
};

const extractTeacherFolder = (archiveKey) => {
  const parts = String(archiveKey || "").split("/").filter(Boolean);
  return parts.length >= 2 ? parts[1] : "";
};

const safeCountLessons = async (where) => {
  if (typeof Lesson.count !== "function") return 0;
  try {
    return await Lesson.count({ where });
  } catch {
    return 0;
  }
};

// Return cold-archive status, summary counters, teacher folders, and paginated archived lessons for super admins.
export const getAdminArchives = async (req, res) => {
  const query = req.validatedQuery || req.query || {};
  const search = String(query.search || "").trim().toLowerCase();
  const statusFilter = ["archived", "restoring"].includes(query.status) ? query.status : "all";
  const teacherIdFilter = String(query.teacherId || "").trim();
  const page = Math.max(1, Math.min(500, Number(query.page) || 1));
  const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));

  const cfg = getColdArchiveConfig();
  const enabled = isColdArchiveConfigured();
  const retentionDays = await getVideoRetentionDays();
  const nowMs = Date.now();
  const retentionCutoff = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000);
  const soonCutoff = new Date(retentionCutoff.getTime() + EXPIRING_SOON_DAYS * 24 * 60 * 60 * 1000);

  const [rawLessons, pendingArchiveCount, expiringSoonCount] = await Promise.all([
    Lesson.findMany({
      where: { videoArchive: { not: Prisma.DbNull } },
      select: {
        id: true,
        title: true,
        courseId: true,
        availableUntil: true,
        video: true,
        videoArchive: true,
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
    }),
    safeCountLessons({ availableUntil: { lte: retentionCutoff }, video: { not: Prisma.DbNull } }),
    safeCountLessons({
      availableUntil: { gt: retentionCutoff, lte: soonCutoff },
      video: { not: Prisma.DbNull },
    }),
  ]);

  const allItems = rawLessons.map(mapArchiveItem).filter(Boolean);
  let archivedCount = 0;
  let restoringCount = 0;
  let totalSizeBytes = 0;
  const teacherMap = new Map();

  for (const item of allItems) {
    if (item.videoArchive.status === "restoring") restoringCount += 1;
    else archivedCount += 1;
    if (Number.isFinite(item.videoArchive.sizeBytes) && item.videoArchive.sizeBytes > 0) {
      totalSizeBytes += item.videoArchive.sizeBytes;
    }
    if (item.teacherId && !teacherMap.has(item.teacherId)) {
      teacherMap.set(item.teacherId, {
        teacherId: item.teacherId,
        teacherName: item.teacherName,
        folderName: extractTeacherFolder(item.videoArchive.key),
        lessonCount: 0,
      });
    }
    if (item.teacherId && teacherMap.has(item.teacherId)) {
      teacherMap.get(item.teacherId).lessonCount += 1;
    }
  }

  const filtered = allItems
    .filter((item) => {
      if (statusFilter !== "all" && item.videoArchive.status !== statusFilter) return false;
      if (teacherIdFilter && item.teacherId !== teacherIdFilter) return false;
      if (!search) return true;
      const haystack = [
        item.lessonTitle,
        item.teacherName,
        item.subjectName,
        item.trackName,
        item.videoArchive.key,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(search);
    })
    .sort((a, b) => {
      const timeA = Date.parse(a.videoArchive.archivedAt || "") || 0;
      const timeB = Date.parse(b.videoArchive.archivedAt || "") || 0;
      return timeB - timeA;
    });

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * limit;
  const items = filtered.slice(start, start + limit);
  const teachers = Array.from(teacherMap.values()).sort((a, b) =>
    a.teacherName.localeCompare(b.teacherName)
  );

  return res.status(200).json({
    success: true,
    message: messages.lesson.fetchedSuccessfully,
    data: {
      config: {
        enabled,
        provider: cfg.provider,
        bucket: cfg.bucket || null,
        endpoint: cfg.endpoint || null,
        region: cfg.region,
        prefix: cfg.prefix,
        videoRetentionDays: retentionDays,
        bunnyEnabled: isBunnyVideoEnabled(),
        freeTierBytes: FREE_TIER_BYTES,
        batchLimit: resolveArchiveBatchLimit(),
      },
      summary: {
        archivedCount,
        restoringCount,
        totalSizeBytes,
        pendingArchiveCount,
        expiringSoonCount,
      },
      teachers,
      items,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
    },
  });
};

// Manually process one bounded batch of expired videos into the configured cold archive.
export const runAdminArchiveJob = async (_req, res, next) => {
  if (!isColdArchiveConfigured()) {
    return next(new AppError(messages.error.invalidRequest, 503, "ARCHIVE_PROVIDER_UNCONFIGURED"));
  }
  const result = await cleanupExpiredLessonVideos();
  return res.status(200).json({
    success: true,
    message: messages.app.jobCompleted,
    data: result,
  });
};
