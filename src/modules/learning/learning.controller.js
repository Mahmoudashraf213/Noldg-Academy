import { Prisma } from "@prisma/client";
import { Lesson, LessonProgress, PlaybackSession, prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { attachmentId } from "../lesson/lesson.utils.js";
import { normalizeLessonChapters } from "../lesson/lesson.controller.js";
import {
  applyNoStoreHeaders,
  createProtectedThumbnailUrl,
  createProtectedVideoSource,
  formatForensicWatermark,
} from "./video-delivery.utils.js";
import { messages } from "../../utils/constant/messages.js";
import { lessonStatuses, productTypes, roles, teacherApprovalStatuses } from "../../utils/constant/enum.js";
import {
  assertLessonPlaybackAccess,
  formatLessonProgress,
  getActivePlaybackSession,
  getWatchRequirement,
  heartbeatIntervalSeconds,
  maximumHeartbeatGapSeconds,
  mergeWatchedRanges,
  playbackLeaseMs,
} from "./learning.utils.js";

const studentLessonWhere = (studentId, trackId, { requireStartedFree = false } = {}) => ({
  status: lessonStatuses.PUBLISHED,
  course: { is: { trackId } },
  OR: [
    requireStartedFree ? { isFree: true, progress: { some: { studentId } } } : { isFree: true },
    { product: { is: { accesses: { some: { studentId } } } } },
    { productLinks: { some: { product: { is: { type: productTypes.PACKAGE, accesses: { some: { studentId } } } } } } },
  ],
});

const studentLessonSelect = (studentId) => ({
  id: true, courseId: true, title: true, description: true, type: true, isFree: true,
  prerequisiteLessonId: true,
  availableFrom: true, availableUntil: true, video: true, attachments: true, chapters: true,
  product: { select: { id: true } },
  progress: { where: { studentId }, select: { videoPublicId: true, durationSeconds: true, watchedSeconds: true, lastPosition: true } },
  course: {
    select: {
      id: true,
      teacherId: true,
      teacher: { select: { id: true, name: true } },
      subject: { select: { id: true, name: true } },
    },
  },
  assessments: { where: { type: "quiz", status: "published" }, select: { id: true, opensAt: true, closesAt: true, requiredWatchPercentage: true }, take: 1 },
});

const attachmentMimeType = (attachment) => {
  if (typeof attachment.mimeType === "string" && attachment.mimeType) return attachment.mimeType;
  const format = String(attachment.format || "").toLowerCase();
  if (format === "pdf") return "application/pdf";
  if (format === "png") return "image/png";
  if (format === "jpg" || format === "jpeg") return "image/jpeg";
  return "application/octet-stream";
};

const formatStudentLesson = (lesson, now) => {
  const current = lesson.progress.find((item) => item.videoPublicId === lesson.video?.publicId && item.durationSeconds === Number(lesson.video?.duration));
  const quizThreshold = lesson.assessments?.[0]?.requiredWatchPercentage ?? 75;
  const progress = formatLessonProgress(current, lesson, quizThreshold);
  const teacherId = lesson.course.teacher?.id ?? lesson.course.teacherId;
  const teacherName = lesson.course.teacher?.name ?? "";
  const courseId = lesson.course.id ?? lesson.courseId;
  const courseName = lesson.course.subject?.name ?? "";
  return {
    id: lesson.id,
    courseId,
    teacherId,
    subject: lesson.course.subject,
    teacher: { id: teacherId, name: teacherName },
    course: { id: courseId, name: courseName },
    title: lesson.title,
    description: lesson.description,
    kind: lesson.type,
    availableFrom: lesson.availableFrom,
    availableUntil: lesson.availableUntil,
    availability: lesson.availableFrom > now ? "upcoming" : lesson.availableUntil <= now ? "ended" : "available",
    serverNow: now,
    access: lesson.isFree ? "free" : "owned",
    ...(lesson.product?.id ? { productId: lesson.product.id } : {}),
    progress: {
      watchedPercent: progress.watchedPercentage,
      thresholdReached: progress.thresholdReached,
      lastPositionSeconds: progress.lastPosition,
    },
    attachments: (lesson.attachments ?? []).map((attachment) => ({
      id: attachmentId(attachment),
      name: attachment.name,
      size: attachment.sizeBytes ?? 0,
      sizeBytes: attachment.sizeBytes ?? null,
      type: attachmentMimeType(attachment),
    })),
    chapters: normalizeLessonChapters(lesson.chapters),
    quiz: {
      available:
        progress.thresholdReached &&
        lesson.availableFrom <= now &&
        lesson.availableUntil > now &&
        lesson.assessments.length > 0 &&
        (!lesson.assessments[0].opensAt || lesson.assessments[0].opensAt <= now) &&
        (!lesson.assessments[0].closesAt || lesson.assessments[0].closesAt > now),
      ...(lesson.assessments[0] && { id: lesson.assessments[0].id }),
    },
    prerequisiteLessonId: lesson.prerequisiteLessonId ?? null,
  };
};

export const getMyLessons = async (req, res, next) => {
  const student = await prisma.user.findUnique({ where: { id: req.authUser.id }, select: { trackId: true } });
  if (!student?.trackId) return next(new AppError(messages.academic.studentTrackRequired, 400, "TRACK_REQUIRED"));
  const { page, pageSize, availability, teacherId, courseId, q, sort } = req.validatedQuery;
  const now = new Date();
  const where = { ...studentLessonWhere(req.authUser.id, student.trackId, { requireStartedFree: true }),
    ...(courseId && { courseId }),
    ...(teacherId && { course: { is: { trackId: student.trackId, teacherId } } }),
    ...(q && { title: { contains: q, mode: "insensitive" } }),
    ...(availability === "upcoming" && { availableFrom: { gt: now } }),
    ...(availability === "available" && { availableFrom: { lte: now }, availableUntil: { gt: now } }),
    ...(availability === "ended" && { availableUntil: { lte: now } }),
  };
  const [lessons, total] = await Promise.all([
    Lesson.findMany({
      where,
      select: studentLessonSelect(req.authUser.id),
      orderBy: [{ courseId: "asc" }, { availableUntil: sort.startsWith("-") ? "desc" : "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    Lesson.count({ where }),
  ]);
  return res.status(200).json({ items: lessons.map((lesson) => formatStudentLesson(lesson, now)), page, pageSize, total, serverNow: now });
};

export const getMyLesson = async (req, res, next) => {
  const student = await prisma.user.findUnique({ where: { id: req.authUser.id }, select: { trackId: true } });
  if (!student?.trackId) return next(new AppError(messages.academic.studentTrackRequired, 400, "TRACK_REQUIRED"));
  const lesson = await Lesson.findFirst({ where: { ...studentLessonWhere(req.authUser.id, student.trackId), id: req.validatedParams.lessonId }, select: studentLessonSelect(req.authUser.id) });
  if (!lesson) return next(new AppError(messages.lesson.notFound, 404));
  const now = new Date();
  const thumbnailUrl = createProtectedThumbnailUrl(lesson.video, lesson.availableUntil);
  return res.status(200).json({
    ...formatStudentLesson(lesson, now),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    serverNow: now,
  });
};

// Start only an eligible video before replacing the student's previous session.
export const startPlaybackSession = async (req, res) => {
  const result = await prisma.$transaction(async (transaction) => {
    const now = new Date();
    const lesson = await transaction.lesson.findUnique({ where: { id: req.body.lessonId } });
    await assertLessonPlaybackAccess(req.authUser, lesson, transaction, now);
    const duration = Number(lesson.video.duration);
    const key = { studentId: req.authUser.id, lessonId: lesson.id, videoPublicId: lesson.video.publicId };
    let progress = await transaction.lessonProgress.upsert({
      where: { studentId_lessonId_videoPublicId: key },
      update: {},
      create: { ...key, durationSeconds: duration },
    });
    if (progress.durationSeconds !== duration) {
      progress = await transaction.lessonProgress.update({
        where: { id: progress.id },
        data: { durationSeconds: duration, watchedRanges: [], watchedSeconds: 0, lastPosition: 0 },
      });
    }
    const position = req.body.positionSeconds ?? Math.min(progress.lastPosition, duration);
    if (position > duration) throw new AppError(messages.learning.positionInvalid, 400);
    await transaction.playbackSession.updateMany({
      where: { studentId: req.authUser.id, status: "active" },
      data: { status: "closed", closedAt: now },
    });
    const session = await transaction.playbackSession.create({
      data: {
        ...key,
        durationSeconds: duration,
        authSessionVersion: req.authUser.sessionVersion,
        deviceId: req.authUser.activeDeviceId,
        lastPosition: position,
        playbackRate: req.body.playbackRate,
        lastHeartbeatAt: now,
        expiresAt: new Date(now.getTime() + playbackLeaseMs),
      },
    });
    return { session, progress: formatLessonProgress(progress, lesson), ...(req.lessonPlaybackContract && { video: lesson.video, availableUntil: lesson.availableUntil }) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  if (req.lessonPlaybackContract) {
    applyNoStoreHeaders(res);
    const source = createProtectedVideoSource(result.video, result.availableUntil);
    return res.status(200).json({
      sessionId: result.session.id,
      source,
      startPositionSeconds: result.session.lastPosition,
      heartbeatIntervalSeconds,
      watermark: { text: formatForensicWatermark(req.authUser, result.session.id) },
      serverNow: new Date(),
    });
  }
  return res.status(201).json({
    message: messages.learning.sessionStarted,
    success: true,
    data: { ...result, heartbeatIntervalSeconds, maximumHeartbeatGapSeconds },
  });
};

export const startLessonPlayback = async (req, res) => {
  req.body.lessonId = req.validatedParams.lessonId;
  req.lessonPlaybackContract = true;
  return startPlaybackSession(req, res);
};

// Silently issue a fresh short-lived signed video source for an active playback session (keeps long lessons uninterrupted).
export const refreshPlaybackSource = async (req, res) => {
  const now = new Date();
  const session = await getActivePlaybackSession(req.authUser, req.validatedParams.sessionId, prisma, now);
  const lesson = await Lesson.findUnique({ where: { id: session.lessonId } });
  await assertLessonPlaybackAccess(req.authUser, lesson, prisma, now);
  if (lesson.video.publicId !== session.videoPublicId || Number(lesson.video.duration) !== session.durationSeconds) {
    throw new AppError(messages.learning.videoChanged, 409, "VIDEO_CHANGED");
  }
  applyNoStoreHeaders(res);
  const source = createProtectedVideoSource(lesson.video, lesson.availableUntil);
  return res.status(200).json({
    sessionId: session.id,
    source,
    serverNow: new Date(),
  });
};

const resolveLessonQuizThreshold = async (lessonId, transaction) => {
  if (typeof transaction?.assessment?.findFirst === "function") {
    const quiz = await transaction.assessment.findFirst({
      where: { lessonId, type: "quiz", status: "published" },
      select: { requiredWatchPercentage: true },
    });
    if (typeof quiz?.requiredWatchPercentage === "number") {
      return quiz.requiredWatchPercentage;
    }
  }
  if (typeof transaction?.platformSettings?.findUnique === "function") {
    const settings = await transaction.platformSettings.findUnique({
      where: { settingsKey: "platform" },
      select: { quizUnlockWatchPercentage: true },
    });
    if (typeof settings?.quizUnlockWatchPercentage === "number") {
      return settings.quizUnlockWatchPercentage;
    }
  }
  return 75;
};

// Credit plausible continuous playback once, using server time rather than client duration claims.
export const savePlaybackHeartbeat = async (req, res) => {
  const { sequence, positionSeconds, playbackRate, isPlaying } = req.body;
  if (!Number.isFinite(playbackRate) || playbackRate < 0.25 || playbackRate > 2) {
    throw new AppError(messages.learning.playbackRateRejected, 400, "PLAYBACK_RATE_REJECTED");
  }
  const result = await prisma.$transaction(async (transaction) => {
    const now = new Date();
    const session = await getActivePlaybackSession(req.authUser, req.validatedParams.sessionId, transaction, now);
    const lesson = await transaction.lesson.findUnique({ where: { id: session.lessonId } });
    await assertLessonPlaybackAccess(req.authUser, lesson, transaction, now);
    if (lesson.video.publicId !== session.videoPublicId || Number(lesson.video.duration) !== session.durationSeconds) {
      throw new AppError(messages.learning.videoChanged, 409, "VIDEO_CHANGED");
    }
    if (positionSeconds > session.durationSeconds) {
      throw new AppError(messages.learning.positionInvalid, 400, "INVALID_POSITION");
    }
    const where = { studentId_lessonId_videoPublicId: { studentId: req.authUser.id, lessonId: lesson.id, videoPublicId: session.videoPublicId } };
    const quizThreshold = await resolveLessonQuizThreshold(lesson.id, transaction);
    // Allow idempotent client retries for the most recently accepted sequence without double-crediting.
    if (sequence === session.lastSequence && session.lastSequence > 0) {
      const progress = await transaction.lessonProgress.findUnique({ where });
      return {
        sessionId: session.id,
        sequence,
        creditedSeconds: 0,
        expiresAt: session.expiresAt,
        progress: formatLessonProgress(progress, lesson, quizThreshold),
      };
    }
    if (sequence !== session.lastSequence + 1) {
      throw new AppError(messages.learning.sequenceConflict, 409, "HEARTBEAT_OUT_OF_ORDER");
    }
    const elapsed = (now - session.lastHeartbeatAt) / 1000;
    const minElapsedSeconds = isPlaying ? 3 : 0.5;
    if (elapsed < minElapsedSeconds) throw new AppError(messages.learning.heartbeatTooSoon, 429, "RATE_LIMITED");
    const delta = positionSeconds - session.lastPosition;
    const effectiveRate = Math.max(session.playbackRate, playbackRate);
    const budget = session.timeBudgetSeconds + elapsed * effectiveRate;
    const jitterTolerance = Math.max(0.75, effectiveRate * 0.75);
    const continuous = session.isPlaying && elapsed <= maximumHeartbeatGapSeconds
      && delta > 0 && delta <= budget + jitterTolerance;
    const timeBudgetSeconds = continuous
      ? Math.max(-jitterTolerance, Math.min(0.5, budget - delta))
      : 0;
    const update = await transaction.playbackSession.updateMany({
      where: { id: session.id, status: "active", lastSequence: session.lastSequence },
      data: {
        lastSequence: sequence,
        lastPosition: positionSeconds,
        playbackRate,
        isPlaying,
        timeBudgetSeconds,
        lastHeartbeatAt: now,
        expiresAt: new Date(now.getTime() + playbackLeaseMs),
      },
    });
    if (!update.count) throw new AppError(messages.learning.sequenceConflict, 409, "HEARTBEAT_OUT_OF_ORDER");
    const progress = await transaction.lessonProgress.findUnique({ where });
    const ranges = continuous
      ? mergeWatchedRanges(progress.watchedRanges, session.lastPosition, positionSeconds, session.durationSeconds)
      : progress.watchedRanges;
    const watchedSeconds = Math.min(session.durationSeconds, ranges.reduce((total, [from, to]) => total + to - from, 0));
    const saved = await transaction.lessonProgress.update({
      where,
      data: { watchedRanges: ranges, watchedSeconds, lastPosition: positionSeconds },
    });
    return {
      sessionId: session.id,
      sequence,
      creditedSeconds: Number(Math.max(0, watchedSeconds - progress.watchedSeconds).toFixed(3)),
      expiresAt: new Date(now.getTime() + playbackLeaseMs),
      progress: formatLessonProgress(saved, lesson, quizThreshold),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  return res.status(200).json({ message: messages.learning.heartbeatSaved, success: true, data: result, watchedSeconds: result.progress.watchedSeconds, watchedPercent: result.progress.watchedPercentage, thresholdReached: result.progress.thresholdReached, nextHeartbeatInSeconds: heartbeatIntervalSeconds, serverNow: new Date() });
};

export const closePlaybackSession = async (req, res, next) => {
  const closed = await PlaybackSession.updateMany({
    where: { id: req.validatedParams.sessionId, studentId: req.authUser.id, authSessionVersion: req.authUser.sessionVersion, status: "active" },
    data: { status: "closed", closedAt: new Date() },
  });
  if (!closed.count) {
    const session = await PlaybackSession.findFirst({ where: { id: req.validatedParams.sessionId, studentId: req.authUser.id, authSessionVersion: req.authUser.sessionVersion, status: "closed" }, select: { id: true } });
    if (!session) return next(new AppError(messages.learning.sessionReplaced, 409, "PLAYBACK_SESSION_REPLACED"));
  }
  return res.status(200).json({ message: messages.learning.sessionClosed, success: true });
};

// Students can inspect their progress and the optional gate without needing a running session.
export const getLessonProgress = async (req, res, next) => {
  const lesson = await Lesson.findUnique({ where: { id: req.validatedParams.lessonId } });
  if (!lesson) return next(new AppError(messages.lesson.notFound, 404));
  const progress = lesson.video?.publicId
    ? await LessonProgress.findUnique({
        where: { studentId_lessonId_videoPublicId: { studentId: req.authUser.id, lessonId: lesson.id, videoPublicId: lesson.video.publicId } },
      })
    : null;
  return res.status(200).json({
    message: messages.learning.progressFetched,
    success: true,
    data: { ...formatLessonProgress(progress?.durationSeconds === Number(lesson.video?.duration) ? progress : null, lesson), requirement: await getWatchRequirement(req.authUser.id, lesson) },
  });
};

// Teachers edit only their own course; account managers may edit any optional gate.
export const updateWatchRequirement = async (req, res) => {
  const lesson = await prisma.$transaction(async (transaction) => {
    const lesson = await transaction.lesson.findUnique({
      where: { id: req.validatedParams.lessonId },
      include: { course: { select: { teacherId: true } } },
    });
    if (!lesson) throw new AppError(messages.lesson.notFound, 404);
    if (req.authUser.roles === roles.TEACHER && lesson.course.teacherId !== req.authUser.id) {
      throw new AppError(messages.user.unauthorized, 403);
    }
    if (req.authUser.roles === roles.TEACHER) {
      const profile = await transaction.teacherProfile.findFirst({
        where: { userId: req.authUser.id, approvalStatus: teacherApprovalStatuses.APPROVED },
        select: { id: true },
      });
      if (!profile) throw new AppError(messages.lesson.teacherApprovalRequired, 403);
    }
    let prerequisiteId = req.body.prerequisiteLessonId;
    const visited = new Set([lesson.id]);
    while (prerequisiteId) {
      if (visited.has(prerequisiteId)) throw new AppError(messages.learning.prerequisiteCycle, 400);
      visited.add(prerequisiteId);
      const prerequisite = await transaction.lesson.findUnique({ where: { id: prerequisiteId } });
      if (!prerequisite || prerequisite.courseId !== lesson.courseId || !prerequisite.video?.publicId || !Number.isFinite(Number(prerequisite.video.duration)) || !(Number(prerequisite.video.duration) > 0)) {
        throw new AppError(messages.learning.prerequisiteInvalid, 400);
      }
      prerequisiteId = prerequisite.prerequisiteLessonId;
    }
    return transaction.lesson.update({
      where: { id: lesson.id },
      data: { prerequisiteLessonId: req.body.prerequisiteLessonId, requiredWatchPercentage: req.body.requiredWatchPercentage ?? 100 },
    });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  return res.status(200).json({ message: messages.learning.requirementUpdated, success: true, data: lesson });
};
