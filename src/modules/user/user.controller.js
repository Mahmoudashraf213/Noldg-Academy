import { AppError } from "../../utils/appError.js";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { messages } from "../../utils/constant/messages.js";
import {
  deviceStatuses,
  orderStatuses,
  roles,
  userStatuses,
} from "../../utils/constant/enum.js";
import { Device, User, prisma } from "../../../db/index.js";
import bcrypt from "bcrypt";
import { Prisma } from "@prisma/client";
import { formatRegisteredDevice, getMaxDevicesForStudent } from "./device.utils.js";
import { normalizePhone } from "../../utils/phone.js";
import { optimizeCloudinaryImageUrl } from "../../utils/cloud.js";
import { purgeExpiredPendingDeletionIfNeeded } from "../auth/account-deletion.utils.js";

const defaultManageableStatuses = { in: [userStatuses.ACTIVE, userStatuses.SUSPENDED] };

const resolveAvatarUrl = (user) => {
  const raw = user?.teacherProfile?.profileImage?.url || user?.profileImage?.url || null;
  return raw ? optimizeCloudinaryImageUrl(raw) : undefined;
};

// Exclude secrets before returning account data from management routes.
const publicUser = (user) => {
  const {
    password,
    sessionVersion,
    activeDeviceId,
    activeSessionExpiresAt,
    ...userData
  } = user;
  return userData;
};

// List the authenticated user's registered devices.
export const getMyDevices = async (req, res) => {
  const [devices, limit] = await Promise.all([
    Device.findMany({
      where: { userId: req.authUser.id, revokedAt: null },
      orderBy: { lastSeenAt: "desc" },
    }),
    getMaxDevicesForStudent(),
  ]);

  const items = devices.map((device) => formatRegisteredDevice(device, req.authUser.activeDeviceId));

  return res.status(200).json({
    message: messages.user.fetchedSuccessfully,
    success: true,
    count: devices.length,
    limit,
    items,
    data: devices,
  });
};

// Create an active admin account using phone + password without exposing role selection.
export const createAdmin = async (req, res, next) => {
  const { name, phone, password } = req.body;
  const normalizedPhone = normalizePhone(phone);
  const trimmedName = name.trim();
  const existingUser = await User.findFirst({
    where: { phone: normalizedPhone },
  });
  const userExists =
    existingUser && !(await purgeExpiredPendingDeletionIfNeeded(existingUser))
      ? existingUser
      : null;

  if (userExists) {
    return next(new AppError(messages.user.phoneTaken, 409, "PHONE_TAKEN"));
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  const admin = await prisma.$transaction(async (transaction) => {
    const created = await transaction.user.create({
      data: {
        name: trimmedName,
        phone: normalizedPhone,
        password: hashedPassword,
        roles: roles.ADMIN,
        status: userStatuses.ACTIVE,
        isVerified: true,
      },
    });
    if (req.authUser?.id && transaction.auditLog?.create) {
      await transaction.auditLog.create({
        data: {
          actorId: req.authUser.id,
          action: "admin_created",
          entityType: "user",
          entityId: created.id,
          details: { name: created.name, phone: created.phone },
        },
      });
    }
    await fanoutNotification({
      userIds: [created.id], managerRoles: [roles.SUPER_ADMIN],
      type: "account_created", title: "Admin account created", body: created.name,
      entityId: created.id, eventKey: `account_created:${created.id}`,
    }, transaction);
    return created;
  });

  return res.status(201).json({
    message: messages.user.accountCreated,
    success: true,
    id: admin.id,
    name: admin.name,
    phone: admin.phone,
    role: admin.roles,
    status: admin.status,
    createdAt: admin.createdAt.toISOString(),
    data: publicUser(admin),
  });
};

// Get a paginated list of user accounts.
export const getUsers = async (req, res) => {
  const page = req.validatedQuery.page;
  const limit = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const skip = (page - 1) * limit;
  const { role, status, q, trackId } = req.validatedQuery;
  const where = {
    roles: role || { notIn: [roles.ADMIN, roles.SUPER_ADMIN] },
    status: status || defaultManageableStatuses,
    ...(trackId && { trackId }),
    ...(q && { OR: ["name", "phone"].map((field) => ({ [field]: { contains: q, mode: "insensitive" } })) }),
  };
  const [users, total] = await Promise.all([
    User.findMany({
      where,
      include: { teacherProfile: { select: { profileImage: true } } },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    User.count({ where }),
  ]);

  const serializedUsers = users.map((user) => {
    const avatarUrl = resolveAvatarUrl(user);
    const { teacherProfile: _teacherProfile, ...account } = publicUser(user);
    return { ...account, ...(avatarUrl ? { avatarUrl } : {}) };
  });

  return res.status(200).json({
    message: messages.user.fetchedSuccessfully,
    success: true,
    count: total,
    data: serializedUsers,
    items: serializedUsers,
    page,
    pageSize: limit,
    total,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};

export const getAdmins = async (req, res) => {
  const page = req.validatedQuery.page;
  const pageSize = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const { status, q } = req.validatedQuery;
  const where = {
    roles: { in: [roles.ADMIN, roles.SUPER_ADMIN] },
    status: status || defaultManageableStatuses,
    ...(q && { OR: ["name", "phone"].map((field) => ({ [field]: { contains: q, mode: "insensitive" } })) }),
  };
  const [users, total] = await Promise.all([
    User.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    User.count({ where }),
  ]);
  return res.status(200).json({
    items: users.map(({ id, name, phone, roles: role, status: accountStatus, createdAt }) => ({
      id,
      name,
      phone,
      role,
      status: accountStatus,
      createdAt: createdAt.toISOString(),
    })),
    page,
    pageSize,
    total,
  });
};

// List students for admin management with search, track, status, device count, and pagination.
export const listAdminStudents = async (req, res) => {
  const page = req.validatedQuery.page;
  const pageSize = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const skip = (page - 1) * pageSize;
  const { status, q, trackId } = req.validatedQuery;
  const where = {
    roles: roles.STUDENT,
    status: status || defaultManageableStatuses,
    ...(trackId && { trackId }),
    ...(q && {
      OR: ["name", "phone", "parentPhone"].map((field) => ({
        [field]: { contains: q, mode: "insensitive" },
      })),
    }),
  };

  const [students, total] = await Promise.all([
    User.findMany({
      where,
      select: {
        id: true,
        name: true,
        phone: true,
        parentPhone: true,
        profileImage: true,
        status: true,
        createdAt: true,
        track: { select: { id: true, name: true } },
        _count: { select: { devices: { where: { revokedAt: null } } } },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: pageSize,
    }),
    User.count({ where }),
  ]);

  const items = students.map((student) => {
    const avatarUrl = resolveAvatarUrl(student);
    return {
      id: student.id,
      name: student.name,
      phone: student.phone,
      ...(student.parentPhone ? { parentPhone: student.parentPhone } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      status: student.status,
      track: student.track ? { id: student.track.id, name: student.track.name } : null,
      deviceCount: student._count.devices,
      createdAt: student.createdAt.toISOString(),
    };
  });

  return res.status(200).json({ items, page, pageSize, total });
};

// Get full student detail for admin management (profile, track, registered devices, order counts).
export const getAdminStudentById = async (req, res, next) => {
  const { studentId } = req.validatedParams;
  const [student, orderGroups] = await Promise.all([
    User.findFirst({
      where: { id: studentId, roles: roles.STUDENT, status: defaultManageableStatuses },
      select: {
        id: true,
        name: true,
        phone: true,
        parentPhone: true,
        profileImage: true,
        status: true,
        suspensionReason: true,
        activeDeviceId: true,
        createdAt: true,
        track: { select: { id: true, name: true } },
        devices: {
          where: { revokedAt: null },
          orderBy: { lastSeenAt: "desc" },
        },
      },
    }),
    prisma.order.groupBy({
      by: ["status"],
      where: { studentId },
      _count: { _all: true },
    }),
  ]);

  if (!student) {
    return next(new AppError(messages.user.notExist, 404, "NOT_FOUND"));
  }

  const counts = { total: 0, completed: 0, pending: 0, rejected: 0 };
  for (const group of orderGroups) {
    const count = group._count._all;
    counts.total += count;
    if (group.status === orderStatuses.APPROVED) counts.completed += count;
    else if (group.status === orderStatuses.PENDING_PAYMENT || group.status === orderStatuses.PENDING_REVIEW) counts.pending += count;
    else if (group.status === orderStatuses.REJECTED) counts.rejected += count;
  }

  const devices = student.devices.map((device) => formatRegisteredDevice(device, student.activeDeviceId));
  const avatarUrl = resolveAvatarUrl(student);

  return res.status(200).json({
    id: student.id,
    name: student.name,
    phone: student.phone,
    ...(student.parentPhone ? { parentPhone: student.parentPhone } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    status: student.status,
    ...(student.suspensionReason ? { suspensionReason: student.suspensionReason } : {}),
    track: student.track ? { id: student.track.id, name: student.track.name } : null,
    createdAt: student.createdAt.toISOString(),
    devices,
    orderCounts: counts,
  });
};

// Get full teacher detail for admin management (profile, bio, approved courses, student/order/rating stats).
export const getAdminTeacherById = async (req, res, next) => {
  const { teacherId } = req.validatedParams;
  const [teacher, courses, enrolledStudents, ratingAgg, orderGroups] = await Promise.all([
    User.findFirst({
      where: { id: teacherId, roles: roles.TEACHER, status: defaultManageableStatuses },
      select: {
        id: true,
        name: true,
        phone: true,
        profileImage: true,
        status: true,
        suspensionReason: true,
        createdAt: true,
        teacherProfile: {
          select: {
            id: true,
            bio: true,
            profileImage: true,
            approvalStatus: true,
            rejectionReason: true,
            reviewedAt: true,
            inquiriesAvailable: true,
          },
        },
      },
    }),
    prisma.course.findMany({
      where: { teacherId },
      select: {
        id: true,
        subject: { select: { name: true } },
        track: { select: { name: true } },
        _count: { select: { lessons: { where: { status: "published" } } } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.productAccess.findMany({
      where: { product: { is: { course: { is: { teacherId } } } } },
      distinct: ["studentId"],
      select: { studentId: true },
    }),
    prisma.teacherRating.aggregate({
      where: { teacherId },
      _avg: { stars: true },
      _count: { _all: true },
    }),
    prisma.order.groupBy({
      by: ["status"],
      where: { teacherId },
      _count: { _all: true },
    }),
  ]);

  if (!teacher) {
    return next(new AppError(messages.user.notExist, 404, "NOT_FOUND"));
  }

  let completedOrdersCount = 0;
  let pendingOrdersCount = 0;
  for (const group of orderGroups) {
    if (group.status === orderStatuses.APPROVED) completedOrdersCount += group._count._all;
    else if (
      group.status === orderStatuses.PENDING_PAYMENT ||
      group.status === orderStatuses.PENDING_REVIEW
    ) {
      pendingOrdersCount += group._count._all;
    }
  }

  const courseRows = courses.map((course) => ({
    id: course.id,
    subjectName: course.subject?.name || "",
    trackName: course.track?.name || "",
    publishedLessonsCount: course._count.lessons,
  }));
  const publishedLessonsCount = courseRows.reduce((sum, item) => sum + item.publishedLessonsCount, 0);
  const ratingCount = ratingAgg._count._all ?? 0;
  const rawAvg = ratingAgg._avg?.stars;
  const ratingAverage =
    ratingCount > 0 && typeof rawAvg === "number" ? Math.round(rawAvg * 10) / 10 : null;
  const avatarUrl = resolveAvatarUrl(teacher);

  return res.status(200).json({
    id: teacher.id,
    name: teacher.name,
    phone: teacher.phone,
    ...(avatarUrl ? { avatarUrl } : {}),
    status: teacher.status,
    ...(teacher.suspensionReason ? { suspensionReason: teacher.suspensionReason } : {}),
    createdAt: teacher.createdAt.toISOString(),
    bio: teacher.teacherProfile?.bio || "",
    ...(teacher.teacherProfile?.id ? { applicationId: teacher.teacherProfile.id } : {}),
    ...(teacher.teacherProfile?.approvalStatus
      ? { approvalStatus: teacher.teacherProfile.approvalStatus }
      : {}),
    ...(teacher.teacherProfile?.reviewedAt
      ? { reviewedAt: teacher.teacherProfile.reviewedAt.toISOString() }
      : {}),
    inquiriesAvailable: teacher.teacherProfile?.inquiriesAvailable ?? true,
    courses: courseRows,
    stats: {
      coursesCount: courseRows.length,
      publishedLessonsCount,
      studentsCount: enrolledStudents.length,
      completedOrdersCount,
      pendingOrdersCount,
      ratingAverage,
      ratingCount,
    },
  });
};

// Get one user's account and profile.
export const getUserById = async (req, res, next) => {
  const user = await User.findUnique({
    where: { id: req.validatedParams.userId },
    include: {
      track: true,
      devices: { where: { revokedAt: null }, orderBy: { lastSeenAt: "desc" } },
      teacherProfile: { select: { id: true, bio: true, profileImage: true, approvalStatus: true, rejectionReason: true, statusHistory: true } },
    },
  });

  if (!user) {
    return next(new AppError(messages.user.notExist, 404));
  }

  if (req.authUser.roles === roles.ADMIN && [roles.ADMIN, roles.SUPER_ADMIN].includes(user.roles)) {
    return next(new AppError(messages.user.unauthorized, 403));
  }

  return res.status(200).json({
    message: messages.user.fetchedSuccessfully,
    success: true,
    data: publicUser(user),
  });
};

// Change a user's status and revoke the user's active session.
export const updateUserStatus = async (req, res, next) => {
  const { userId } = req.validatedParams;
  const { status } = req.body;
  const user = await User.findUnique({ where: { id: userId } });

  if (!user) {
    return next(new AppError(messages.user.notExist, 404, "NOT_FOUND"));
  }

  // Only a super admin may manage another admin or super admin account.
  if (req.authUser.roles !== roles.SUPER_ADMIN && ([roles.ADMIN, roles.SUPER_ADMIN].includes(user.roles) || userId === req.authUser.id)) {
    return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }

  if (user.status === userStatuses.DELETED) {
    return next(new AppError(messages.user.accountAlreadyDeleted, 409, "ACCOUNT_ALREADY_DELETED"));
  }

  if (user.status === status) {
    return res.status(200).json({
      message: messages.user.updated,
      success: true,
      id: user.id,
      name: user.name,
      phone: user.phone,
      role: user.roles,
      status: user.status,
      ...(user.createdAt ? { createdAt: user.createdAt.toISOString() } : {}),
      data: publicUser(user),
    });
  }

  // Update status and revoke existing access tokens atomically.
  const updatedUser = await prisma.$transaction(async (transaction) => {
    if (user.roles === roles.SUPER_ADMIN && status === userStatuses.SUSPENDED) {
      const activeSuperAdmins = await transaction.user.count({ where: { roles: roles.SUPER_ADMIN, status: userStatuses.ACTIVE } });
      if (activeSuperAdmins <= 1) throw new AppError(messages.user.lastSuperAdmin, 409);
    }
    const statusUpdate = await transaction.user.updateMany({
      where: { id: userId, status: user.status },
      data: {
        status,
        suspensionReason: status === userStatuses.SUSPENDED ? req.body.reason : null,
        ...(status === userStatuses.ACTIVE && { deletionRequestedAt: null, deletionScheduledFor: null }),
        sessionVersion: { increment: 1 },
        activeDeviceId: null,
        activeSessionExpiresAt: null,
      },
    });

    if (statusUpdate.count !== 1) return null;

    await transaction.device.updateMany({
      where: { userId, status: deviceStatuses.ACTIVE },
      data: { status: deviceStatuses.INACTIVE },
    });
    if (status === userStatuses.SUSPENDED) {
      if (transaction.refreshToken?.updateMany) {
        await transaction.refreshToken.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      await transaction.playbackSession.updateMany({ where: { studentId: userId, status: "active" }, data: { status: "closed", closedAt: new Date() } });
    }

    await transaction.auditLog.create({
      data: {
        actorId: req.authUser.id,
        action: "user_status_changed",
        entityType: "user",
        entityId: userId,
        details: { from: user.status, to: status, reason: req.body.reason || "" },
      },
    });

    await fanoutNotification({
      userIds: [userId], managerRoles: notificationManagers,
      type: "account_status_changed", title: "Account status changed", body: `${user.name}: ${status}`,
      entityId: userId, eventKey: `account_status:${userId}:${user.sessionVersion + 1}`,
    }, transaction);
    return transaction.user.findUnique({ where: { id: userId } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  if (!updatedUser) {
    return next(new AppError(messages.error.statusUpdateConflict, 409));
  }

  return res.status(200).json({
    message: messages.user.updated,
    success: true,
    id: updatedUser.id,
    name: updatedUser.name,
    phone: updatedUser.phone,
    role: updatedUser.roles,
    status: updatedUser.status,
    ...(updatedUser.createdAt ? { createdAt: updatedUser.createdAt.toISOString() } : {}),
    data: publicUser(updatedUser),
  });
};
