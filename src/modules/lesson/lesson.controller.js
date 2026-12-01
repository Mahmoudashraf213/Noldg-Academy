import { AppError } from "../../utils/appError.js";
import { Prisma } from "@prisma/client";
import { queueMediaCleanup } from "../../utils/media-cleanup.js";
import { notifyCourseStudents } from "../notification/notification.utils.js";
import { assertLessonUploadsUnused, createLessonUpload, prepareLessonMedia } from "./lesson-upload.utils.js";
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
  teacherApprovalStatuses,
} from "../../utils/constant/enum.js";
import {
  discardUploadedLessonMedia,
  attachmentId,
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

const formatLessonForTeacher = (lesson, ownedIds = new Set(), now = new Date()) => {
  const attachments = (Array.isArray(lesson.attachments) ? lesson.attachments : []).map((item) => ({
    ...item,
    ...(item?.publicId ? { id: attachmentId(item) } : {}),
  }));
  const startLocked = Boolean(lesson.availableFrom && new Date(lesson.availableFrom) <= now);
  const minimumAllowedEnd =
    lesson.availableUntil && ownedIds.has(lesson.id)
      ? new Date(lesson.availableUntil).toISOString()
      : undefined;
  return {
    ...lesson,
    attachments,
    startLocked,
    ...(minimumAllowedEnd ? { minimumAllowedEnd } : {}),
  };
};

export const getTeacherLessonById = async (req, res, next) => {
  const lesson = await getTeacherLesson(req.authUser.id, req.validatedParams.lessonId, next);
  if (!lesson) return;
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

// Authorize the teacher before issuing a direct Cloudinary upload signature.
export const signLessonUpload = async (req, res, next) => {
  const course = await getTeacherCourse(req.authUser._id, req.validatedParams.courseId, next);
  if (!course) return;

  const data = createLessonUpload({ teacherId: req.authUser._id, courseId: course.id, ...req.body });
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
  const ownedIds = await getOwnedLessonIds(course.id, lessons.map(({ id }) => id));
  const formatted = lessons.map((lesson) => formatLessonForTeacher(lesson, ownedIds, now));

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
  const { videoUploadToken, attachmentUploadTokens, ...lessonData } = req.body;
  let lesson;
  try {
    lesson = await prisma.$transaction(async (transaction) => {
      await assertLessonUploadsUnused(media, transaction);
      const createdLesson = await transaction.lesson.create({
        data: {
          courseId: course.id,
          ...lessonData,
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
  const { videoUploadToken, attachmentUploadTokens, ...lessonData } = req.body;
  const updatedData = {
    ...lessonData,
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
    if (status === lessonStatuses.PUBLISHED && (!current.video?.publicId || !(Number(current.video.duration) > 0) || !current.availableFrom || !current.availableUntil || current.availableUntil <= current.availableFrom || current.availableUntil <= new Date())) {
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
