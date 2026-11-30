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
} from "../../utils/constant/enum.js";
import {
  prisma,
  TeacherProfile,
  TrackSubject,
  User,
} from "../../../db/index.js";
import cloudinary, { deleteCloudImage } from "../../utils/cloud.js";
import { deleteFile } from "../../utils/file-functions.js";
import { queueMediaCleanup } from "../../utils/media-cleanup.js";
import { syncTeacherCourses } from "../course/course.utils.js";
import { createEmailOtp, requireEmailReverification } from "../auth/email-otp.utils.js";

// Upload a temporary teacher image to Cloudinary and remove its local copy.
const uploadTeacherImage = async (file) => {
  try {
    const uploadedImage = await cloudinary.uploader.upload(file.path, {
      folder: "noldg_academy/teachers",
    });

    return {
      url: uploadedImage.secure_url,
      publicId: uploadedImage.public_id,
    };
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
    select: { trackId: true, subjectId: true },
  });
  const activeKeys = new Set(
    links.map(({ trackId, subjectId }) => `${trackId}:${subjectId}`)
  );

  if (keys.some((key) => !activeKeys.has(key))) {
    return { error: messages.teacher.offeringNotFound };
  }

  return { value: offerings };
};

// Create a teacher account and submit its profile for approval.
export const signupTeacher = async (req, res, next) => {
  const { name, email, phone, password, bio, offerings } = req.body;
  const validation = await validateOfferings(offerings);
  if (validation.error) {
    return next(new AppError(validation.error, 400));
  }

  const normalizedEmail = email.trim().toLowerCase();
  const trimmedName = name.trim();
  const userExists = await User.findFirst({
    where: { email: normalizedEmail },
  });

  if (userExists) {
    return next(new AppError(messages.user.emailTaken, 409, "EMAIL_TAKEN"));
  }

  const profileImage = req.file ? await uploadTeacherImage(req.file) : null;
  const hashedPassword = await bcrypt.hash(password, 10);
  let result;
  try {
    result = await prisma.$transaction(async (transaction) => {
      const user = await transaction.user.create({
        data: {
          name: trimmedName,
          email: normalizedEmail,
          phone,
          password: hashedPassword,
          roles: roles.TEACHER,
          status: userStatuses.ACTIVE,
          isVerified: false,
          termsAcceptedAt: new Date(),
        },
      });
      await createEmailOtp(user, transaction);
      const application = await transaction.teacherProfile.create({
        data: {
          userId: user.id,
          bio,
          profileImage,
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
      user: { id: user.id, name: user.name, email: user.email, roles: user.roles },
      application: formatTeacherProfile(application),
    },
    userId: user.id,
    applicationStatus: application.approvalStatus,
    emailVerificationRequired: true,
  });
};

// Resubmit a rejected teacher application with updated teaching declarations.
export const applyAsTeacher = async (req, res, next) => {
  if (req.authUser.roles !== roles.TEACHER) {
    return next(new AppError(messages.teacher.userNotEligible, 403));
  }

  const validation = await validateOfferings(req.body.offerings);
  if (validation.error) {
    return next(new AppError(validation.error, 400));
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

  const normalizedEmail = req.body.email?.trim().toLowerCase();
  const emailChanged = Boolean(normalizedEmail && normalizedEmail !== req.authUser.email);
  if (normalizedEmail) {
    const emailExists = await User.findFirst({ where: { email: normalizedEmail, id: { not: req.authUser.id } } });
    if (emailExists) return next(new AppError(messages.user.emailTaken, 409, "EMAIL_TAKEN"));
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
        ...(normalizedEmail && { email: normalizedEmail }),
        ...(req.body.phone && { phone: req.body.phone }),
        ...(emailChanged && { isVerified: false, sessionVersion: { increment: 1 }, activeDeviceId: null, activeSessionExpiresAt: null }),
      };
      if (Object.keys(userData).length) {
        const updatedUser = await transaction.user.update({ where: { id: req.authUser.id }, data: userData });
        if (emailChanged) await requireEmailReverification(updatedUser, transaction);
      }
      const updated = await transaction.teacherProfile.update({
        where: { id: existingApplication.id },
        data: {
          bio: req.body.bio,
          approvalStatus: teacherApprovalStatuses.PENDING,
          rejectionReason: null,
          reviewedBy: null,
          reviewedAt: null,
          ...(profileImage && { profileImage }),
          offerings: {
            deleteMany: {},
            create: req.body.offerings,
          },
        },
        include: { offerings: true },
      });
      await fanoutNotification({
        userIds: [updated.userId], managerRoles: notificationManagers,
        type: "teacher_application_submitted", title: "Teacher application resubmitted", body: req.authUser.name,
        entityId: updated.id, eventKey: `teacher_application:${updated.id}:${updated.updatedAt.toISOString()}`,
      }, transaction);
      await syncTeacherCourses(existingApplication.userId, req.body.offerings, transaction);
      if (profileImage && previousImagePublicId) await queueMediaCleanup({ publicId: previousImagePublicId }, "image", false, transaction);
      return updated;
    });
  } catch (error) {
    await discardTeacherImage(profileImage);
    throw error;
  }

  return res.status(201).json({
    message: messages.teacher.applicationCreated,
    success: true,
    data: formatTeacherProfile(application),
    ...(emailChanged && { emailVerificationRequired: true }),
  });
};

// Update the authenticated applicant's or teacher's profile and offerings.
export const updateMyTeacherProfile = async (req, res, next) => {
  const { name, email, phone, bio, offerings } = req.body;
  if (
    name === undefined &&
    email === undefined &&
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
      return next(new AppError(validation.error, 400));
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

  const normalizedEmail = email?.trim().toLowerCase();
  const emailChanged = Boolean(normalizedEmail && normalizedEmail !== user.email);
  if (normalizedEmail && normalizedEmail !== user.email) {
    const emailExists = await User.findUnique({ where: { email: normalizedEmail } });
    if (emailExists) {
      return next(new AppError(messages.user.emailTaken, 409));
    }
  }

  const normalizedName = name?.trim();
  const profileImage = req.file ? await uploadTeacherImage(req.file) : undefined;
  const previousImagePublicId = profile.profileImage?.publicId;
  const userData = {
    ...(normalizedEmail && { email: normalizedEmail }),
    ...(normalizedName && { name: normalizedName }),
    ...(phone && { phone }),
    ...(emailChanged && { isVerified: false, sessionVersion: { increment: 1 }, activeDeviceId: null, activeSessionExpiresAt: null }),
  };
  let updatedProfile;
  try {
    updatedProfile = await prisma.$transaction(async (transaction) => {
      if (Object.keys(userData).length > 0) {
        const updatedUser = await transaction.user.update({
          where: { id: user.id },
          data: userData,
        });
        if (emailChanged) await requireEmailReverification(updatedUser, transaction);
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
      if (profileImage && previousImagePublicId) await queueMediaCleanup({ publicId: previousImagePublicId }, "image", false, transaction);
      return updated;
    });
  } catch (error) {
    await discardTeacherImage(profileImage);
    throw error;
  }

  return res.status(200).json({
    message: messages.teacher.profileUpdated,
    success: true,
    data: formatTeacherProfile(updatedProfile),
    ...(emailChanged && { emailVerificationRequired: true }),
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
  const where = { ...(status && { approvalStatus: status }), ...(q && { user: { is: { OR: ["name", "email", "phone"].map((field) => ({ [field]: { contains: q, mode: "insensitive" } })) } } }) };
  const [applications, total] = await Promise.all([
    TeacherProfile.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, phone: true, roles: true } },
        offerings: {
          include: {
            track: { select: { id: true, system: true, stage: true, grade: true, name: true } },
            subject: { select: { id: true, name: true } },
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
      user: { select: { id: true, name: true, email: true, phone: true, roles: true } },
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
    const review = await transaction.teacherProfile.updateMany({
      where: { id: applicationId, approvalStatus: teacherApprovalStatuses.PENDING },
      data: {
        approvalStatus: status,
        reviewedBy: req.authUser.id,
        reviewedAt,
        rejectionReason: status === teacherApprovalStatuses.REJECTED ? reason : null,
        statusHistory: [...application.statusHistory, { status, reason: reason || null, reviewedBy: req.authUser.id, reviewedAt: reviewedAt.toISOString() }],
      },
    });

    if (!review.count) throw new AppError(messages.teacher.applicationAlreadyExists, 409, "ALREADY_REVIEWED");
    await transaction.auditLog.create({ data: { actorId: req.authUser.id, action: "teacher_application_reviewed", entityId: applicationId, details: { status, reason: reason || "" } } });
    const updated = await transaction.teacherProfile.findUnique({
      where: { id: applicationId },
      include: { offerings: true },
    });
    await fanoutNotification({
      userIds: [updated.userId], managerRoles: notificationManagers,
      type: `teacher_application_${status}`, title: `Teacher application ${status}`, body: `Your teacher application has been ${status}.`,
      entityId: updated.id, eventKey: `teacher_review:${updated.id}:${updated.updatedAt.toISOString()}`,
    }, transaction);
    return updated;
  });

  return res.status(200).json({
    message:
      status === teacherApprovalStatuses.APPROVED
        ? messages.teacher.approved
        : messages.teacher.rejected,
    success: true,
    data: formatTeacherProfile(updatedApplication),
  });
};

// List approved teachers for public discovery.
export const getPublicTeachers = async (req, res) => {
  const { page, limit } = req.validatedQuery;
  const skip = (page - 1) * limit;
  const where = {
    approvalStatus: teacherApprovalStatuses.APPROVED,
    user: { is: { roles: roles.TEACHER, status: userStatuses.ACTIVE } },
  };
  const [teachers, total] = await Promise.all([
    TeacherProfile.findMany({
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
          },
          include: {
            track: { select: { id: true, system: true, stage: true, grade: true, name: true } },
            subject: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    TeacherProfile.count({ where }),
  ]);
  const data = teachers.map(({ user, ...profile }) =>
    formatTeacherProfile({ ...profile, userId: user }, true)
  );
  const summaries = teachers.length ? await prisma.teacherRating.groupBy({
    by: ["teacherId"],
    where: { teacherId: { in: teachers.map(({ userId }) => userId) } },
    _count: { _all: true },
    _avg: { stars: true },
  }) : [];
  const ratings = new Map(summaries.map((summary) => [summary.teacherId, summary]));
  const items = data.map((profile) => {
    const summary = ratings.get(profile.userId.id);
    const ratingCount = summary?._count._all ?? 0;
    const subjects = [...new Map((profile.offerings || []).map(({ subjectId }) => [subjectId.id, subjectId])).values()];
    return { id: profile.userId.id, name: profile.userId.name, photoUrl: profile.profileImage?.url ?? null, bioExcerpt: profile.bio, subjects, ratingCount, ratingAverage: ratingCount >= 3 ? Number(summary._avg.stars.toFixed(2)) : null };
  });

  return res.status(200).json({
    message: messages.teacher.fetchedSuccessfully,
    success: true,
    count: total,
    data,
    items,
    page,
    pageSize: limit,
    total,
    serverNow: new Date(),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};

// Get one approved teacher's public profile by user ID.
export const getPublicTeacherProfile = async (req, res, next) => {
  const profile = await TeacherProfile.findFirst({
    where: {
      userId: req.validatedParams.teacherId,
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
        },
        include: {
          track: { select: { id: true, system: true, stage: true, grade: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!profile) {
    return next(new AppError(messages.teacher.profileNotFound, 404));
  }

  const { user, ...profileData } = profile;
  const summary = await prisma.teacherRating.aggregate({ where: { teacherId: user.id }, _count: { _all: true }, _avg: { stars: true } });
  const ratingCount = summary._count._all;
  return res.status(200).json({
    message: messages.teacher.fetchedSuccessfully,
    success: true,
    data: { ...formatTeacherProfile({ ...profileData, userId: user }, true), ratingCount, ratingAverage: ratingCount >= 3 ? Number(summary._avg.stars.toFixed(2)) : null },
    serverNow: new Date(),
  });
};
