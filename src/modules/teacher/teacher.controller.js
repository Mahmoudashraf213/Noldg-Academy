import { AppError } from "../../utils/appError.js";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { messages } from "../../utils/constant/messages.js";
import bcrypt from "bcrypt";
import {
  roles,
  teacherApprovalStatuses,
  userStatuses,
  academicStages,
  academicSystems,
  lessonStatuses,
  orderStatuses,
  productTypes,
} from "../../utils/constant/enum.js";
import {
  prisma,
  TeacherProfile,
  TrackSubject,
  User,
} from "../../../db/index.js";
import {
  deleteCloudImage,
  optimizeCloudinaryImageUrl,
  uploadCompressedProfileImage,
} from "../../utils/cloud.js";
import { deleteFile } from "../../utils/file-functions.js";
import { queueMediaCleanup } from "../../utils/media-cleanup.js";
import { syncTeacherCourses } from "../course/course.utils.js";
import { calculateProductPricing } from "../product/product.utils.js";
import { normalizePhone } from "../../utils/phone.js";
import { purgeExpiredPendingDeletionIfNeeded } from "../auth/account-deletion.utils.js";
import { isSingleSpecialtySelection } from "../academic/academic-specialty.js";

const LEGACY_TO_TARGET_SYSTEM = {
  al_azhar: "azhar",
  egyptian_baccalaureate: "egyptian_bacc",
};
const toTargetSystem = (system) => LEGACY_TO_TARGET_SYSTEM[system] || system;
const toTargetStage = (stage) => (stage === academicStages.PREPARATORY ? "prep" : stage);

const computeLessonAvailability = (lesson, now) => {
  const from = lesson.availableFrom ? new Date(lesson.availableFrom) : null;
  const until = lesson.availableUntil ? new Date(lesson.availableUntil) : null;
  if (from && now < from) return "upcoming";
  if (until && now > until) return "ended";
  return "available";
};

const buildTeacherBrowseMetrics = async (teacherIds, effectiveTrackId, subjectId, now) => {
  const metrics = new Map(
    teacherIds.map((id) => [id, { startingPrice: null, hasFreeLessons: false, coursesCount: 0 }])
  );
  if (!teacherIds.length || !prisma?.course?.findMany) return metrics;
  const courses = await prisma.course.findMany({
    where: {
      teacherId: { in: teacherIds },
      ...(effectiveTrackId ? { trackId: effectiveTrackId } : {}),
      ...(subjectId ? { subjectId } : {}),
      track: { is: { isActive: true } },
      subject: { is: { isActive: true } },
      lessons: { some: { status: lessonStatuses.PUBLISHED } },
    },
    select: {
      id: true,
      teacherId: true,
      lessons: {
        where: { status: lessonStatuses.PUBLISHED },
        select: { id: true, isFree: true, availableFrom: true, availableUntil: true },
      },
      products: {
        where: { isActive: true },
        select: { id: true, courseId: true, lessonId: true, type: true, price: true, announcedLessonCount: true, isActive: true },
      },
    },
  });

  for (const course of courses) {
    const entry = metrics.get(course.teacherId);
    if (!entry) continue;
    entry.coursesCount += 1;
    if (
      course.lessons.some(
        (lesson) => lesson.isFree && computeLessonAvailability(lesson, now) !== "ended"
      )
    ) {
      entry.hasFreeLessons = true;
    }
    for (const product of course.products) {
      const pricing = await calculateProductPricing(product, now);
      if (pricing.isPurchasable) {
        const priceNow = Math.round(pricing.currentPrice);
        if (entry.startingPrice === null || priceNow < entry.startingPrice) {
          entry.startingPrice = priceNow;
        }
      }
    }
  }
  return metrics;
};

// Upload a compressed teacher image to Cloudinary and remove its local copy.
const uploadTeacherImage = async (file) => {
  try {
    return await uploadCompressedProfileImage(file.path, "noldg_academy/teachers");
  } finally {
    deleteFile(file.path);
  }
};

const discardTeacherImage = async (image) => {
  if (!image?.publicId) return;
  try { await deleteCloudImage(image.publicId); } catch {
    await queueMediaCleanup(image, "image", false).catch((error) => console.error(messages.error.cleanupFailed, error.code || error.name));
  }
};

// Keep the existing teacher response shape while reading normalized offering rows.
const formatTeacherProfile = (profile, populatedOfferings = false) => {
  if (!profile) return profile;
  const { offerings, ...profileData } = profile;

  return {
    ...profileData,
    ...(offerings && {
      offerings: offerings.map(({ trackId, subjectId, track, subject }) => ({
        trackId: populatedOfferings ? track : trackId,
        subjectId: populatedOfferings ? subject : subjectId,
      })),
    }),
  };
};

// Check that every declared subject is linked to an active study track.
const validateOfferings = async (offerings) => {
  const keys = offerings.map(
    ({ trackId, subjectId }) => `${trackId}:${subjectId}`
  );

  if (new Set(keys).size !== keys.length) {
    return { error: messages.teacher.duplicateOffering };
  }

  const links = await TrackSubject.findMany({
    where: {
      OR: offerings.map(({ trackId, subjectId }) => ({ trackId, subjectId })),
      track: { is: { isActive: true, NOT: { system: { in: [academicSystems.AMERICAN_DIPLOMA, academicSystems.EGYPTIAN_BACCALAUREATE] }, stage: { not: academicStages.SECONDARY } } } },
      subject: { is: { isActive: true } },
    },
    select: { trackId: true, subjectId: true, subject: { select: { name: true } } },
  });
  const activeKeys = new Set(
    links.map(({ trackId, subjectId }) => `${trackId}:${subjectId}`)
  );

  if (keys.some((key) => !activeKeys.has(key))) {
    return { error: messages.teacher.offeringNotFound };
  }

  if (!isSingleSpecialtySelection(links)) {
    return { error: messages.teacher.singleSpecialtyRequired, code: "SINGLE_SPECIALTY_ONLY" };
  }

  return { value: offerings };
};

// Create a teacher account (phone-only, auto-verified) and submit its profile for approval.
export const signupTeacher = async (req, res, next) => {
  const { name, phone, password, bio, offerings } = req.body;
  const validation = await validateOfferings(offerings);
  if (validation.error) {
    return next(new AppError(validation.error, 400, validation.code));
  }

  const normalizedPhone = normalizePhone(phone);
  const trimmedName = name.trim();
  const existingUser = await User.findFirst({
    where: { phone: normalizedPhone },
  });
  const userExists = existingUser && !(await purgeExpiredPendingDeletionIfNeeded(existingUser)) ? existingUser : null;

  if (userExists) {
    return next(new AppError(messages.user.phoneTaken, 409, "PHONE_TAKEN"));
  }

  const profileImage = req.file ? await uploadTeacherImage(req.file) : null;
  const hashedPassword = await bcrypt.hash(password, 10);
  let result;
  try {
    result = await prisma.$transaction(async (transaction) => {
      const user = await transaction.user.create({
        data: {
          name: trimmedName,
          phone: normalizedPhone,
          password: hashedPassword,
          roles: roles.TEACHER,
          status: userStatuses.ACTIVE,
          isVerified: true,
          termsAcceptedAt: new Date(),
        },
      });
      const submittedAt = new Date();
      const application = await transaction.teacherProfile.create({
        data: {
          userId: user.id,
          bio,
          profileImage,
          statusHistory: [{ status: teacherApprovalStatuses.PENDING, occurredAt: submittedAt.toISOString() }],
          offerings: { create: offerings },
        },
        include: { offerings: true },
      });

      await fanoutNotification({
        userIds: [user.id], managerRoles: notificationManagers,
        type: "teacher_application_submitted", title: "Teacher application submitted", body: user.name,
        entityId: application.id, eventKey: `teacher_application:${application.id}`,
      }, transaction);
      await syncTeacherCourses(user.id, offerings, transaction);
      return { user, application };
    });
  } catch (error) {
    await discardTeacherImage(profileImage);
    throw error;
  }
  const { user, application } = result;

  return res.status(201).json({
    message: messages.teacher.signupCreated,
    success: true,
    data: {
      user: { id: user.id, name: user.name, phone: user.phone, roles: user.roles },
      application: formatTeacherProfile(application),
    },
    userId: user.id,
    applicationStatus: application.approvalStatus,
    emailVerificationRequired: false,
  });
};

// Resubmit a rejected teacher application with updated teaching declarations.
export const applyAsTeacher = async (req, res, next) => {
  if (req.authUser.roles !== roles.TEACHER) {
    return next(new AppError(messages.teacher.userNotEligible, 403));
  }

  const validation = await validateOfferings(req.body.offerings);
  if (validation.error) {
    return next(new AppError(validation.error, 400, validation.code));
  }

  const existingApplication = await TeacherProfile.findUnique({
    where: { userId: req.authUser.id },
    include: { offerings: true },
  });

  if (!existingApplication) {
    return next(new AppError(messages.teacher.applicationNotFound, 404));
  }

  if (existingApplication.approvalStatus !== teacherApprovalStatuses.REJECTED) {
    return next(new AppError(messages.teacher.applicationAlreadyExists, 409));
  }

  const normalizedPhone = req.body.phone ? normalizePhone(req.body.phone) : undefined;
  if (normalizedPhone && normalizedPhone !== req.authUser.phone) {
    const phoneExists = await User.findFirst({ where: { phone: normalizedPhone, id: { not: req.authUser.id } } });
    if (phoneExists && !(await purgeExpiredPendingDeletionIfNeeded(phoneExists))) {
      return next(new AppError(messages.user.phoneTaken, 409, "PHONE_TAKEN"));
    }
  }

  const profileImage = req.file ? await uploadTeacherImage(req.file) : undefined;
  const previousImagePublicId = existingApplication.profileImage?.publicId;
  let application;
  try {
    application = await prisma.$transaction(async (transaction) => {
      const claim = await transaction.teacherProfile.updateMany({
        where: { id: existingApplication.id, approvalStatus: teacherApprovalStatuses.REJECTED },
        data: { approvalStatus: teacherApprovalStatuses.PENDING },
      });
      if (!claim.count) throw new AppError(messages.teacher.applicationAlreadyExists, 409, "ALREADY_REVIEWED");
      const userData = {
        ...(req.body.name && { name: req.body.name.trim() }),
        ...(normalizedPhone && { phone: normalizedPhone }),
      };
      if (Object.keys(userData).length) {
        await transaction.user.update({ where: { id: req.authUser.id }, data: userData });
      }
      const resubmittedAt = new Date();
      const priorHistory = Array.isArray(existingApplication.statusHistory) ? existingApplication.statusHistory : [];
      const updated = await transaction.teacherProfile.update({
        where: { id: existingApplication.id },
        data: {
          bio: req.body.bio,
          approvalStatus: teacherApprovalStatuses.PENDING,
          rejectionReason: null,
          reviewedBy: null,
          reviewedAt: null,
          statusHistory: [...priorHistory, { status: teacherApprovalStatuses.PENDING, occurredAt: resubmittedAt.toISOString() }],
          ...(profileImage && { profileImage }),
          offerings: {
            deleteMany: {},
            create: req.body.offerings,
          },
        },
        include: {
          user: { select: { id: true, name: true, phone: true, roles: true } },
          offerings: {
            include: {
              track: { select: { id: true, system: true, stage: true, grade: true, name: true, isActive: true } },
              subject: { select: { id: true, name: true, isActive: true } },
            },
          },
        },
      });
      await fanoutNotification({
        userIds: [updated.userId], managerRoles: notificationManagers,
        type: "teacher_application_submitted", title: "Teacher application resubmitted", body: req.authUser.name,
        entityId: updated.id, eventKey: `teacher_application:${updated.id}:${updated.updatedAt.toISOString()}`,
      }, transaction);
      await syncTeacherCourses(existingApplication.userId, req.body.offerings, transaction);
      return updated;
    });
  } catch (error) {
    await discardTeacherImage(profileImage);
    throw error;
  }

  if (profileImage && previousImagePublicId && previousImagePublicId !== profileImage.publicId) {
    await discardTeacherImage({ publicId: previousImagePublicId });
  }

  const { user: updatedOwner, ...updatedProfileRest } = application;
  const formattedApplication = updatedOwner
    ? formatTeacherProfile({ ...updatedProfileRest, userId: updatedOwner }, true)
    : formatTeacherProfile(application);

  return res.status(201).json({
    message: messages.teacher.applicationCreated,
    success: true,
    data: formattedApplication,
  });
};

// Update the authenticated applicant's or teacher's profile and offerings.
export const updateMyTeacherProfile = async (req, res, next) => {
  const { name, phone, bio, offerings } = req.body;
  if (
    name === undefined &&
    phone === undefined &&
    bio === undefined &&
    offerings === undefined &&
    !req.file
  ) {
    return next(new AppError(messages.teacher.profileUpdateRequired, 400));
  }

  if (offerings !== undefined) {
    const validation = await validateOfferings(offerings);
    if (validation.error) {
      return next(new AppError(validation.error, 400, validation.code));
    }
  }

  const profile = await TeacherProfile.findFirst({
    where: {
      userId: req.authUser.id,
      approvalStatus: {
        in: [teacherApprovalStatuses.PENDING, teacherApprovalStatuses.APPROVED],
      },
    },
    include: { offerings: true },
  });

  if (!profile) {
    return next(new AppError(messages.teacher.applicationNotFound, 404));
  }

  const user = await User.findUnique({ where: { id: req.authUser.id } });
  if (!user) {
    return next(new AppError(messages.user.notExist, 404));
  }

  const normalizedPhone = phone ? normalizePhone(phone) : undefined;
  if (normalizedPhone && normalizedPhone !== user.phone) {
    const phoneExists = await User.findFirst({ where: { phone: normalizedPhone, id: { not: user.id } } });
    if (phoneExists && !(await purgeExpiredPendingDeletionIfNeeded(phoneExists))) {
      return next(new AppError(messages.user.phoneTaken, 409, "PHONE_TAKEN"));
    }
  }

  const normalizedName = name?.trim();
  const profileImage = req.file ? await uploadTeacherImage(req.file) : undefined;
  const previousImagePublicId = profile.profileImage?.publicId;
  const userData = {
    ...(normalizedName && { name: normalizedName }),
    ...(normalizedPhone && { phone: normalizedPhone }),
  };
  let updatedProfile;
  try {
    updatedProfile = await prisma.$transaction(async (transaction) => {
      if (Object.keys(userData).length > 0) {
        await transaction.user.update({
          where: { id: user.id },
          data: userData,
        });
      }

      const updated = await transaction.teacherProfile.update({
        where: { id: profile.id },
        data: {
          ...(bio !== undefined && { bio }),
          ...(profileImage && { profileImage }),
          ...(offerings !== undefined && {
            offerings: { deleteMany: {}, create: offerings },
          }),
        },
        include: { offerings: true },
      });
      if (offerings !== undefined) await syncTeacherCourses(profile.userId, offerings, transaction);
      return updated;
    });
  } catch (error) {
    await discardTeacherImage(profileImage);
    throw error;
  }

  if (profileImage && previousImagePublicId && previousImagePublicId !== profileImage.publicId) {
    await discardTeacherImage({ publicId: previousImagePublicId });
  }

  const finalName = normalizedName ?? user.name;
  const finalPhone = normalizedPhone ?? user.phone;
  const avatarUrl = updatedProfile.profileImage?.url;
  const formatted = formatTeacherProfile(updatedProfile);

  return res.status(200).json({
    message: messages.teacher.profileUpdated,
    success: true,
    name: finalName,
    phone: finalPhone,
    bio: updatedProfile.bio,
    ...(avatarUrl ? { avatarUrl, imageUrl: avatarUrl } : {}),
    data: {
      ...formatted,
      name: finalName,
      phone: finalPhone,
      ...(avatarUrl ? { avatarUrl, imageUrl: avatarUrl } : {}),
      user: { id: user.id, name: finalName, phone: finalPhone },
    },
  });
};

// Return the authenticated user's current teacher application.
export const getMyTeacherApplication = async (req, res, next) => {
  const application = await TeacherProfile.findUnique({
    where: { userId: req.authUser.id },
    include: {
      offerings: {
        include: {
          track: { select: { id: true, system: true, stage: true, grade: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!application) {
    return next(new AppError(messages.teacher.applicationNotFound, 404));
  }

  return res.status(200).json({
    message: messages.teacher.fetchedSuccessfully,
    success: true,
    data: formatTeacherProfile(application, true),
  });
};

// List teacher applications for account managers.
export const getTeacherApplications = async (req, res) => {
  const { page, status, q } = req.validatedQuery;
  const limit = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const skip = (page - 1) * limit;
  const userFilter = {
    status: { notIn: [userStatuses.DELETED, userStatuses.PENDING_DELETION] },
    ...(q && { OR: ["name", "phone"].map((field) => ({ [field]: { contains: q, mode: "insensitive" } })) }),
  };
  const where = { ...(status && { approvalStatus: status }), user: { is: userFilter } };
  const [applications, total] = await Promise.all([
    TeacherProfile.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, phone: true, roles: true } },
        offerings: {
          include: {
            track: { select: { id: true, system: true, stage: true, grade: true, name: true, isActive: true } },
            subject: { select: { id: true, name: true, isActive: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    TeacherProfile.count({ where }),
  ]);

  const data = applications.map(({ user, ...profile }) =>
    formatTeacherProfile({ ...profile, userId: user }, true)
  );

  return res.status(200).json({
    message: messages.teacher.fetchedSuccessfully,
    success: true,
    count: total,
    data,
    items: data,
    page,
    pageSize: limit,
    total,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};

export const getTeacherApplicationById = async (req, res, next) => {
  const application = await TeacherProfile.findUnique({
    where: { id: req.validatedParams.applicationId },
    include: {
      user: { select: { id: true, name: true, phone: true, roles: true } },
      offerings: { include: { track: true, subject: true } },
    },
  });
  if (!application) return next(new AppError(messages.teacher.applicationNotFound, 404));
  const { user, ...profile } = application;
  return res.status(200).json({ message: messages.teacher.fetchedSuccessfully, success: true, data: formatTeacherProfile({ ...profile, userId: user }, true) });
};

// Approve or reject a pending teacher application.
export const reviewTeacherApplication = async (req, res, next) => {
  const { applicationId } = req.validatedParams;
  const { status, reason } = req.body;
  const application = await TeacherProfile.findUnique({
    where: { id: applicationId },
  });

  if (!application) {
    return next(new AppError(messages.teacher.applicationNotFound, 404));
  }
  if (application.approvalStatus !== teacherApprovalStatuses.PENDING) {
    return next(new AppError(messages.teacher.applicationAlreadyExists, 409, "ALREADY_REVIEWED"));
  }

  if (status === teacherApprovalStatuses.APPROVED) {
    const user = await User.findFirst({
      where: {
        id: application.userId,
        roles: roles.TEACHER,
        status: userStatuses.ACTIVE,
      },
    });

    if (!user) {
      return next(new AppError(messages.teacher.userNotActive, 409));
    }
  }

  const updatedApplication = await prisma.$transaction(async (transaction) => {
    const reviewedAt = new Date();
    const priorHistory = Array.isArray(application.statusHistory) ? application.statusHistory : [];
    const review = await transaction.teacherProfile.updateMany({
      where: { id: applicationId, approvalStatus: teacherApprovalStatuses.PENDING },
      data: {
        approvalStatus: status,
        reviewedBy: req.authUser.id,
        reviewedAt,
        rejectionReason: status === teacherApprovalStatuses.REJECTED ? reason : null,
        statusHistory: [
          ...priorHistory,
          {
            status,
            reason: reason || null,
            reviewedBy: req.authUser.id,
            occurredAt: reviewedAt.toISOString(),
            reviewedAt: reviewedAt.toISOString(),
          },
        ],
      },
    });

    if (!review.count) throw new AppError(messages.teacher.applicationAlreadyExists, 409, "ALREADY_REVIEWED");
    await transaction.auditLog.create({
      data: {
        actorId: req.authUser.id,
        action: "teacher_application_reviewed",
        entityType: "teacher_application",
        entityId: applicationId,
        details: { status, reason: reason || "" },
      },
    });
    const updated = await transaction.teacherProfile.findUnique({
      where: { id: applicationId },
      include: {
        user: { select: { id: true, name: true, phone: true, roles: true } },
        offerings: {
          include: {
            track: { select: { id: true, system: true, stage: true, grade: true, name: true, isActive: true } },
            subject: { select: { id: true, name: true, isActive: true } },
          },
        },
      },
    });
    await fanoutNotification({
      userIds: [updated.userId], managerRoles: notificationManagers,
      type: `teacher_application_${status}`, title: `Teacher application ${status}`, body: `Your teacher application has been ${status}.`,
      entityId: updated.id, eventKey: `teacher_review:${updated.id}:${updated.updatedAt.toISOString()}`,
    }, transaction);
    return updated;
  });

  const { user: reviewedOwner, ...reviewedProfileRest } = updatedApplication;
  const formattedReview = reviewedOwner
    ? formatTeacherProfile({ ...reviewedProfileRest, userId: reviewedOwner }, true)
    : formatTeacherProfile(updatedApplication);

  return res.status(200).json({
    message:
      status === teacherApprovalStatuses.APPROVED
        ? messages.teacher.approved
        : messages.teacher.rejected,
    success: true,
    data: formattedReview,
  });
};

// List approved teachers for public discovery and track-isolated student browsing.
export const getPublicTeachers = async (req, res) => {
  const query = req.validatedQuery || {};
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? query.limit ?? 20;
  const { subjectId, minRating, hasFreeLessons, q, sort = "newest" } = query;
  const effectiveTrackId =
    req.authUser?.roles === roles.STUDENT
      ? (req.authUser.trackId ?? null)
      : (query.trackId ?? null);
  const now = new Date();

  const offeringFilter = {
    track: { is: { isActive: true } },
    subject: { is: { isActive: true } },
    ...(effectiveTrackId ? { trackId: effectiveTrackId } : {}),
    ...(subjectId ? { subjectId } : {}),
  };

  const where = {
    approvalStatus: teacherApprovalStatuses.APPROVED,
    user: { is: { roles: roles.TEACHER, status: userStatuses.ACTIVE } },
    ...((effectiveTrackId || subjectId) ? { offerings: { some: offeringFilter } } : {}),
    ...(q
      ? {
          OR: [
            { user: { is: { name: { contains: q, mode: "insensitive" } } } },
            { bio: { contains: q, mode: "insensitive" } },
            { offerings: { some: { subject: { is: { name: { contains: q, mode: "insensitive" } } } } } },
            {
              user: {
                is: {
                  courses: {
                    some: {
                      ...(effectiveTrackId ? { trackId: effectiveTrackId } : {}),
                      ...(subjectId ? { subjectId } : {}),
                      lessons: {
                        some: {
                          status: lessonStatuses.PUBLISHED,
                          title: { contains: q, mode: "insensitive" },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        }
      : {}),
  };

  const teachers = await TeacherProfile.findMany({
    where,
    select: {
      id: true,
      userId: true,
      bio: true,
      profileImage: true,
      createdAt: true,
      user: { select: { id: true, name: true } },
      offerings: {
        where: {
          track: { is: { isActive: true } },
          subject: { is: { isActive: true } },
          ...(effectiveTrackId ? { trackId: effectiveTrackId } : {}),
        },
        include: {
          track: { select: { id: true, system: true, stage: true, grade: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const teacherIds = teachers.map(({ userId }) => userId);
  const [summaries, metrics] = await Promise.all([
    teacherIds.length
      ? prisma.teacherRating.groupBy({
          by: ["teacherId"],
          where: { teacherId: { in: teacherIds } },
          _count: { _all: true },
          _avg: { stars: true },
        })
      : [],
    buildTeacherBrowseMetrics(teacherIds, effectiveTrackId, subjectId, now),
  ]);
  const ratings = new Map(summaries.map((summary) => [summary.teacherId, summary]));

  let combined = teachers.map(({ user, ...profile }) => {
    const formatted = formatTeacherProfile({ ...profile, userId: user }, true);
    const summary = ratings.get(user.id);
    const ratingCount = summary?._count._all ?? 0;
    const ratingAverage = ratingCount >= 3 ? Number(summary._avg.stars.toFixed(2)) : null;
    const metric = metrics.get(user.id) ?? { startingPrice: null, hasFreeLessons: false, coursesCount: 0 };
    const subjects = [
      ...new Map(
        (formatted.offerings || [])
          .filter(({ subjectId: sub }) => sub?.id)
          .map(({ subjectId: sub }) => [sub.id, { id: sub.id, name: sub.name }])
      ).values(),
    ];
    const coursesCount = metric.coursesCount || (formatted.offerings || []).length;
    const createdAtIso = (profile.createdAt ? new Date(profile.createdAt) : now).toISOString();
    const optimizedPhotoUrl = optimizeCloudinaryImageUrl(profile.profileImage?.url) ?? null;
    const item = {
      id: user.id,
      name: user.name,
      photoUrl: optimizedPhotoUrl,
      bioExcerpt: (profile.bio || "").slice(0, 180),
      subjects,
      coursesCount,
      ratingCount,
      ratingAverage,
      startingPrice: metric.startingPrice,
      hasFreeLessons: metric.hasFreeLessons,
      createdAt: createdAtIso,
    };
    return {
      raw: {
        ...formatted,
        coursesCount,
        ratingCount,
        ratingAverage,
        startingPrice: metric.startingPrice,
        hasFreeLessons: metric.hasFreeLessons,
      },
      item,
      createdAtMs: profile.createdAt ? new Date(profile.createdAt).getTime() : 0,
    };
  });

  if (minRating !== undefined) {
    combined = combined.filter(
      ({ item }) => item.ratingAverage !== null && item.ratingAverage >= minRating
    );
  }
  if (hasFreeLessons !== undefined) {
    combined = combined.filter(({ item }) => item.hasFreeLessons === hasFreeLessons);
  }

  if (sort === "rating") {
    combined.sort(
      (a, b) =>
        (b.item.ratingAverage ?? -1) - (a.item.ratingAverage ?? -1) ||
        b.item.ratingCount - a.item.ratingCount ||
        b.createdAtMs - a.createdAtMs
    );
  } else if (sort === "priceAsc") {
    combined.sort(
      (a, b) =>
        (a.item.startingPrice ?? Number.MAX_SAFE_INTEGER) -
          (b.item.startingPrice ?? Number.MAX_SAFE_INTEGER) ||
        b.createdAtMs - a.createdAtMs
    );
  } else if (sort === "priceDesc") {
    combined.sort(
      (a, b) =>
        (b.item.startingPrice ?? -1) - (a.item.startingPrice ?? -1) ||
        b.createdAtMs - a.createdAtMs
    );
  } else {
    combined.sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  const total = combined.length;
  const skip = (page - 1) * pageSize;
  const sliced = combined.slice(skip, skip + pageSize);
  const data = sliced.map(({ raw }) => raw);
  const items = sliced.map(({ item }) => item);

  return res.status(200).json({
    message: messages.teacher.fetchedSuccessfully,
    success: true,
    count: total,
    data,
    items,
    page,
    pageSize,
    total,
    serverNow: now.toISOString(),
    pagination: { page, limit: pageSize, total, pages: Math.ceil(total / pageSize) },
  });
};

// Get one approved teacher's public profile and published track-scoped courses by user ID.
export const getPublicTeacherProfile = async (req, res, next) => {
  const teacherId = req.validatedParams.teacherId;
  const now = new Date();
  const effectiveTrackId =
    req.authUser?.roles === roles.STUDENT
      ? (req.authUser.trackId ?? null)
      : (req.validatedQuery?.trackId ?? null);

  const profile = await TeacherProfile.findFirst({
    where: {
      userId: teacherId,
      approvalStatus: teacherApprovalStatuses.APPROVED,
      user: { is: { roles: roles.TEACHER, status: userStatuses.ACTIVE } },
    },
    select: {
      id: true,
      userId: true,
      bio: true,
      profileImage: true,
      createdAt: true,
      user: { select: { id: true, name: true } },
      offerings: {
        where: {
          track: { is: { isActive: true } },
          subject: { is: { isActive: true } },
          ...(effectiveTrackId ? { trackId: effectiveTrackId } : {}),
        },
        include: {
          track: { select: { id: true, system: true, stage: true, grade: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!profile) {
    return next(new AppError(messages.teacher.profileNotFound, 404, "TEACHER_NOT_FOUND"));
  }

  const { user, ...profileData } = profile;
  const [summary, rawCourses, approvedPurchase] = await Promise.all([
    prisma.teacherRating.aggregate({ where: { teacherId: user.id }, _count: { _all: true }, _avg: { stars: true } }),
    prisma?.course?.findMany
      ? prisma.course.findMany({
          where: {
            teacherId: user.id,
            ...(effectiveTrackId ? { trackId: effectiveTrackId } : {}),
            track: { is: { isActive: true } },
            subject: { is: { isActive: true } },
            lessons: { some: { status: lessonStatuses.PUBLISHED } },
          },
          select: {
            id: true,
            subject: { select: { id: true, name: true } },
            track: { select: { id: true, name: true, system: true, stage: true, grade: true } },
            lessons: {
              where: { status: lessonStatuses.PUBLISHED },
              orderBy: [{ availableFrom: "asc" }, { createdAt: "asc" }],
              select: {
                id: true,
                title: true,
                isFree: true,
                availableFrom: true,
                availableUntil: true,
                publishedAt: true,
                createdAt: true,
              },
            },
            products: {
              where: { isActive: true },
              orderBy: { createdAt: "asc" },
              select: {
                id: true,
                name: true,
                type: true,
                courseId: true,
                lessonId: true,
                price: true,
                announcedLessonCount: true,
                isActive: true,
              },
            },
          },
          orderBy: { createdAt: "asc" },
        })
      : [],
    req.authUser?.roles === roles.STUDENT && prisma?.order?.findFirst
      ? prisma.order.findFirst({
          where: { studentId: req.authUser.id, teacherId: user.id, status: orderStatuses.APPROVED },
          select: { id: true },
        })
      : null,
  ]);

  const allProductIds = rawCourses.flatMap((course) => (course.products || []).map((p) => p.id));
  const [studentAccesses, studentOpenOrders] =
    req.authUser?.roles === roles.STUDENT && allProductIds.length > 0
      ? await Promise.all([
          prisma?.productAccess?.findMany
            ? prisma.productAccess.findMany({
                where: { studentId: req.authUser.id, productId: { in: allProductIds } },
                select: { productId: true },
              })
            : [],
          prisma?.order?.findMany
            ? prisma.order.findMany({
                where: {
                  studentId: req.authUser.id,
                  productId: { in: allProductIds },
                  status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] },
                  OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
                },
                orderBy: { createdAt: "desc" },
                select: { id: true, productId: true },
              })
            : [],
        ])
      : [[], []];
  const ownedProductIds = new Set(studentAccesses.map((row) => row.productId));
  const openOrderIdByProductId = new Map();
  for (const row of studentOpenOrders) {
    if (!openOrderIdByProductId.has(row.productId)) {
      openOrderIdByProductId.set(row.productId, row.id);
    }
  }

  let startingPrice = null;
  let hasFreeLessons = false;
  const courses = [];
  for (const course of rawCourses) {
    if (!course.lessons.length) continue;
    const lessons = course.lessons.map((lesson) => {
      const availability = computeLessonAvailability(lesson, now);
      const fallbackDate = (lesson.publishedAt || lesson.createdAt || now).toISOString();
      if (lesson.isFree && availability !== "ended") hasFreeLessons = true;
      return {
        id: lesson.id,
        title: lesson.title,
        availableFrom: lesson.availableFrom ? new Date(lesson.availableFrom).toISOString() : fallbackDate,
        availableUntil: lesson.availableUntil ? new Date(lesson.availableUntil).toISOString() : fallbackDate,
        availability,
        access: lesson.isFree ? "free" : "paid",
      };
    });

    const products = [];
    for (const product of course.products) {
      const pricing = await calculateProductPricing(product, now);
      const priceNow = Math.round(pricing.currentPrice);
      if (pricing.isPurchasable && (startingPrice === null || priceNow < startingPrice)) {
        startingPrice = priceNow;
      }
      const owned = ownedProductIds.has(product.id);
      const openOrderId = openOrderIdByProductId.get(product.id) ?? null;
      products.push({
        id: product.id,
        name: product.name,
        kind: product.type === productTypes.LESSON ? "lesson" : "bundle",
        ...(product.lessonId ? { lessonId: product.lessonId } : {}),
        owned,
        ...(openOrderId ? { openOrderId } : {}),
        pricing: {
          priceNow,
          announcedCount: pricing.announcedLessonCount,
          ...(product.type === productTypes.PACKAGE ? { remainingCount: pricing.remainingLessonCount } : {}),
          purchasable: pricing.isPurchasable,
        },
      });
    }

    courses.push({
      id: course.id,
      subject: { id: course.subject.id, name: course.subject.name },
      track: {
        id: course.track.id,
        name: course.track.name,
        system: toTargetSystem(course.track.system),
        stage: toTargetStage(course.track.stage),
        grade: course.track.grade,
      },
      lessons,
      products,
    });
  }

  const ratingCount = summary._count._all;
  const ratingAverage = ratingCount >= 3 ? Number(summary._avg.stars.toFixed(2)) : null;
  const formatted = formatTeacherProfile({ ...profileData, userId: user }, true);
  const subjects = [
    ...new Map(
      (formatted.offerings || [])
        .filter(({ subjectId: sub }) => sub?.id)
        .map(({ subjectId: sub }) => [sub.id, { id: sub.id, name: sub.name }])
    ).values(),
  ];
  const createdAtIso = (profile.createdAt ? new Date(profile.createdAt) : now).toISOString();
  const canRate = req.authUser?.roles === roles.STUDENT ? Boolean(approvedPurchase) : undefined;

  return res.status(200).json({
    message: messages.teacher.fetchedSuccessfully,
    success: true,
    id: user.id,
    name: user.name,
    photoUrl: optimizeCloudinaryImageUrl(profile.profileImage?.url) ?? null,
    bio: profile.bio || "",
    bioExcerpt: (profile.bio || "").slice(0, 180),
    subjects,
    ratingCount,
    ratingAverage,
    startingPrice,
    hasFreeLessons,
    createdAt: createdAtIso,
    courses,
    ...(canRate !== undefined ? { canRate } : {}),
    serverNow: now.toISOString(),
    data: {
      ...formatted,
      ratingCount,
      ratingAverage,
      startingPrice,
      hasFreeLessons,
      courses,
      ...(canRate !== undefined ? { canRate } : {}),
    },
  });
};
