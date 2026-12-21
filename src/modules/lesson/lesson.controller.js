import { AppError } from "../../utils/appError.js";
import { Prisma } from "@prisma/client";
import { queueMediaCleanup } from "../../utils/media-cleanup.js";
import { notifyCourseStudents } from "../notification/notification.utils.js";
import { assertLessonUploadsUnused, createLessonUploadTicket, prepareLessonMedia } from "./lesson-upload.utils.js";
import {
  fetchBunnyVideoFromUrl,
  fetchBunnyVideoMetadata,
  isBunnyVideoEnabled,
  verifyBunnyWebhookAuth,
} from "./bunny.provider.js";
import {
  buildArchiveDownloadFileName,
  isColdArchiveConfigured,
  signColdArchiveDownloadUrl,
} from "../../utils/cold-archive.provider.js";
import { messages } from "../../utils/constant/messages.js";
import {
  Course,
  Lesson,
  TeacherProfile,
  prisma,
} from "../../../db/index.js";
import {
  lessonStatuses,
  lessonTypes,
  productTypes,
  roles,
  teacherApprovalStatuses,
} from "../../utils/constant/enum.js";
import {
  discardUploadedLessonMedia,
  attachmentId,
  ensureCourseBunnyCollection,
} from "./lesson.utils.js";

// Find an approved teacher's course before allowing lesson management.
const getTeacherCourse = async (teacherId, courseId, next) => {
  const teacherProfile = await TeacherProfile.findFirst({
    where: {
      userId: teacherId,
      approvalStatus: teacherApprovalStatuses.APPROVED,
    },
  });

  if (!teacherProfile) {
    next(new AppError(messages.lesson.teacherApprovalRequired, 403));
    return null;
  }

  const course = await Course.findFirst({ where: { id: courseId, teacherId } });
  if (!course) {
    next(new AppError(messages.lesson.courseNotFound, 404));
    return null;
  }

  return course;
};

// Find a lesson only when it belongs to the authenticated teacher.
const getTeacherLesson = async (teacherId, lessonId, next) => {
  const lesson = await Lesson.findUnique({ where: { id: lessonId } });
  if (!lesson) {
    next(new AppError(messages.lesson.notFound, 404));
    return null;
  }

  const course = await getTeacherCourse(teacherId, lesson.courseId, next);
  return course ? lesson : null;
};

// Identify which lessons already have student entitlements (directly or via a linked package).
const getOwnedLessonIds = async (courseId, lessonIds) => {
  const owned = new Set();
  if (!lessonIds.length || !prisma?.productAccess?.findMany) return owned;
  const accesses = await prisma.productAccess.findMany({
    where: {
      product: {
        is: {
          courseId,
          OR: [
            { type: productTypes.LESSON, lessonId: { in: lessonIds } },
            { type: productTypes.PACKAGE, lessonLinks: { some: { lessonId: { in: lessonIds } } } },
          ],
        },
      },
    },
    select: {
      product: {
        select: {
          type: true,
          lessonId: true,
          lessonLinks: { where: { lessonId: { in: lessonIds } }, select: { lessonId: true } },
        },
      },
    },
  });
  for (const { product } of accesses) {
    if (product?.type === productTypes.LESSON && product.lessonId) owned.add(product.lessonId);
    for (const link of product?.lessonLinks ?? []) owned.add(link.lessonId);
  }
  return owned;
};

export const normalizeLessonChapters = (chapters, durationSeconds) => {
  if (!Array.isArray(chapters)) return [];
  const normalized = chapters
    .filter((item) => item && typeof item.title === "string" && Number.isFinite(Number(item.startSeconds)))
    .map((item) => ({
      title: item.title.trim(),
      startSeconds: Math.max(0, Math.floor(Number(item.startSeconds))),
    }))
    .sort((a, b) => a.startSeconds - b.startSeconds);

  if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
    const outOfRange = normalized.find((item) => item.startSeconds >= durationSeconds);
    if (outOfRange) {
      throw new AppError(messages.error.invalidRequest, 400, "CHAPTER_OUT_OF_RANGE");
    }
  }
  return normalized;
};

const resolveTeacherVideoState = (video, videoArchive) => {
  if (!video?.publicId) {
    return videoArchive?.key ? "archived" : "none";
  }
  if (video.status === "failed") return "failed";
  if (video.status === "processing") return "processing";
  if (video.provider === "bunny" && !(Number(video.duration) > 0)) return "processing";
  return "ready";
};

export const formatVideoArchive = (archive) => {
  if (!archive || typeof archive !== "object" || !archive.key) return undefined;
  return {
    status: archive.status === "restoring" ? "restoring" : "archived",
    ...(archive.provider ? { provider: String(archive.provider) } : {}),
    key: String(archive.key),
    ...(Number.isFinite(Number(archive.sizeBytes)) ? { sizeBytes: Number(archive.sizeBytes) } : {}),
    ...(archive.archivedAt ? { archivedAt: String(archive.archivedAt) } : {}),
    ...(archive.lastRestoredAt ? { lastRestoredAt: String(archive.lastRestoredAt) } : {}),
  };
};

const formatLessonForTeacher = (lesson, ownedIds = new Set(), now = new Date(), priceByLessonId = new Map()) => {
  const attachments = (Array.isArray(lesson.attachments) ? lesson.attachments : []).map((item) => ({
    ...item,
    ...(item?.publicId ? { id: attachmentId(item) } : {}),
  }));
  const chapters = normalizeLessonChapters(lesson.chapters);
  const videoArchive = formatVideoArchive(lesson.videoArchive);
  const startLocked = Boolean(lesson.availableFrom && new Date(lesson.availableFrom) <= now);
  const minimumAllowedEnd =
    lesson.availableUntil && ownedIds.has(lesson.id)
      ? new Date(lesson.availableUntil).toISOString()
      : undefined;
  const price = priceByLessonId.get(lesson.id);
  const { videoArchive: _rawVideoArchive, ...restLesson } = lesson;
  return {
    ...restLesson,
    attachments,
    chapters,
    videoState: resolveTeacherVideoState(lesson.video, lesson.videoArchive),
    ...(videoArchive ? { videoArchive } : {}),
    ...(price !== undefined ? { price } : {}),
    startLocked,
    ...(minimumAllowedEnd ? { minimumAllowedEnd } : {}),
  };
};

export const getTeacherLessonById = async (req, res, next) => {
  let lesson = await getTeacherLesson(req.authUser.id, req.validatedParams.lessonId, next);
  if (!lesson) return;
  if (lesson.video?.provider === "bunny" && lesson.video.status === "processing") {
    try {
      const synced = await fetchBunnyVideoMetadata(lesson.video.publicId, lesson.video.libraryId);
      if (synced.status !== lesson.video.status || synced.duration !== lesson.video.duration) {
        const nextArchive =
          lesson.videoArchive?.status === "restoring" && synced.status !== "processing"
            ? { ...lesson.videoArchive, status: "archived" }
            : undefined;
        lesson = await Lesson.update({
          where: { id: lesson.id },
          data: {
            video: { ...lesson.video, ...synced },
            ...(nextArchive ? { videoArchive: nextArchive } : {}),
          },
        });
      }
    } catch {
      // Keep current DB state if Bunny API is transiently unreachable during polling.
    }
  }
  const ownedIds = await getOwnedLessonIds(lesson.courseId, [lesson.id]);
  return res.status(200).json({
    message: messages.lesson.fetchedSuccessfully,
    success: true,
    data: formatLessonForTeacher(lesson, ownedIds),
  });
};

export const deleteLessonAttachment = async (req, res, next) => {
  const lesson = await getTeacherLesson(req.authUser.id, req.validatedParams.lessonId, next);
  if (!lesson) return;
  await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "lessons" WHERE "id" = ${lesson.id} FOR UPDATE`;
    const current = await transaction.lesson.findUnique({ where: { id: lesson.id } });
    const attachment = current?.attachments.find((item) => attachmentId(item) === req.validatedParams.attachmentId);
    if (!attachment) throw new AppError(messages.lesson.notFound, 404);
    await transaction.lesson.update({ where: { id: lesson.id }, data: { attachments: current.attachments.filter((item) => attachmentId(item) !== req.validatedParams.attachmentId) } });
    await queueMediaCleanup(attachment, "raw", true, transaction);
  });
  return res.status(200).json({ message: messages.lesson.updated, success: true });
};

// Authorize the teacher before issuing a direct Bunny TUS or Cloudinary upload ticket.
export const signLessonUpload = async (req, res, next) => {
  const course = await getTeacherCourse(req.authUser._id, req.validatedParams.courseId, next);
  if (!course) return;

  const collectionId =
    req.body?.kind === "video" && isBunnyVideoEnabled()
      ? await ensureCourseBunnyCollection(course)
      : undefined;

  const data = await createLessonUploadTicket({
    teacherId: req.authUser._id,
    courseId: course.id,
    ...(collectionId ? { collectionId } : {}),
    ...req.body,
  });
  return res.status(200).json({ message: messages.lesson.uploadReady, success: true, data });
};

// List lessons in a course owned by the authenticated teacher with filters and schedule locks.
export const getCourseLessons = async (req, res, next) => {
  const course = await getTeacherCourse(
    req.authUser._id,
    req.validatedParams.courseId,
    next
  );
  if (!course) return;

  const query = req.validatedQuery || {};
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? query.limit ?? 20;
  const { q, status, access, availability } = query;
  const now = new Date();

  const where = {
    courseId: course.id,
    ...(status ? { status } : {}),
    ...(access ? { isFree: access === "free" } : {}),
    ...(q ? { title: { contains: q, mode: "insensitive" } } : {}),
    ...(availability === "available"
      ? { availableFrom: { lte: now }, availableUntil: { gt: now } }
      : availability === "unavailable"
        ? {
            OR: [
              { availableFrom: null },
              { availableUntil: null },
              { availableFrom: { gt: now } },
              { availableUntil: { lte: now } },
            ],
          }
        : {}),
  };

  const [lessons, total] = await Promise.all([
    Lesson.findMany({
      where,
      orderBy: { createdAt: "asc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    Lesson.count({ where }),
  ]);
  const lessonIds = lessons.map(({ id }) => id);
  const [ownedIds, lessonProducts] = await Promise.all([
    getOwnedLessonIds(course.id, lessonIds),
    lessonIds.length && prisma?.product?.findMany
      ? prisma.product.findMany({
          where: { type: productTypes.LESSON, lessonId: { in: lessonIds } },
          select: { lessonId: true, price: true },
        })
      : [],
  ]);
  const priceByLessonId = new Map(
    (Array.isArray(lessonProducts) ? lessonProducts : [])
      .filter((item) => item?.lessonId && typeof item.price === "number")
      .map((item) => [item.lessonId, item.price]),
  );
  const formatted = lessons.map((lesson) => formatLessonForTeacher(lesson, ownedIds, now, priceByLessonId));

  return res.status(200).json({
    message: messages.lesson.fetchedSuccessfully,
    success: true,
    count: total,
    data: formatted,
    items: formatted,
    page,
    pageSize,
    total,
  });
};

// Create a draft recorded lesson before publishing its video and availability window.
export const createLesson = async (req, res, next) => {
  const course = await getTeacherCourse(
    req.authUser._id,
    req.validatedParams.courseId,
    next
  );
  if (!course) return;

  if (req.body.type === lessonTypes.LIVE) {
    return next(new AppError(messages.lesson.liveDisabled, 400));
  }

  const media = await prepareLessonMedia(req.files, req.body, { teacherId: req.authUser._id, courseId: course.id });
  const { videoUploadToken, attachmentUploadTokens, chapters, ...lessonData } = req.body;
  const normalizedChapters =
    chapters !== undefined ? normalizeLessonChapters(chapters, Number(media.video?.duration)) : undefined;
  let lesson;
  try {
    lesson = await prisma.$transaction(async (transaction) => {
      await assertLessonUploadsUnused(media, transaction);
      const createdLesson = await transaction.lesson.create({
        data: {
          courseId: course.id,
          ...lessonData,
          ...(normalizedChapters !== undefined && { chapters: normalizedChapters }),
          availableFrom: req.body.availableFrom ? new Date(req.body.availableFrom) : null,
          availableUntil: req.body.availableUntil ? new Date(req.body.availableUntil) : null,
          ...(media.video && { video: media.video }),
          attachments: media.attachments,
          status: lessonStatuses.DRAFT,
        },
      });
      return createdLesson;
    });
  } catch (error) {
    await discardUploadedLessonMedia(media);
    throw error;
  }

  return res.status(201).json({
    message: messages.lesson.created,
    success: true,
    data: formatLessonForTeacher(lesson),
  });
};

// Update a teacher-owned lesson and append any new attachments.
export const updateLesson = async (req, res, next) => {
  const lesson = await getTeacherLesson(
    req.authUser._id,
    req.validatedParams.lessonId,
    next
  );
  if (!lesson) return;

  if (req.body.type === lessonTypes.LIVE) {
    return next(new AppError(messages.lesson.liveDisabled, 400));
  }

  if (
    Object.keys(req.body).length === 0 &&
    !Object.values(req.files ?? {}).some((files) => files.length > 0)
  ) {
    return next(new AppError(messages.lesson.updateRequired, 400));
  }

  const media = await prepareLessonMedia(req.files, req.body, { teacherId: req.authUser._id, courseId: lesson.courseId });
  const { videoUploadToken, attachmentUploadTokens, chapters, ...lessonData } = req.body;
  const effectiveDuration = Number(media.video?.duration ?? lesson.video?.duration);
  const normalizedChapters =
    chapters !== undefined ? normalizeLessonChapters(chapters, effectiveDuration) : undefined;
  const updatedData = {
    ...lessonData,
    ...(normalizedChapters !== undefined && { chapters: normalizedChapters }),
    ...(req.body.availableFrom && {
      availableFrom: new Date(req.body.availableFrom),
    }),
    ...(req.body.availableUntil && {
      availableUntil: new Date(req.body.availableUntil),
    }),
    ...(media.video && { video: media.video }),
  };
  let updatedLesson;
  try {
    updatedLesson = await prisma.$transaction(async (transaction) => {
      await assertLessonUploadsUnused(media, transaction);
      const current = await transaction.lesson.findUnique({ where: { id: lesson.id } });
      if (current.attachments.length + media.attachments.length > 10) {
        throw new AppError(messages.error.invalidRequest, 400, "UPLOAD_REJECTED");
      }
      const now = new Date();
      if (updatedData.availableFrom && current.availableFrom && current.availableFrom <= now && updatedData.availableFrom.getTime() !== current.availableFrom.getTime()) {
        throw new AppError(messages.lesson.availabilityWindowInvalid, 409, "WINDOW_START_LOCKED");
      }
      if (updatedData.availableUntil && current.availableUntil && updatedData.availableUntil < current.availableUntil) {
        const access = await transaction.productAccess.findFirst({
          where: {
            product: {
              is: {
                courseId: current.courseId,
                OR: [
                  { type: productTypes.LESSON, lessonId: current.id },
                  { type: productTypes.PACKAGE, lessonLinks: { some: { lessonId: current.id } } },
                ],
              },
            },
          },
          select: { id: true },
        });
        if (access) throw new AppError(messages.lesson.availabilityWindowInvalid, 409, "WINDOW_SHORTEN_FORBIDDEN");
      }
      const updated = await transaction.lesson.update({ where: { id: lesson.id }, data: { ...updatedData, ...(media.attachments.length && { attachments: [...current.attachments, ...media.attachments] }) } });
      if (req.body.title !== undefined) await transaction.product.updateMany({ where: { type: productTypes.LESSON, lessonId: lesson.id }, data: { name: updated.title } });
      if (media.video && current.video) await queueMediaCleanup(current.video, "video", true, transaction);
      if (updated.status === lessonStatuses.PUBLISHED) await notifyCourseStudents({
        courseId: updated.courseId, lessonId: updated.id, isFree: updated.isFree,
        type: "lesson_updated", title: "Lesson updated", body: updated.title,
        entityId: updated.id, eventKey: `lesson_updated:${updated.id}:${updated.updatedAt.toISOString()}`,
      }, transaction);
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    await discardUploadedLessonMedia(media);
    throw error;
  }

  const ownedIds = await getOwnedLessonIds(updatedLesson.courseId, [updatedLesson.id]);
  return res.status(200).json({
    message: messages.lesson.updated,
    success: true,
    data: formatLessonForTeacher(updatedLesson, ownedIds),
  });
};

// Change publication state while keeping it separate from the time window.
export const updateLessonStatus = async (req, res, next) => {
  const lesson = await getTeacherLesson(
    req.authUser._id,
    req.validatedParams.lessonId,
    next
  );
  if (!lesson) return;

  const { status } = req.body;
  const updatedLesson = await prisma.$transaction(async (transaction) => {
    const current = await transaction.lesson.findUnique({ where: { id: lesson.id } });
    if (!current) throw new AppError(messages.lesson.notFound, 404);
    const isVideoReady =
      Boolean(current.video?.publicId) &&
      current.video.status !== "processing" &&
      current.video.status !== "failed" &&
      Number(current.video.duration) > 0;
    if (status === lessonStatuses.PUBLISHED && (!isVideoReady || !current.availableFrom || !current.availableUntil || current.availableUntil <= current.availableFrom || current.availableUntil <= new Date())) {
      throw new AppError(messages.lesson.videoRequired, 409, "LESSON_NOT_PUBLISHABLE");
    }
    const updated = await transaction.lesson.update({
      where: { id: lesson.id },
      data: {
        status,
        publishedAt:
          status === lessonStatuses.PUBLISHED
            ? current.publishedAt ?? new Date()
            : null,
      },
    });
    if (transaction.product?.updateMany) {
      if (status === lessonStatuses.ARCHIVED) {
        await transaction.product.updateMany({
          where: { type: productTypes.LESSON, lessonId: lesson.id },
          data: { isActive: false },
        });
      } else if (current.status === lessonStatuses.ARCHIVED && !current.isFree) {
        await transaction.product.updateMany({
          where: { type: productTypes.LESSON, lessonId: lesson.id },
          data: { isActive: true },
        });
      }
    }
    if (status !== current.status) await notifyCourseStudents({
      courseId: updated.courseId, lessonId: updated.id, isFree: updated.isFree,
      type: status === lessonStatuses.PUBLISHED ? "lesson_published" : "lesson_unpublished",
      title: status === lessonStatuses.PUBLISHED ? "Lesson published" : "Lesson unavailable", body: updated.title,
      entityId: updated.id, eventKey: `lesson_status:${updated.id}:${updated.updatedAt.toISOString()}`,
    }, transaction);
    return updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  const ownedIds = await getOwnedLessonIds(updatedLesson.courseId, [updatedLesson.id]);
  return res.status(200).json({
    message: messages.lesson.updated,
    success: true,
    data: formatLessonForTeacher(updatedLesson, ownedIds),
  });
};

// Resolve a lesson for its owning approved teacher or super_admin only (plain admin is forbidden).
const getLessonForTeacherOrSuperAdmin = async (authUser, lessonId, next) => {
  if (authUser?.role === roles.SUPER_ADMIN) {
    const lesson = await Lesson.findUnique({ where: { id: lessonId } });
    if (!lesson) {
      next(new AppError(messages.lesson.notFound, 404));
      return null;
    }
    return lesson;
  }
  if (authUser?.role === roles.TEACHER) {
    return getTeacherLesson(authUser.id || authUser._id, lessonId, next);
  }
  next(new AppError(messages.auth.unauthorized || messages.error.invalidRequest, 403, "FORBIDDEN"));
  return null;
};

// Restore an archived video server-to-server from S3 cold storage straight back into Bunny Stream.
export const restoreLessonVideoArchive = async (req, res, next) => {
  const lesson = await getLessonForTeacherOrSuperAdmin(req.authUser, req.validatedParams.lessonId, next);
  if (!lesson) return;

  if (!lesson.videoArchive?.key) {
    return next(new AppError(messages.lesson.notFound, 404, "ARCHIVE_NOT_FOUND"));
  }
  if (!isColdArchiveConfigured()) {
    return next(new AppError(messages.error.invalidRequest, 503, "ARCHIVE_PROVIDER_UNCONFIGURED"));
  }
  if (!isBunnyVideoEnabled()) {
    return next(new AppError(messages.error.invalidRequest, 503, "VIDEO_PROVIDER_UNCONFIGURED"));
  }
  if (lesson.video?.publicId && lesson.video.status !== "failed") {
    return next(new AppError(messages.error.invalidRequest, 409, "VIDEO_ALREADY_ACTIVE"));
  }

  const course = await Course.findUnique?.({ where: { id: lesson.courseId } });
  const collectionId = course ? await ensureCourseBunnyCollection(course) : undefined;
  const { url: presignedSourceUrl } = await signColdArchiveDownloadUrl({
    key: lesson.videoArchive.key,
    bucketOverride: lesson.videoArchive.bucket,
    expiresInSeconds: 900,
    asAttachment: false,
  });

  const restoredVideo = await fetchBunnyVideoFromUrl({
    sourceUrl: presignedSourceUrl,
    title: lesson.title,
    collectionId,
  });

  const nextVideo = {
    ...restoredVideo,
    ...(Number(lesson.videoArchive.duration) > 0
      ? { duration: Math.round(Number(lesson.videoArchive.duration)) }
      : {}),
  };
  const nextArchive = {
    ...lesson.videoArchive,
    status: "restoring",
    lastRestoredAt: new Date().toISOString(),
  };

  const updatedLesson = await Lesson.update({
    where: { id: lesson.id },
    data: {
      video: nextVideo,
      videoArchive: nextArchive,
    },
  });

  const ownedIds = await getOwnedLessonIds(updatedLesson.courseId, [updatedLesson.id]);
  return res.status(200).json({
    message: messages.lesson.updated,
    success: true,
    data: formatLessonForTeacher(updatedLesson, ownedIds),
  });
};

// Issue a short-lived signed download URL for an archived lesson video (owning teacher or super_admin).
export const downloadLessonVideoArchive = async (req, res, next) => {
  const lesson = await getLessonForTeacherOrSuperAdmin(req.authUser, req.validatedParams.lessonId, next);
  if (!lesson) return;

  if (!lesson.videoArchive?.key) {
    return next(new AppError(messages.lesson.notFound, 404, "ARCHIVE_NOT_FOUND"));
  }
  if (!isColdArchiveConfigured()) {
    return next(new AppError(messages.error.invalidRequest, 503, "ARCHIVE_PROVIDER_UNCONFIGURED"));
  }

  const fileName = buildArchiveDownloadFileName(
    lesson.title,
    lesson.videoArchive.originalFormat || "mp4"
  );
  const { url, expiresAt } = await signColdArchiveDownloadUrl({
    key: lesson.videoArchive.key,
    bucketOverride: lesson.videoArchive.bucket,
    fileName,
    asAttachment: true,
  });

  return res.status(200).json({
    message: messages.lesson.fetchedSuccessfully,
    success: true,
    data: {
      url,
      expiresAt,
      fileName,
      key: lesson.videoArchive.key,
      ...(Number.isFinite(Number(lesson.videoArchive.sizeBytes))
        ? { sizeBytes: Number(lesson.videoArchive.sizeBytes) }
        : {}),
    },
  });
};

// Receive authenticated Bunny Stream webhooks to mark encoded lessons ready/failed with authoritative duration.
export const handleBunnyWebhook = async (req, res, next) => {
  if (!verifyBunnyWebhookAuth(req, req.rawBody || JSON.stringify(req.body || {}))) {
    return next(new AppError(messages.user.unauthorized, 401, "UNAUTHORIZED"));
  }
  const videoGuid = typeof req.body?.VideoGuid === "string" ? req.body.VideoGuid.trim() : "";
  const libraryId = req.body?.VideoLibraryId !== undefined ? String(req.body.VideoLibraryId).trim() : undefined;
  if (!videoGuid) {
    return res.status(200).json({ received: true, ignored: true });
  }
  const lesson = await Lesson.findFirst({
    where: {
      video: { path: ["publicId"], equals: videoGuid },
    },
    select: { id: true, video: true, videoArchive: true },
  });
  if (!lesson || lesson.video?.provider !== "bunny") {
    return res.status(200).json({ received: true, matched: false });
  }
  const synced = await fetchBunnyVideoMetadata(videoGuid, libraryId || lesson.video.libraryId);
  const nextArchive =
    lesson.videoArchive?.status === "restoring" && synced.status !== "processing"
      ? { ...lesson.videoArchive, status: "archived" }
      : undefined;
  await Lesson.update({
    where: { id: lesson.id },
    data: {
      video: { ...lesson.video, ...synced },
      ...(nextArchive ? { videoArchive: nextArchive } : {}),
    },
  });
  return res.status(200).json({ received: true, matched: true, status: synced.status });
};

// Permanently delete a teacher-owned lesson only when it has zero purchases, grants, bundle links, attempts, or dependent prerequisites.
export const deleteLesson = async (req, res, next) => {
  const lesson = await getTeacherLesson(req.authUser.id, req.validatedParams.lessonId, next);
  if (!lesson) return;

  await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "lessons" WHERE "id" = ${lesson.id} FOR UPDATE`;
    const current = await transaction.lesson.findUnique({ where: { id: lesson.id } });
    if (!current) {
      throw new AppError(messages.lesson.notFound, 404, "NOT_FOUND");
    }

    const singleProduct = await transaction.product.findUnique({
      where: { lessonId: lesson.id },
      select: { id: true },
    });

    const [
      bundleLinkCount,
      directAccessCount,
      directOrderCount,
      prerequisiteDepCount,
      linkedAssessments,
    ] = await Promise.all([
      transaction.productLesson.count({ where: { lessonId: lesson.id } }),
      singleProduct
        ? transaction.productAccess.count({ where: { productId: singleProduct.id } })
        : 0,
      singleProduct
        ? transaction.order.count({ where: { productId: singleProduct.id } })
        : 0,
      transaction.lesson.count({ where: { prerequisiteLessonId: lesson.id } }),
      transaction.assessment.findMany({
        where: { OR: [{ lessonId: lesson.id }, { watchLessonId: lesson.id }] },
        select: { id: true, status: true, _count: { select: { attempts: true } } },
      }),
    ]);

    const hasAssessmentAttempts = linkedAssessments.some((item) => (item._count?.attempts ?? 0) > 0);
    if (
      bundleLinkCount > 0 ||
      directAccessCount > 0 ||
      directOrderCount > 0 ||
      prerequisiteDepCount > 0 ||
      hasAssessmentAttempts
    ) {
      throw new AppError(messages.lesson.deleteHasDependencies, 409, "LESSON_HAS_DEPENDENCIES", {
        canArchive: current.status !== lessonStatuses.ARCHIVED,
      });
    }

    if (linkedAssessments.length > 0) {
      await transaction.assessment.deleteMany({
        where: { id: { in: linkedAssessments.map((item) => item.id) } },
      });
    }
    if (singleProduct) {
      await transaction.product.delete({ where: { id: singleProduct.id } });
    }
    await transaction.lesson.delete({ where: { id: lesson.id } });

    if (current.video?.publicId) {
      await queueMediaCleanup(current.video, "video", true, transaction);
    }
    for (const attachment of Array.isArray(current.attachments) ? current.attachments : []) {
      if (attachment?.publicId) {
        await queueMediaCleanup(attachment, "raw", true, transaction);
      }
    }
    await transaction.auditLog?.create?.({
      data: {
        actorId: req.authUser.id,
        action: "lesson_deleted",
        entityType: "lesson",
        entityId: lesson.id,
        details: { courseId: lesson.courseId, title: current.title, status: current.status },
      },
    });
  });

  return res.status(200).json({
    message: messages.lesson.deleted,
    success: true,
    deleted: true,
    id: lesson.id,
  });
};
