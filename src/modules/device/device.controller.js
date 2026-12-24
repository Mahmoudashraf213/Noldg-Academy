import { Device, DeviceChangeRequest, User, prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { verifyToken } from "../../utils/token.js";
import { isAuthenticated } from "../../middleware/authentication.js";
import { deviceChangeRequestStatuses, deviceStatuses, roles, userStatuses } from "../../utils/constant/enum.js";
import {
  deriveDeviceLabel,
  formatRegisteredDevice,
  getClientDeviceInfo,
  getMaxDevicesForStudent,
  normalizeDeviceClientType,
  parseCookies,
} from "../user/device.utils.js";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";

const formatStudentRequest = (record) => ({
  id: record.id,
  status: record.status,
  reason: record.reason || undefined,
  rejectionReason: record.rejectionReason ?? null,
  newDeviceLabel: record.newDeviceLabel || deriveDeviceLabel(record.userAgent),
  requestedClientType: normalizeDeviceClientType(record.requestedClientType),
  requestedAt: record.createdAt.toISOString(),
  decidedAt: record.decidedAt ? record.decidedAt.toISOString() : null,
});

const formatAdminRequest = (record) => ({
  id: record.id,
  status: record.status,
  reason: record.reason || "",
  rejectionReason: record.rejectionReason ?? null,
  newDeviceLabel: record.newDeviceLabel || deriveDeviceLabel(record.userAgent),
  requestedClientType: normalizeDeviceClientType(record.requestedClientType),
  requestedAt: record.createdAt.toISOString(),
  decidedAt: record.decidedAt ? record.decidedAt.toISOString() : null,
  replacedDeviceId: record.replacedDeviceId ?? null,
  student: {
    id: record.user.id,
    name: record.user.name,
    phone: record.user.phone,
  },
  currentDevices: (record.user.devices || [])
    .filter((device) => !device.revokedAt)
    .map((device) => formatRegisteredDevice(device, record.user.activeDeviceId)),
});

// Authenticate student device-change requests via either a normal session token OR the scoped blocked-device cookie.
export const authenticateDeviceChange = async (req, res, next) => {
  const hasBearer = Boolean(req.headers?.authorization || req.headers?.token);
  if (hasBearer) {
    return isAuthenticated()(req, res, (err) => {
      if (err) return next(err);
      const info = getClientDeviceInfo(req, res);
      req.deviceActor = {
        userId: req.authUser.id,
        role: req.authUser.roles,
        name: req.authUser.name,
        deviceId: info.deviceId,
        clientType: normalizeDeviceClientType(info.clientType),
        label: info.label,
        ipAddress: info.ipAddress,
        userAgent: info.userAgent,
      };
      return next();
    });
  }

  const cookies = parseCookies(req);
  const rawToken = req.get?.("x-device-change-token")?.trim() || cookies.deviceChangeToken;
  if (!rawToken) return next(new AppError(messages.auth.tokenMissing, 401, "UNAUTHORIZED"));

  const payload = verifyToken(rawToken);
  if (payload.message || payload.tokenType !== "device_change" || !payload._id || !payload.deviceId) {
    return next(new AppError(messages.auth.invalidToken, 401, "UNAUTHORIZED"));
  }

  const user = await User.findFirst({
    where: { id: payload._id, status: userStatuses.ACTIVE },
    select: { id: true, name: true, roles: true },
  });
  if (!user) return next(new AppError(messages.auth.invalidToken, 401, "UNAUTHORIZED"));

  req.deviceActor = {
    userId: user.id,
    role: user.roles,
    name: user.name,
    deviceId: payload.deviceId,
    clientType: normalizeDeviceClientType(payload.clientType),
    label: payload.label || deriveDeviceLabel(payload.userAgent),
    ipAddress: payload.ipAddress || "unknown",
    userAgent: payload.userAgent || "unknown",
    fromDeviceChangeToken: true,
  };
  return next();
};

// List the authenticated student's registered (non-revoked) devices.
export const getMyDevicesMe = async (req, res) => {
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
    count: items.length,
    limit,
    items,
    data: devices,
  });
};

// Submit a pending device-change request from either the Devices tab or the blocked-device screen.
export const createDeviceChangeRequest = async (req, res, next) => {
  const actor = req.deviceActor;
  if (actor.role !== roles.STUDENT) {
    return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }

  const reason = (req.body.reason || "").trim();
  const existing = await DeviceChangeRequest.findFirst({
    where: { userId: actor.userId, status: deviceChangeRequestStatuses.PENDING },
    orderBy: { createdAt: "desc" },
  });
  if (existing) {
    return res.status(200).json(formatStudentRequest(existing));
  }

  const created = await prisma.$transaction(async (transaction) => {
    const requestRecord = await transaction.deviceChangeRequest.create({
      data: {
        userId: actor.userId,
        requestedDeviceId: actor.deviceId,
        requestedClientType: normalizeDeviceClientType(actor.clientType),
        newDeviceLabel: actor.label,
        ipAddress: actor.ipAddress,
        userAgent: actor.userAgent,
        reason,
        status: deviceChangeRequestStatuses.PENDING,
      },
    });
    await fanoutNotification({
      managerRoles: notificationManagers,
      type: "device_change_requested",
      title: "Device change request submitted",
      body: `${actor.name}: ${actor.label}`,
      data: { requestId: requestRecord.id, newDeviceLabel: actor.label },
      entityId: requestRecord.id,
      eventKey: `device_change_requested:${requestRecord.id}`,
    }, transaction);
    return requestRecord;
  });

  return res.status(201).json(formatStudentRequest(created));
};

// Return the student's latest device-change request or 404 when none applies.
// When called from the blocked-device screen (scoped device_change token), never surface
// a stale approved request belonging to another device or a revoked device slot.
export const getMyDeviceChangeRequest = async (req, res, next) => {
  const actor = req.deviceActor;
  const isBlockedLookup = Boolean(actor.fromDeviceChangeToken && actor.deviceId);
  const latest = await DeviceChangeRequest.findFirst({
    where: isBlockedLookup
      ? {
          userId: actor.userId,
          OR: [
            { status: deviceChangeRequestStatuses.PENDING },
            { requestedDeviceId: actor.deviceId },
          ],
        }
      : { userId: actor.userId },
    orderBy: { createdAt: "desc" },
  });
  if (!latest) {
    return next(new AppError(messages.device.requestNotFound, 404, "DEVICE_NOT_REGISTERED"));
  }
  if (isBlockedLookup && latest.status === deviceChangeRequestStatuses.APPROVED) {
    const activeRegistered = await Device.findFirst({
      where: { userId: actor.userId, deviceId: actor.deviceId, revokedAt: null },
      select: { id: true },
    });
    if (!activeRegistered) {
      return next(new AppError(messages.device.requestNotFound, 404, "DEVICE_NOT_REGISTERED"));
    }
  }
  return res.status(200).json(formatStudentRequest(latest));
};

// Admin: list student device-change requests with filters and pagination.
export const listAdminDeviceChangeRequests = async (req, res) => {
  const page = req.validatedQuery.page;
  const pageSize = req.validatedQuery.pageSize ?? req.validatedQuery.limit;
  const { status, q } = req.validatedQuery;
  const where = {
    ...(status && { status }),
    user: { is: { status: { notIn: [userStatuses.DELETED, userStatuses.PENDING_DELETION] } } },
    ...(q && {
      OR: [
        { newDeviceLabel: { contains: q, mode: "insensitive" } },
        { reason: { contains: q, mode: "insensitive" } },
        { user: { is: { OR: ["name", "phone"].map((field) => ({ [field]: { contains: q, mode: "insensitive" } })) } } },
      ],
    }),
  };

  const [records, total] = await Promise.all([
    DeviceChangeRequest.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            activeDeviceId: true,
            devices: { where: { revokedAt: null }, orderBy: { lastSeenAt: "desc" } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    DeviceChangeRequest.count({ where }),
  ]);

  return res.status(200).json({
    items: records.map(formatAdminRequest),
    page,
    pageSize,
    total,
  });
};

// Admin: atomically approve a device-change request, revoke the replaced device, and register the new one.
export const approveDeviceChangeRequest = async (req, res, next) => {
  const { requestId } = req.validatedParams;
  const { replaceDeviceId } = req.body;

  const updated = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "device_change_requests" WHERE "id" = ${requestId} FOR UPDATE`;
    const record = await transaction.deviceChangeRequest.findUnique({ where: { id: requestId } });
    if (!record) throw new AppError(messages.device.requestNotFound, 404, "NOT_FOUND");
    if (record.status !== deviceChangeRequestStatuses.PENDING) {
      throw new AppError(messages.device.requestAlreadyDecided, 409, "REQUEST_ALREADY_DECIDED");
    }

    const oldDevice = await transaction.device.findFirst({
      where: { id: replaceDeviceId, userId: record.userId, revokedAt: null },
    });
    if (!oldDevice) throw new AppError(messages.device.notExist, 404, "DEVICE_NOT_FOUND");

    const targetClientType = normalizeDeviceClientType(record.requestedClientType);
    const shouldPreRegister = Boolean(record.requestedDeviceId && record.requestedDeviceId !== oldDevice.deviceId);
    if (shouldPreRegister && typeof transaction.device?.count === "function") {
      const [maxDevices, otherSameChannelCount] = await Promise.all([
        getMaxDevicesForStudent(transaction),
        transaction.device.count({
          where: {
            userId: record.userId,
            revokedAt: null,
            clientType: targetClientType,
            id: { not: oldDevice.id },
            deviceId: { not: record.requestedDeviceId },
          },
        }),
      ]);
      if (otherSameChannelCount >= maxDevices) {
        throw new AppError(messages.device.channelMismatch, 409, "DEVICE_CHANNEL_MISMATCH");
      }
    }

    const now = new Date();
    await transaction.device.update({
      where: { id: oldDevice.id },
      data: { status: deviceStatuses.INACTIVE, revokedAt: now },
    });

    const user = await transaction.user.findUnique({ where: { id: record.userId } });
    if (user && user.activeDeviceId === oldDevice.deviceId) {
      await transaction.user.update({
        where: { id: user.id },
        data: { sessionVersion: { increment: 1 }, activeDeviceId: null, activeSessionExpiresAt: null },
      });
      await transaction.playbackSession.updateMany({ where: { studentId: user.id, status: "active" }, data: { status: "closed", closedAt: now } });
      await transaction.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } });
    }

    // Pre-register the requesting device only when it differs from the revoked device.
    // When a student requested a reset from their currently signed-in device (Devices tab),
    // leave the slot open so their next login on the replacement device registers cleanly.
    if (shouldPreRegister) {
      await transaction.device.upsert({
        where: { userId_deviceId: { userId: record.userId, deviceId: record.requestedDeviceId } },
        update: {
          clientType: targetClientType,
          label: record.newDeviceLabel || deriveDeviceLabel(record.userAgent),
          ipAddress: record.ipAddress || "unknown",
          userAgent: record.userAgent || "unknown",
          status: deviceStatuses.INACTIVE,
          revokedAt: null,
          lastSeenAt: now,
        },
        create: {
          userId: record.userId,
          deviceId: record.requestedDeviceId,
          clientType: targetClientType,
          label: record.newDeviceLabel || deriveDeviceLabel(record.userAgent),
          ipAddress: record.ipAddress || "unknown",
          userAgent: record.userAgent || "unknown",
          status: deviceStatuses.INACTIVE,
          revokedAt: null,
          lastSeenAt: now,
        },
      });
    }

    const decided = await transaction.deviceChangeRequest.update({
      where: { id: record.id },
      data: {
        status: deviceChangeRequestStatuses.APPROVED,
        replacedDeviceId: oldDevice.id,
        reviewedBy: req.authUser.id,
        decidedAt: now,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            activeDeviceId: true,
            devices: { where: { revokedAt: null }, orderBy: { lastSeenAt: "desc" } },
          },
        },
      },
    });

    await transaction.auditLog.create({
      data: {
        actorId: req.authUser.id,
        action: "device_change_approved",
        entityType: "device_change_request",
        entityId: decided.id,
        details: { studentId: record.userId, replacedDeviceId: oldDevice.id, newDeviceLabel: decided.newDeviceLabel },
      },
    });

    await fanoutNotification({
      userIds: [record.userId],
      type: "device_change_decided",
      title: "Device change request approved",
      body: decided.newDeviceLabel || "Your new device is now registered.",
      data: { requestId: decided.id, decision: "approved" },
      entityId: decided.id,
      eventKey: `device_change_decided:${decided.id}:approved`,
    }, transaction);

    return decided;
  });

  return res.status(200).json(formatAdminRequest(updated));
};

// Admin: reject a pending device-change request with a required reason.
export const rejectDeviceChangeRequest = async (req, res, next) => {
  const { requestId } = req.validatedParams;
  const reason = req.body.reason.trim();

  const updated = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "device_change_requests" WHERE "id" = ${requestId} FOR UPDATE`;
    const record = await transaction.deviceChangeRequest.findUnique({ where: { id: requestId } });
    if (!record) throw new AppError(messages.device.requestNotFound, 404, "NOT_FOUND");
    if (record.status !== deviceChangeRequestStatuses.PENDING) {
      throw new AppError(messages.device.requestAlreadyDecided, 409, "REQUEST_ALREADY_DECIDED");
    }

    const now = new Date();
    const decided = await transaction.deviceChangeRequest.update({
      where: { id: record.id },
      data: {
        status: deviceChangeRequestStatuses.REJECTED,
        rejectionReason: reason,
        reviewedBy: req.authUser.id,
        decidedAt: now,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            activeDeviceId: true,
            devices: { where: { revokedAt: null }, orderBy: { lastSeenAt: "desc" } },
          },
        },
      },
    });

    await transaction.auditLog.create({
      data: {
        actorId: req.authUser.id,
        action: "device_change_rejected",
        entityType: "device_change_request",
        entityId: decided.id,
        details: { studentId: record.userId, reason },
      },
    });

    await fanoutNotification({
      userIds: [record.userId],
      type: "device_change_decided",
      title: "Device change request rejected",
      body: reason,
      data: { requestId: decided.id, decision: "rejected", reason },
      entityId: decided.id,
      eventKey: `device_change_decided:${decided.id}:rejected`,
    }, transaction);

    return decided;
  });

  return res.status(200).json(formatAdminRequest(updated));
};

// Admin: revoke a registered student device and invalidate any session bound to it.
export const revokeStudentDevice = async (req, res, next) => {
  const { studentId, deviceId } = req.validatedParams;

  await prisma.$transaction(async (transaction) => {
    const student = await transaction.user.findFirst({
      where: { id: studentId, roles: roles.STUDENT },
      select: { id: true, activeDeviceId: true },
    });
    if (!student) throw new AppError(messages.user.notExist, 404, "NOT_FOUND");

    const device = await transaction.device.findFirst({
      where: { id: deviceId, userId: studentId, revokedAt: null },
    });
    if (!device) throw new AppError(messages.device.notExist, 404, "DEVICE_NOT_FOUND");

    const now = new Date();
    await transaction.device.update({
      where: { id: device.id },
      data: { status: deviceStatuses.INACTIVE, revokedAt: now },
    });

    if (student.activeDeviceId === device.deviceId) {
      await transaction.user.update({
        where: { id: studentId },
        data: { sessionVersion: { increment: 1 }, activeDeviceId: null, activeSessionExpiresAt: null },
      });
      await transaction.playbackSession.updateMany({ where: { studentId, status: "active" }, data: { status: "closed", closedAt: now } });
      await transaction.refreshToken.updateMany({ where: { userId: studentId, revokedAt: null }, data: { revokedAt: now } });
    }

    await transaction.auditLog.create({
      data: {
        actorId: req.authUser.id,
        action: "student_device_revoked",
        entityType: "device",
        entityId: device.id,
        details: { studentId, label: device.label || deriveDeviceLabel(device.userAgent) },
      },
    });
  });

  return res.status(200).json({ message: messages.device.revoked, success: true, revokedDeviceId: deviceId });
};
