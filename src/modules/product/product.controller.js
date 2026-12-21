import { AppError } from "../../utils/appError.js";
import { Prisma } from "@prisma/client";
import { fanoutNotification, notificationManagers, notifyCourseStudents } from "../notification/notification.utils.js";
import { messages } from "../../utils/constant/messages.js";
import {
  Course,
  Lesson,
  Product,
  TeacherProfile,
  User,
  prisma,
} from "../../../db/index.js";
import {
  lessonStatuses,
  productTypes,
  teacherApprovalStatuses,
  roles,
  userStatuses,
  academicStages,
  academicSystems,
} from "../../utils/constant/enum.js";
import {
  calculateProductPricing,
  getPlatformSettings,
  publicProductPricing,
} from "./product.utils.js";

// Show students only active products matching their saved academic track.
export const getStudentProducts = async (req, res, next) => {
  const student = await User.findUnique({ where: { id: req.authUser.id }, select: { trackId: true } });
  if (!student?.trackId) return next(new AppError(messages.academic.studentTrackRequired, 409));

  const { page, limit, subjectId, type } = req.validatedQuery;
  const where = {
    isActive: true,
    ...(type && { type }),
    course: { is: {
      trackId: student.trackId,
      track: { is: { isActive: true, stage: { in: Object.values(academicStages) }, system: { in: Object.values(academicSystems) }, grade: { in: [1, 2, 3] } } },
      subject: { is: { isActive: true } },
      ...(subjectId && { subjectId }),
      teacher: { is: { roles: roles.TEACHER, status: userStatuses.ACTIVE, teacherProfile: { is: { approvalStatus: teacherApprovalStatuses.APPROVED } } } },
    } },
    OR: [
      { type: productTypes.PACKAGE },
      { type: productTypes.LESSON, lesson: { is: { status: lessonStatuses.PUBLISHED } } },
    ],
  };
  const [products, total] = await Promise.all([
    Product.findMany({
      where,
      include: { course: { include: {
        track: { select: { id: true, name: true, system: true, stage: true, grade: true } },
        subject: { select: { id: true, name: true } },
      } } },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    Product.count({ where }),
  ]);
  const data = await Promise.all(products.map(async ({ course: { track, subject, ...course }, ...product }) => ({
    product: { ...product, courseId: { ...course, trackId: track, subjectId: subject } },
    pricing: publicProductPricing(await calculateProductPricing(product)),
  })));
  return res.status(200).json({
    message: messages.product.fetchedSuccessfully,
    success: true,
    count: total,
    data,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};

// Find an approved teacher-owned course for product management.
const getTeacherCourse = async (teacherId, courseId, next) => {
  const teacherProfile = await TeacherProfile.findFirst({
    where: {
      userId: teacherId,
      approvalStatus: teacherApprovalStatuses.APPROVED,
    },
  });

  if (!teacherProfile) {
    next(new AppError(messages.product.teacherApprovalRequired, 403));
    return null;
  }

  const course = await Course.findFirst({ where: { id: courseId, teacherId } });
  if (!course) {
    next(new AppError(messages.product.courseNotFound, 404));
    return null;
  }

  return course;
};

const formatProduct = (product) => {
  if (!product) return product;
  const { lessonLinks, ...rest } = product;
  if (product.type !== productTypes.PACKAGE) return rest;
  return {
    ...rest,
    lessonIds: Array.isArray(lessonLinks) ? lessonLinks.map(({ lessonId }) => lessonId) : [],
  };
};

// Atomically validate and synchronize explicit package lesson links inside a transaction.
const syncPackageLessons = async (transaction, current, lessonIds) => {
  if (lessonIds.length > current.announcedLessonCount) {
    throw new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR");
  }
  const existingLinks = Array.isArray(current.lessonLinks) ? current.lessonLinks : [];
  const existingIds = new Set(existingLinks.map(({ lessonId }) => lessonId));
  const lessons = lessonIds.length
    ? await transaction.lesson.findMany({
        where: { id: { in: lessonIds }, courseId: current.courseId },
        select: { id: true, isFree: true, status: true },
      })
    : [];
  if (lessons.length !== lessonIds.length) {
    throw new AppError(messages.product.lessonNotFound, 400);
  }
  const hasInvalidAddition = lessons.some(
    (lesson) =>
      !existingIds.has(lesson.id) &&
      (lesson.isFree === true || lesson.status === lessonStatuses.ARCHIVED)
  );
  if (hasInvalidAddition) {
    throw new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR");
  }
  const removed = existingLinks
    .filter(({ lessonId }) => !lessonIds.includes(lessonId))
    .map(({ lessonId }) => lessonId);
  if (
    removed.length &&
    (await transaction.productAccess.findFirst({ where: { productId: current.id }, select: { id: true } }))
  ) {
    throw new AppError(messages.error.relatedRecords, 409, "PRODUCT_LESSON_LOCKED");
  }
  if (removed.length) {
    await transaction.productLesson.deleteMany({
      where: { productId: current.id, lessonId: { in: removed } },
    });
  }
  if (lessonIds.length) {
    await transaction.productLesson.createMany({
      data: lessonIds.map((lessonId) => ({ productId: current.id, lessonId })),
      skipDuplicates: true,
    });
  }
  return transaction.productLesson.findMany({
    where: { productId: current.id },
    orderBy: { addedAt: "asc" },
  });
};

export const updateProductLessons = async (req, res, next) => {
  const product = await Product.findUnique({ where: { id: req.validatedParams.productId } });
  if (!product || product.type !== productTypes.PACKAGE) return next(new AppError(messages.product.notFound, 404));
  if (!(await getTeacherCourse(req.authUser.id, product.courseId, next))) return;
  const { lessonIds } = req.body;
  const links = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${product.id} FOR UPDATE`;
    const current = await transaction.product.findUnique({ where: { id: product.id }, include: { lessonLinks: true } });
    if (!current || current.type !== productTypes.PACKAGE) throw new AppError(messages.product.notFound, 404);
    return syncPackageLessons(transaction, current, lessonIds);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  const pricing = await calculateProductPricing(product);
  return res.status(200).json({
    message: messages.product.updated,
    success: true,
    data: links,
    lessonIds: links.map(({ lessonId }) => lessonId),
    product: formatProduct({ ...product, lessonLinks: links }),
    pricing: publicProductPricing(pricing, true),
  });
};

// Create a single-lesson product or a course package with teacher-set pricing.
export const createProduct = async (req, res, next) => {
  const { courseId, type, lessonId, name, price, announcedLessonCount, lessonIds } = req.body;
  const course = await getTeacherCourse(req.authUser.id, courseId, next);
  if (!course) return;

  let productName = name;
  let productLessonId = null;
  if (type === productTypes.LESSON) {
    const lesson = await Lesson.findFirst({
      where: {
        id: lessonId,
        courseId: course.id,
        status: { in: [lessonStatuses.DRAFT, lessonStatuses.PUBLISHED] },
      },
    });

    if (!lesson) {
      return next(new AppError(messages.product.lessonNotFound, 404));
    }
    if (lesson.isFree) {
      return next(new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR"));
    }

    const existingProduct = await Product.findFirst({
      where: { type: productTypes.LESSON, lessonId: lesson.id },
      select: { id: true },
    });
    if (existingProduct) {
      return next(new AppError(messages.product.duplicateProduct, 409));
    }

    productName = lesson.title;
    productLessonId = lesson.id;
  }

  if (type === productTypes.PACKAGE) {
    if (Array.isArray(lessonIds) && lessonIds.length > announcedLessonCount) {
      return next(new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR"));
    }
    const existingPackage = await Product.findFirst({
      where: { courseId: course.id, type, name },
      select: { id: true },
    });
    if (existingPackage) {
      return next(new AppError(messages.product.duplicateProduct, 409));
    }
  }

  const product = await prisma.$transaction(async (transaction) => {
    const created = await transaction.product.create({
      data: {
        courseId: course.id,
        lessonId: productLessonId,
        type,
        name: productName,
        price,
        ...(type === productTypes.PACKAGE && { announcedLessonCount }),
      },
    });
    let lessonLinks = [];
    if (type === productTypes.PACKAGE && Array.isArray(lessonIds) && lessonIds.length) {
      lessonLinks = await syncPackageLessons(transaction, { ...created, lessonLinks: [] }, lessonIds);
    }
    await notifyCourseStudents({
      courseId: course.id, type: "product_created", title: "New learning product", body: created.name,
      entityId: created.id, eventKey: `product_created:${created.id}`,
    }, transaction);
    return { ...created, lessonLinks };
  });
  const pricing = await calculateProductPricing(product);

  return res.status(201).json({
    message: messages.product.created,
    success: true,
    data: { product: formatProduct(product), pricing: publicProductPricing(pricing, true) },
  });
};

// List products owned by the authenticated teacher with current price breakdowns.
export const getMyProducts = async (req, res, next) => {
  const teacherProfile = await TeacherProfile.findFirst({
    where: {
      userId: req.authUser.id,
      approvalStatus: teacherApprovalStatuses.APPROVED,
    },
  });

  if (!teacherProfile) {
    return next(new AppError(messages.product.teacherApprovalRequired, 403));
  }

  const courses = await Course.findMany({
    where: { teacherId: req.authUser.id },
    select: { id: true },
  });
  const courseIds = courses.map(({ id }) => id);
  const products = await Product.findMany({
    where: { courseId: { in: courseIds } },
    include: {
      lessonLinks: { select: { lessonId: true }, orderBy: { addedAt: "asc" } },
      course: {
        include: {
          track: { select: { id: true, system: true, stage: true, grade: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  const data = await Promise.all(
    products.map(async ({ course: { track, subject, ...course }, ...product }) => ({
      product: formatProduct({
        ...product,
        courseId: {
          ...course,
          trackId: track,
          subjectId: subject,
        },
      }),
      pricing: publicProductPricing(await calculateProductPricing(product), true),
    }))
  );

  return res.status(200).json({
    message: messages.product.fetchedSuccessfully,
    success: true,
    count: data.length,
    data,
  });
};

// Return the current price breakdown for an active product (never exposing financial shares).
export const getProductPricing = async (req, res, next) => {
  const product = await Product.findFirst({
    where: { id: req.validatedParams.productId, isActive: true },
    include: { lessonLinks: { select: { lessonId: true }, orderBy: { addedAt: "asc" } } },
  });

  if (!product) {
    return next(new AppError(messages.product.notFound, 404));
  }

  const pricing = await calculateProductPricing(product);
  return res.status(200).json({
    message: messages.product.fetchedSuccessfully,
    success: true,
    data: { product: formatProduct(product), pricing: publicProductPricing(pricing) },
  });
};

// Update an owned product's name, full price, package size, linked lessons, or active state.
export const updateProduct = async (req, res, next) => {
  const product = await Product.findUnique({
    where: { id: req.validatedParams.productId },
  });
  if (!product) {
    return next(new AppError(messages.product.notFound, 404));
  }

  const course = await getTeacherCourse(req.authUser.id, product.courseId, next);
  if (!course) return;

  if (
    product.type === productTypes.LESSON &&
    (req.body.announcedLessonCount !== undefined || req.body.lessonIds !== undefined)
  ) {
    return next(new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR"));
  }

  const { lessonIds, ...productFields } = req.body;
  const updatedProduct = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${product.id} FOR UPDATE`;
    const current = await transaction.product.findUnique({
      where: { id: product.id },
      include: { lessonLinks: { orderBy: { addedAt: "asc" } } },
    });
    const nextAnnouncedCount = productFields.announcedLessonCount ?? current.announcedLessonCount;
    const effectiveLessonCount =
      lessonIds !== undefined ? lessonIds.length : current.lessonLinks.length;
    if (
      current.type === productTypes.PACKAGE &&
      effectiveLessonCount > nextAnnouncedCount
    ) {
      throw new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR");
    }
    const updated = Object.keys(productFields).length
      ? await transaction.product.update({ where: { id: product.id }, data: productFields })
      : current;
    const finalLinks =
      current.type === productTypes.PACKAGE && lessonIds !== undefined
        ? await syncPackageLessons(transaction, { ...updated, lessonLinks: current.lessonLinks }, lessonIds)
        : current.lessonLinks;
    await notifyCourseStudents({
      courseId: product.courseId, lessonId: product.lessonId, type: "product_updated", title: "Learning product updated", body: updated.name,
      entityId: updated.id, eventKey: `product_updated:${updated.id}:${updated.updatedAt.toISOString()}`,
    }, transaction);
    return { ...updated, lessonLinks: finalLinks };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  return res.status(200).json({
    message: messages.product.updated,
    success: true,
    data: {
      product: formatProduct(updatedProduct),
      pricing: publicProductPricing(await calculateProductPricing(updatedProduct), true),
    },
  });
};

// Return the current platform commission to the super admin.
export const getPlatformCommission = async (req, res) => {
  const settings = await getPlatformSettings();

  return res.status(200).json({
    message: messages.product.commissionFetched,
    success: true,
    data: { commissionPercentage: settings.commissionPercentage },
  });
};

// Update the platform commission setting as the super admin.
export const updatePlatformCommission = async (req, res) => {
  const settings = await prisma.$transaction(async (transaction) => {
    const updated = await transaction.platformSettings.upsert({
      where: { settingsKey: "platform" },
      update: { commissionPercentage: req.body.commissionPercentage },
      create: {
        id: "platform",
        settingsKey: "platform",
        commissionPercentage: req.body.commissionPercentage,
      },
    });
    const teachers = await transaction.teacherProfile.findMany({ where: { commissionPercentage: null }, select: { userId: true } });
    if (req.authUser?.id && transaction.auditLog?.create) {
      await transaction.auditLog.create({
        data: {
          actorId: req.authUser.id,
          action: "platform_commission_updated",
          entityType: "platform_settings",
          entityId: updated.id,
          details: { commissionPercentage: updated.commissionPercentage },
        },
      });
    }
    await fanoutNotification({
      userIds: teachers.map(({ userId }) => userId), managerRoles: [roles.SUPER_ADMIN],
      type: "platform_commission_changed", title: "Platform commission updated", body: `${updated.commissionPercentage}%`,
      entityId: updated.id, eventKey: `platform_commission:${updated.updatedAt.toISOString()}`,
    }, transaction);
    return updated;
  });

  return res.status(200).json({
    message: messages.product.commissionUpdated,
    success: true,
    data: { commissionPercentage: settings.commissionPercentage },
  });
};

// Return a teacher's custom commission or the current platform default.
export const getTeacherCommission = async (req, res, next) => {
  const teacherProfile = await TeacherProfile.findUnique({
    where: { userId: req.validatedParams.teacherId },
  });

  if (!teacherProfile) {
    return next(new AppError(messages.teacher.profileNotFound, 404));
  }

  const settings = await getPlatformSettings();
  const usesPlatformDefault = teacherProfile.commissionPercentage == null;

  return res.status(200).json({
    message: messages.product.teacherCommissionFetched,
    success: true,
    data: {
      teacherId: teacherProfile.userId,
      commissionPercentage: usesPlatformDefault
        ? settings.commissionPercentage
        : teacherProfile.commissionPercentage,
      usesPlatformDefault,
      defaultCommissionPercentage: settings.commissionPercentage,
    },
  });
};

// Set a teacher-specific commission or clear it to use the platform default.
export const updateTeacherCommission = async (req, res, next) => {
  const teacherProfile = await TeacherProfile.findUnique({
    where: { userId: req.validatedParams.teacherId },
  });

  if (!teacherProfile) {
    return next(new AppError(messages.teacher.profileNotFound, 404));
  }

  const updatedProfile = await prisma.$transaction(async (transaction) => {
    const updated = await transaction.teacherProfile.update({
      where: { id: teacherProfile.id },
      data: { commissionPercentage: req.body.commissionPercentage },
    });
    if (req.authUser?.id && transaction.auditLog?.create) {
      await transaction.auditLog.create({
        data: {
          actorId: req.authUser.id,
          action: "teacher_commission_updated",
          entityType: "teacher_profile",
          entityId: updated.userId,
          details: { from: teacherProfile.commissionPercentage, to: updated.commissionPercentage },
        },
      });
    }
    if (teacherProfile.commissionPercentage !== updated.commissionPercentage) await fanoutNotification({
      userIds: [updated.userId], managerRoles: notificationManagers,
      type: "teacher_commission_changed", title: "Teacher commission updated", body: `${updated.commissionPercentage ?? "Platform default"}`,
      entityId: updated.userId, eventKey: `teacher_commission:${updated.id}:${updated.updatedAt.toISOString()}`,
    }, transaction);
    return updated;
  });
  const settings = await getPlatformSettings();
  const usesPlatformDefault = updatedProfile.commissionPercentage == null;

  return res.status(200).json({
    message: messages.product.teacherCommissionUpdated,
    success: true,
    data: {
      teacherId: updatedProfile.userId,
      commissionPercentage: usesPlatformDefault
        ? settings.commissionPercentage
        : updatedProfile.commissionPercentage,
      usesPlatformDefault,
      defaultCommissionPercentage: settings.commissionPercentage,
    },
  });
};
