import bcrypt from "bcrypt";
import { createHash, randomBytes } from "crypto";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { generateToken, verifyToken } from "../../utils/token.js";
import { normalizePhone } from "../../utils/phone.js";
import {
  deleteCloudImage,
  optimizeCloudinaryImageUrl,
  uploadCompressedProfileImage,
} from "../../utils/cloud.js";
import { deleteFile } from "../../utils/file-functions.js";
import { queueMediaCleanup } from "../../utils/media-cleanup.js";
import { evaluateStudentTrackChangeEligibility } from "./academic-year.utils.js";
import { StudyTrack, User, prisma } from "../../../db/index.js";
import { academicStages, academicSystems, deviceStatuses, roles, userStatuses } from "../../utils/constant/enum.js";
import {
  getClientDeviceInfo,
  getMaxDevicesForStudent,
  getWebAutoSwitchPolicy,
  isPlayReviewDemoPhone,
  normalizeDeviceClientType,
  parseCookies,
  sanitizeNativeDeviceLabel,
  WEB_DEVICE_AUTO_SWITCH_ACTION,
} from "../user/device.utils.js";
import {
  ACCOUNT_DELETION_GRACE_DAYS,
  computeDeletionSchedule,
  computeGraceDaysRemaining,
  createDeletionDecisionToken,
  finalizePermanentAccountDeletion,
  isDeletionExpired,
  purgeExpiredPendingDeletionIfNeeded,
  verifyDeletionDecisionToken,
} from "./account-deletion.utils.js";

const dummyPasswordHash = "$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2uheWG/igi.";
const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const deviceChangeLifetimeMs = 15 * 60 * 1000;
const hashRefreshToken = (token) => createHash("sha256").update(token).digest("hex");
const refreshCookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  path: "/api/auth",
  maxAge: refreshLifetimeMs,
});
const deviceChangeCookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  path: "/api/devices",
  maxAge: deviceChangeLifetimeMs,
});
const clearRefreshCookie = (res) => {
  if (!res?.clearCookie) return;
  const { maxAge, ...options } = refreshCookieOptions();
  res.clearCookie("refreshToken", options);
};
const clearDeviceChangeCookie = (res) => {
  if (!res?.clearCookie) return;
  const { maxAge, ...options } = deviceChangeCookieOptions();
  res.clearCookie("deviceChangeToken", options);
};

// Remove credentials and session secrets before returning an account to the client.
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

// Flatten optional teacherProfile & student photo/track-lock fields into the public user envelope (shared by login & /me).
const formatPublicProfile = (user) => {
  const { teacherProfile, profileImage, ...account } = publicUser(user);
  const rawAvatarUrl = teacherProfile?.profileImage?.url || profileImage?.url || null;
  const avatarUrl = rawAvatarUrl ? optimizeCloudinaryImageUrl(rawAvatarUrl) : null;
  const trackEligibility =
    user.roles === roles.STUDENT ? evaluateStudentTrackChangeEligibility(user) : null;
  return {
    ...account,
    ...(avatarUrl && { avatarUrl }),
    ...(trackEligibility && {
      trackChangeLocked: !trackEligibility.allowed,
      nextTrackChangeAt: trackEligibility.nextAllowedAt,
    }),
    ...(teacherProfile && {
      bio: teacherProfile.bio,
      applicationStatus: teacherProfile.approvalStatus,
      rejectionReason: teacherProfile.rejectionReason,
    }),
  };
};

// Create an access token using the configured session lifetime.
const createToken = (user, deviceId) => {
  const payload = {
    _id: user.id,
    phone: user.phone,
    sessionVersion: user.sessionVersion,
    deviceId,
  };

  return generateToken({ payload: { ...payload, tokenType: "access" } });
};

const createDeviceChangeToken = (user, deviceInfo) =>
  generateToken({
    payload: {
      _id: user.id,
      deviceId: deviceInfo.deviceId,
      clientType: normalizeDeviceClientType(deviceInfo.clientType),
      label: deviceInfo.label,
      ipAddress: deviceInfo.ipAddress,
      userAgent: deviceInfo.userAgent,
      tokenType: "device_change",
    },
    expiresIn: "15m",
  });

const tokenExpiresInSeconds = (token) => {
  const payload = verifyToken(token);
  return payload.exp === undefined ? null : payload.exp - payload.iat;
};

// Return active academic choices before the student creates an account.
export const getRegistrationOptions = async (req, res) => {
  const { stage, system, grade } = req.validatedQuery;
  const tracks = await StudyTrack.findMany({
    where: {
      isActive: true,
      NOT: { system: { in: [academicSystems.AMERICAN_DIPLOMA, academicSystems.EGYPTIAN_BACCALAUREATE] }, stage: { not: academicStages.SECONDARY } },
      stage: stage || { in: Object.values(academicStages) },
      system: system || { in: Object.values(academicSystems) },
      grade: grade || { in: [1, 2, 3] },
    },
    select: { id: true, name: true, system: true, stage: true, grade: true },
    orderBy: [{ stage: "asc" }, { system: "asc" }, { grade: "asc" }],
  });
  return res.status(200).json({
    message: messages.academic.fetchedSuccessfully,
    success: true,
    data: { stages: Object.values(academicStages), systems: Object.values(academicSystems), grades: [1, 2, 3], tracks },
  });
};

// Register a new auto-verified student account using phone number and active study track.
export const register = async (req, res, next) => {
  const { name, phone, password, trackId, parentPhone, acceptTerms } = req.body;
  const normalizedPhone = normalizePhone(phone);
  const normalizedParentPhone = parentPhone ? normalizePhone(parentPhone) : undefined;
  const trimmedName = name.trim();

  const existingUser = await User.findFirst({
    where: { phone: normalizedPhone },
  });
  const userExists = existingUser && !(await purgeExpiredPendingDeletionIfNeeded(existingUser)) ? existingUser : null;

  if (userExists) {
    return next(new AppError(messages.user.phoneTaken, 409, "PHONE_TAKEN"));
  }

  const track = await StudyTrack.findFirst({
    where: {
      id: trackId,
      isActive: true,
      stage: { in: Object.values(academicStages) },
      system: { in: Object.values(academicSystems) },
      grade: { in: [1, 2, 3] },
      NOT: { system: { in: [academicSystems.AMERICAN_DIPLOMA, academicSystems.EGYPTIAN_BACCALAUREATE] }, stage: { not: academicStages.SECONDARY } },
    },
  });
  if (!track) return next(new AppError(messages.academic.trackNotExist, 404));

  const hashedPassword = await bcrypt.hash(password, 10);
  const user = await prisma.$transaction(async (transaction) => {
    const created = await transaction.user.create({
      data: {
        name: trimmedName,
        phone: normalizedPhone,
        ...(normalizedParentPhone && { parentPhone: normalizedParentPhone }),
        ...(acceptTerms && { termsAcceptedAt: new Date() }),
        password: hashedPassword,
        trackId: track.id,
        isVerified: true,
      },
    });
    await fanoutNotification({
      userIds: [created.id],
      managerRoles: notificationManagers,
      type: "account_created",
      title: "Student account created",
      body: created.name,
      entityId: created.id,
      eventKey: `account_created:${created.id}`,
    }, transaction);
    return created;
  });

  return res.status(201).json({
    message: messages.user.accountCreated,
    success: true,
    data: publicUser(user),
    userId: user.id,
    emailVerificationRequired: false,
  });
};

const tryAutoSwitchWebStudentDevice = async ({
  transaction,
  userId,
  deviceInfo,
  registeredDevices,
  maxDevices,
  now,
}) => {
  if (normalizeDeviceClientType(deviceInfo.clientType) !== "web") return false;
  if (typeof transaction.auditLog?.count !== "function" || typeof transaction.auditLog?.create !== "function") {
    return false;
  }
  // Never revoke a registered native mobile app device during a web browser auto-switch.
  const webDevices = registeredDevices.filter((item) => normalizeDeviceClientType(item.clientType) === "web");
  if (webDevices.length === 0) return false;

  const { maxAutoSwitches, windowDays } = getWebAutoSwitchPolicy();
  if (maxAutoSwitches <= 0) return false;

  const windowStart = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
  const recentSwitches = await transaction.auditLog.count({
    where: {
      actorId: userId,
      action: WEB_DEVICE_AUTO_SWITCH_ACTION,
      createdAt: { gte: windowStart },
    },
  });
  if (recentSwitches >= maxAutoSwitches) return false;

  const revokeCount = Math.max(1, webDevices.length - maxDevices + 1);
  const replacedDeviceIds = webDevices.slice(0, revokeCount).map((item) => item.deviceId);
  await transaction.device.updateMany({
    where: { userId, deviceId: { in: replacedDeviceIds }, clientType: "web", revokedAt: null },
    data: { status: deviceStatuses.INACTIVE, revokedAt: now },
  });
  await transaction.auditLog.create({
    data: {
      actorId: userId,
      action: WEB_DEVICE_AUTO_SWITCH_ACTION,
      entityType: "device",
      entityId: deviceInfo.deviceId,
      details: {
        clientType: "web",
        replacedDeviceIds,
        newDeviceLabel: deviceInfo.label,
        switchesUsedInWindow: recentSwitches + 1,
        maxAutoSwitches,
        windowDays,
      },
    },
  });
  return true;
};

// Log in with a phone number and password, enforcing student device limits.
export const login = async (req, res, next) => {
  const { phone, password } = req.body;
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) {
    return next(new AppError(messages.auth.loginIdentifierRequired, 400));
  }

  const user = await User.findFirst({
    where: { phone: normalizedPhone },
    include: {
      track: { select: { id: true, name: true, system: true, stage: true, grade: true } },
      teacherProfile: { select: { approvalStatus: true, rejectionReason: true, bio: true, profileImage: true } },
    },
  });
  if (await purgeExpiredPendingDeletionIfNeeded(user)) {
    return next(new AppError(messages.user.invalidCredentials, 401, "INVALID_CREDENTIALS"));
  }

  const passwordMatches = await bcrypt.compare(password, user?.password || dummyPasswordHash);
  if (!user || !passwordMatches) {
    return next(new AppError(messages.user.invalidCredentials, 401, "INVALID_CREDENTIALS"));
  }

  if (user.status === userStatuses.PENDING_DELETION) {
    const now = new Date();
    if (isDeletionExpired(user, now)) {
      await finalizePermanentAccountDeletion(user.id, { actorId: user.id, trigger: "grace_period_expired", now });
      return next(new AppError(messages.user.invalidCredentials, 401, "INVALID_CREDENTIALS"));
    }
    return next(
      new AppError(messages.user.accountPendingDeletion, 403, "ACCOUNT_PENDING_DELETION", {
        deletionRequestedAt: user.deletionRequestedAt ? new Date(user.deletionRequestedAt).toISOString() : null,
        deletionScheduledFor: user.deletionScheduledFor ? new Date(user.deletionScheduledFor).toISOString() : null,
        graceDaysRemaining: computeGraceDaysRemaining(user.deletionScheduledFor, now),
        deletionDecisionToken: createDeletionDecisionToken(user),
      })
    );
  }

  if (user.status !== userStatuses.ACTIVE) {
    return next(new AppError(messages.user.accountSuspended, 403, "ACCOUNT_SUSPENDED"));
  }

  const deviceInfo = getClientDeviceInfo(req, res);
  const { deviceId, ipAddress, userAgent, label } = deviceInfo;
  const currentClientType = normalizeDeviceClientType(deviceInfo.clientType);

  const session = await prisma.$transaction(async (transaction) => {
    // Serialize logins so only the latest session remains valid and device limits are atomic.
    await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${user.id} FOR UPDATE`;
    const currentUser = await transaction.user.findUnique({ where: { id: user.id } });
    if (!currentUser || currentUser.password !== user.password) {
      throw new AppError(messages.user.invalidCredentials, 401, "INVALID_CREDENTIALS");
    }
    if (currentUser.status === userStatuses.PENDING_DELETION) {
      const now = new Date();
      throw new AppError(messages.user.accountPendingDeletion, 403, "ACCOUNT_PENDING_DELETION", {
        deletionRequestedAt: currentUser.deletionRequestedAt ? new Date(currentUser.deletionRequestedAt).toISOString() : null,
        deletionScheduledFor: currentUser.deletionScheduledFor ? new Date(currentUser.deletionScheduledFor).toISOString() : null,
        graceDaysRemaining: computeGraceDaysRemaining(currentUser.deletionScheduledFor, now),
        deletionDecisionToken: createDeletionDecisionToken(currentUser),
      });
    }
    if (currentUser.status !== userStatuses.ACTIVE) {
      throw new AppError(messages.user.accountSuspended, 403, "ACCOUNT_SUSPENDED");
    }

    const now = new Date();

    if (
      currentUser.roles === roles.STUDENT &&
      !isPlayReviewDemoPhone(currentUser.phone) &&
      typeof transaction.device?.findMany === "function"
    ) {
      const [registeredDevices, maxDevices] = await Promise.all([
        transaction.device.findMany({
          where: { userId: user.id, revokedAt: null },
          select: { id: true, deviceId: true, clientType: true, lastSeenAt: true, createdAt: true },
          orderBy: [{ lastSeenAt: "asc" }, { createdAt: "asc" }],
        }),
        getMaxDevicesForStudent(transaction),
      ]);
      let isKnownDevice = registeredDevices.some((item) => item.deviceId === deviceId);
      if (
        !isKnownDevice &&
        currentClientType === "native" &&
        deviceInfo.legacyDeviceId &&
        typeof transaction.device?.update === "function"
      ) {
        const legacyMatch = registeredDevices.find((item) => item.deviceId === deviceInfo.legacyDeviceId);
        if (legacyMatch) {
          // Seamlessly upgrade an already-registered legacy random UUID row to the durable native SSAID.
          await transaction.device.update({
            where: { id: legacyMatch.id },
            data: { deviceId, clientType: "native", label, ipAddress, userAgent, lastSeenAt: now },
          });
          isKnownDevice = true;
        }
      }
      // Enforce the student device limit per channel (Model B: e.g. 1 native app + 1 web browser)
      // while single-session eviction below guarantees only one active session at a time.
      const channelDevices = registeredDevices.filter(
        (item) => normalizeDeviceClientType(item.clientType) === currentClientType
      );
      if (!isKnownDevice && channelDevices.length >= maxDevices) {
        const autoSwitched = await tryAutoSwitchWebStudentDevice({
          transaction,
          userId: user.id,
          deviceInfo,
          registeredDevices: channelDevices,
          maxDevices,
          now,
        });
        if (!autoSwitched) {
          return { deviceBlocked: true };
        }
      }
    }

    const nextVersion = currentUser.sessionVersion + 1;
    const sessionToken = createToken({ ...currentUser, sessionVersion: nextVersion }, deviceId);
    const tokenPayload = verifyToken(sessionToken);
    const activeSessionExpiresAt = tokenPayload.exp === undefined ? null : new Date(tokenPayload.exp * 1000);
    const refreshToken = randomBytes(32).toString("base64url");

    await Promise.all([
      transaction.user.update({
        where: { id: user.id },
        data: {
          sessionVersion: { increment: 1 },
          activeDeviceId: deviceId,
          activeSessionExpiresAt,
        },
      }),
      transaction.device.updateMany({
        where: { userId: user.id, status: deviceStatuses.ACTIVE },
        data: { status: deviceStatuses.INACTIVE },
      }),
      transaction.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now },
      }),
      ...(currentUser.activeDeviceId &&
      currentUser.activeDeviceId !== deviceId &&
      typeof transaction.playbackSession?.updateMany === "function"
        ? [
            transaction.playbackSession.updateMany({
              where: { studentId: user.id, status: "active" },
              data: { status: "closed", closedAt: now },
            }),
          ]
        : []),
    ]);

    await Promise.all([
      transaction.device.upsert({
        where: { userId_deviceId: { userId: user.id, deviceId } },
        update: {
          clientType: currentClientType,
          label,
          ipAddress,
          userAgent,
          status: deviceStatuses.ACTIVE,
          revokedAt: null,
          lastSeenAt: now,
        },
        create: {
          userId: user.id,
          deviceId,
          clientType: currentClientType,
          label,
          ipAddress,
          userAgent,
          status: deviceStatuses.ACTIVE,
          revokedAt: null,
          lastSeenAt: now,
        },
      }),
      transaction.refreshToken.create({
        data: {
          tokenHash: hashRefreshToken(refreshToken),
          familyId: randomBytes(32).toString("hex"),
          userId: user.id,
          deviceId,
          sessionVersion: nextVersion,
          expiresAt: new Date(now.getTime() + refreshLifetimeMs),
        },
      }),
    ]);
    return { token: sessionToken, refreshToken };
  });

  if (session.deviceBlocked) {
    const isNative = req.get?.("x-client") === "native";
    const deviceChangeToken = createDeviceChangeToken(user, deviceInfo);
    if (!isNative && res?.cookie) {
      res.cookie("deviceChangeToken", deviceChangeToken, deviceChangeCookieOptions());
    }
    return next(
      new AppError(
        messages.auth.deviceLimitReached,
        403,
        "DEVICE_NOT_REGISTERED",
        isNative ? { deviceChangeToken, clientType: currentClientType } : { clientType: currentClientType }
      )
    );
  }

  const { token, refreshToken } = session;
  const isNative = req.get?.("x-client") === "native";
  if (!isNative) {
    clearDeviceChangeCookie(res);
    res.cookie("refreshToken", refreshToken, refreshCookieOptions());
  }

  return res.status(200).json({
    message: messages.user.loginSuccess,
    success: true,
    token,
    accessToken: token,
    expiresInSeconds: tokenExpiresInSeconds(token),
    user: formatPublicProfile(user),
    ...(isNative && { refreshToken }),
  });
};

export const refreshSession = async (req, res, next) => {
  const isNative = req.get?.("x-client") === "native";
  const cookies = parseCookies(req);
  const token = isNative ? req.body.refreshToken : cookies.refreshToken;
  if (!isNative) {
    const allowed = (process.env.CLIENT_ORIGIN || "").split(",").map((origin) => origin.trim()).filter(Boolean);
    let origin = req.get?.("origin");
    if (!origin && req.get?.("referer")) {
      try { origin = new URL(req.get("referer")).origin; } catch { origin = undefined; }
    }
    if (!origin || !allowed.includes(origin)) return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return next(new AppError(messages.auth.invalidToken, 401, "UNAUTHORIZED"));
  const tokenHash = hashRefreshToken(token);
  const nativeLabel = isNative ? sanitizeNativeDeviceLabel(req.get?.("x-device-label")) : null;
  const result = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "refresh_tokens" WHERE "tokenHash" = ${tokenHash} FOR UPDATE`;
    const saved = await transaction.refreshToken.findUnique({ where: { tokenHash } });
    const now = new Date();
    if (!saved || saved.revokedAt || saved.expiresAt <= now) return null;
    if (saved.usedAt) {
      await transaction.refreshToken.updateMany({ where: { familyId: saved.familyId, revokedAt: null }, data: { revokedAt: now } });
      const revoked = await transaction.user.updateMany({ where: { id: saved.userId, sessionVersion: saved.sessionVersion, activeDeviceId: saved.deviceId }, data: { sessionVersion: { increment: 1 }, activeDeviceId: null, activeSessionExpiresAt: null } });
      if (revoked.count) {
        await transaction.device.updateMany({ where: { userId: saved.userId, deviceId: saved.deviceId, status: deviceStatuses.ACTIVE }, data: { status: deviceStatuses.INACTIVE } });
        await transaction.playbackSession.updateMany({ where: { studentId: saved.userId, authSessionVersion: saved.sessionVersion, status: "active" }, data: { status: "closed", closedAt: now } });
      }
      return { reused: true };
    }
    const user = await transaction.user.findUnique({ where: { id: saved.userId } });
    if (!user || !user.isVerified || user.status !== userStatuses.ACTIVE || user.sessionVersion !== saved.sessionVersion || user.activeDeviceId !== saved.deviceId) return null;
    const device = await transaction.device.findFirst({ where: { userId: user.id, deviceId: saved.deviceId, status: deviceStatuses.ACTIVE, revokedAt: null }, select: { id: true, label: true } });
    if (!device) return null;
    const accessToken = createToken(user, saved.deviceId);
    const payload = verifyToken(accessToken);
    const refreshToken = randomBytes(32).toString("base64url");
    await transaction.refreshToken.update({ where: { id: saved.id }, data: { usedAt: now } });
    await transaction.refreshToken.create({ data: { tokenHash: hashRefreshToken(refreshToken), familyId: saved.familyId, userId: user.id, deviceId: saved.deviceId, sessionVersion: saved.sessionVersion, expiresAt: saved.expiresAt } });
    await transaction.user.update({ where: { id: user.id }, data: { activeSessionExpiresAt: payload.exp === undefined ? null : new Date(payload.exp * 1000) } });
    if (typeof transaction.device.update === "function") {
      await transaction.device.update({
        where: { id: device.id },
        data: {
          lastSeenAt: now,
          ...(nativeLabel && nativeLabel !== device.label ? { label: nativeLabel } : {}),
        },
      });
    }
    return { accessToken, refreshToken, expiresInSeconds: payload.exp === undefined ? null : payload.exp - payload.iat };
  });
  if (!result || result.reused) {
    if (!isNative) clearRefreshCookie(res);
    return next(new AppError(messages.auth.invalidToken, 401, "UNAUTHORIZED"));
  }
  if (!isNative) res.cookie("refreshToken", result.refreshToken, refreshCookieOptions());
  return res.status(200).json({ accessToken: result.accessToken, expiresInSeconds: result.expiresInSeconds, ...(isNative && { refreshToken: result.refreshToken }) });
};

// Log out and invalidate the current session.
export const logout = async (req, res) => {
  await prisma.$transaction(async (transaction) => {
    // An old logout request must not invalidate a newer login.
    const sessionUpdate = await transaction.user.updateMany({
      where: {
        id: req.authUser.id,
        sessionVersion: req.authUser.sessionVersion,
        activeDeviceId: req.authUser.activeDeviceId,
      },
      data: {
        sessionVersion: { increment: 1 },
        activeDeviceId: null,
        activeSessionExpiresAt: null,
      },
    });
    if (sessionUpdate.count) await transaction.device.updateMany({
      where: {
        userId: req.authUser.id,
        deviceId: req.authUser.activeDeviceId,
        status: deviceStatuses.ACTIVE,
      },
      data: { status: deviceStatuses.INACTIVE },
    });
    if (sessionUpdate.count) await transaction.playbackSession.updateMany({
      where: { studentId: req.authUser.id, authSessionVersion: req.authUser.sessionVersion, status: "active" },
      data: { status: "closed", closedAt: new Date() },
    });
    if (sessionUpdate.count) await transaction.refreshToken.updateMany({ where: { userId: req.authUser.id, sessionVersion: req.authUser.sessionVersion, revokedAt: null }, data: { revokedAt: new Date() } });
  });

  clearRefreshCookie(res);
  clearDeviceChangeCookie(res);

  return res.status(200).json({
    message: messages.user.logoutSuccess,
    success: true,
  });
};

// Legacy PATCH /password: verify current password, update hash, and revoke all sessions.
export const changePassword = async (req, res, next) => {
  const user = await User.findUnique({ where: { id: req.authUser.id } });
  if (!user || !(await bcrypt.compare(req.body.currentPassword, user.password))) {
    return next(new AppError(messages.auth.passwordIncorrect, 401, "PASSWORD_INCORRECT"));
  }
  const password = await bcrypt.hash(req.body.newPassword, 10);
  const changed = await prisma.$transaction(async (transaction) => {
    const update = await transaction.user.updateMany({
      where: { id: user.id, password: user.password, sessionVersion: req.authUser.sessionVersion, status: userStatuses.ACTIVE },
      data: { password, sessionVersion: { increment: 1 }, activeDeviceId: null, activeSessionExpiresAt: null },
    });
    if (!update.count) return false;
    await transaction.device.updateMany({ where: { userId: user.id, status: deviceStatuses.ACTIVE }, data: { status: deviceStatuses.INACTIVE } });
    await transaction.playbackSession.updateMany({ where: { studentId: user.id, status: "active" }, data: { status: "closed", closedAt: new Date() } });
    await transaction.passwordReset.deleteMany({ where: { userId: user.id } });
    await transaction.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
    return true;
  });
  if (!changed) return next(new AppError(messages.auth.passwordIncorrect, 401, "PASSWORD_INCORRECT"));
  clearRefreshCookie(res);
  return res.status(200).json({ message: messages.auth.passwordReset, success: true });
};

// Target POST /change-password: update password, invalidate other sessions, and rotate current session cleanly.
export const changePasswordWithSession = async (req, res, next) => {
  const user = await User.findUnique({ where: { id: req.authUser.id } });
  if (!user || !(await bcrypt.compare(req.body.currentPassword, user.password))) {
    return next(new AppError(messages.auth.passwordIncorrect, 401, "PASSWORD_INCORRECT"));
  }
  const password = await bcrypt.hash(req.body.newPassword, 10);
  const currentDeviceId = req.authUser.activeDeviceId;
  const result = await prisma.$transaction(async (transaction) => {
    const now = new Date();
    const nextVersion = req.authUser.sessionVersion + 1;
    const accessToken = currentDeviceId ? createToken({ ...user, sessionVersion: nextVersion }, currentDeviceId) : null;
    const payload = accessToken ? verifyToken(accessToken) : null;
    const activeSessionExpiresAt = payload?.exp === undefined ? null : new Date(payload.exp * 1000);
    const update = await transaction.user.updateMany({
      where: { id: user.id, password: user.password, sessionVersion: req.authUser.sessionVersion, status: userStatuses.ACTIVE },
      data: {
        password,
        sessionVersion: { increment: 1 },
        activeDeviceId: currentDeviceId || null,
        activeSessionExpiresAt,
      },
    });
    if (!update.count) return null;
    await transaction.device.updateMany({
      where: { userId: user.id, status: deviceStatuses.ACTIVE, ...(currentDeviceId && { deviceId: { not: currentDeviceId } }) },
      data: { status: deviceStatuses.INACTIVE },
    });
    await transaction.playbackSession.updateMany({ where: { studentId: user.id, status: "active" }, data: { status: "closed", closedAt: now } });
    await transaction.passwordReset.deleteMany({ where: { userId: user.id } });
    await transaction.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } });
    let refreshToken = null;
    if (currentDeviceId) {
      refreshToken = randomBytes(32).toString("base64url");
      await transaction.refreshToken.create({
        data: {
          tokenHash: hashRefreshToken(refreshToken),
          familyId: randomBytes(32).toString("hex"),
          userId: user.id,
          deviceId: currentDeviceId,
          sessionVersion: nextVersion,
          expiresAt: new Date(now.getTime() + refreshLifetimeMs),
        },
      });
    }
    return {
      accessToken,
      refreshToken,
      expiresInSeconds: payload?.exp === undefined ? null : payload.exp - payload.iat,
    };
  });
  if (!result) return next(new AppError(messages.auth.passwordIncorrect, 401, "PASSWORD_INCORRECT"));
  const isNative = req.get?.("x-client") === "native";
  if (!isNative && result.refreshToken && res?.cookie) {
    res.cookie("refreshToken", result.refreshToken, refreshCookieOptions());
  }
  return res.status(200).json({
    message: messages.auth.passwordChanged,
    success: true,
    ...(result.accessToken && { accessToken: result.accessToken, expiresInSeconds: result.expiresInSeconds }),
    ...(isNative && result.refreshToken && { refreshToken: result.refreshToken }),
  });
};

// Get the authenticated user's profile.
export const getUserProfile = async (req, res, next) => {
  const user = await User.findUnique({
    where: { id: req.authUser.id },
    include: {
      track: { select: { id: true, name: true, system: true, stage: true, grade: true } },
      teacherProfile: { select: { approvalStatus: true, rejectionReason: true, bio: true, profileImage: true } },
    },
  });

  if (!user) {
    return next(new AppError(messages.user.notExist, 404));
  }

  const data = formatPublicProfile(user);
  return res.status(200).json({
    message: messages.user.fetchedSuccessfully,
    success: true,
    data,
    user: data,
  });
};

// Update the authenticated user's profile (name, phone, profile photo, and student-only parentPhone & once-per-academic-year trackId).
export const updateUserProfile = async (req, res, next) => {
  const { name, phone, parentPhone, trackId } = req.body || {};
  const hasAnyField = Boolean(
    name !== undefined ||
    phone !== undefined ||
    parentPhone !== undefined ||
    trackId !== undefined ||
    req.file
  );
  if (!hasAnyField) {
    return next(new AppError(messages.error.invalidRequest, 400, "VALIDATION_ERROR"));
  }

  const user = await User.findUnique({ where: { id: req.authUser.id } });

  if (!user) {
    if (req.file) deleteFile(req.file.path);
    return next(new AppError(messages.user.notExist, 404));
  }

  if (parentPhone !== undefined && user.roles !== roles.STUDENT) {
    if (req.file) deleteFile(req.file.path);
    return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }

  const now = new Date();
  let isChangingExistingTrack = false;
  if (trackId !== undefined) {
    if (user.roles !== roles.STUDENT) {
      if (req.file) deleteFile(req.file.path);
      return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
    }
    const track = await StudyTrack.findFirst({
      where: {
        id: trackId,
        isActive: true,
        stage: { in: Object.values(academicStages) },
        system: { in: Object.values(academicSystems) },
        grade: { in: [1, 2, 3] },
        NOT: { system: { in: [academicSystems.AMERICAN_DIPLOMA, academicSystems.EGYPTIAN_BACCALAUREATE] }, stage: { not: academicStages.SECONDARY } },
      },
    });
    if (!track) {
      if (req.file) deleteFile(req.file.path);
      return next(new AppError(messages.academic.trackNotExist, 404));
    }
    isChangingExistingTrack = Boolean(user.trackId && trackId !== user.trackId);
    if (isChangingExistingTrack) {
      const eligibility = evaluateStudentTrackChangeEligibility(user, now);
      if (!eligibility.allowed) {
        if (req.file) deleteFile(req.file.path);
        return next(
          new AppError(messages.user.trackChangeLimitReached, 409, "TRACK_CHANGE_LIMIT_REACHED", {
            nextTrackChangeAt: eligibility.nextAllowedAt,
          })
        );
      }
    }
  }

  const normalizedPhone = phone ? normalizePhone(phone) : undefined;
  if (normalizedPhone && normalizedPhone !== user.phone) {
    const existingPhoneUser = await User.findFirst({ where: { phone: normalizedPhone, id: { not: user.id } } });
    if (existingPhoneUser && !(await purgeExpiredPendingDeletionIfNeeded(existingPhoneUser))) {
      if (req.file) deleteFile(req.file.path);
      return next(new AppError(messages.user.phoneTaken, 409, "PHONE_TAKEN"));
    }
  }

  let uploadedProfileImage = null;
  if (req.file) {
    try {
      uploadedProfileImage = await uploadCompressedProfileImage(req.file.path, "noldg_academy/students");
    } finally {
      deleteFile(req.file.path);
    }
  }

  const normalizedParentPhone = parentPhone ? normalizePhone(parentPhone) : undefined;
  const trimmedName = name?.trim();
  const data = {
    ...(trimmedName && { name: trimmedName }),
    ...(normalizedPhone && { phone: normalizedPhone }),
    ...(normalizedParentPhone && { parentPhone: normalizedParentPhone }),
    ...(trackId && { trackId }),
    ...(isChangingExistingTrack && { trackChangedAt: now }),
    ...(uploadedProfileImage && { profileImage: uploadedProfileImage }),
  };

  let updatedUser;
  try {
    updatedUser = await User.update({ where: { id: user.id }, data });
  } catch (error) {
    if (uploadedProfileImage?.publicId) {
      await deleteCloudImage(uploadedProfileImage.publicId).catch(() =>
        queueMediaCleanup(uploadedProfileImage, "image", false).catch(() => {})
      );
    }
    throw error;
  }

  if (uploadedProfileImage && user.profileImage?.publicId) {
    await deleteCloudImage(user.profileImage.publicId).catch(() =>
      queueMediaCleanup(user.profileImage, "image", false).catch(() => {})
    );
  }

  const result = formatPublicProfile(updatedUser);

  return res.status(200).json({
    message: messages.user.updated,
    success: true,
    data: result,
    user: result,
  });
};

// Schedule account deletion with a 30-day grace period and revoke all active sessions immediately.
export const deleteMyAccount = async (req, res, next) => {
  const { password } = req.body;
  const userId = req.authUser.id || req.authUser._id;
  const user = await User.findUnique({ where: { id: userId } });

  if (!user || user.status !== userStatuses.ACTIVE) {
    return next(new AppError(messages.user.notExist, 404));
  }

  if (user.roles === roles.SUPER_ADMIN) {
    return next(new AppError(messages.user.selfDeleteForbidden, 403, "SELF_DELETE_FORBIDDEN"));
  }

  const passwordMatches = await bcrypt.compare(password, user.password);
  if (!passwordMatches) {
    return next(new AppError(messages.auth.passwordIncorrect, 400, "PASSWORD_INCORRECT"));
  }

  const now = new Date();
  const { deletionRequestedAt, deletionScheduledFor } = computeDeletionSchedule(now);

  await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${user.id} FOR UPDATE`;
    await transaction.user.update({
      where: { id: user.id },
      data: {
        status: userStatuses.PENDING_DELETION,
        deletionRequestedAt,
        deletionScheduledFor,
        sessionVersion: { increment: 1 },
        activeDeviceId: null,
        activeSessionExpiresAt: null,
      },
    });

    await transaction.refreshToken?.updateMany?.({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: now },
    });
    await transaction.device?.updateMany?.({
      where: { userId: user.id, revokedAt: null },
      data: { status: deviceStatuses.INACTIVE, revokedAt: now },
    });
    await transaction.devicePushToken?.deleteMany?.({ where: { userId: user.id } });
    await transaction.passwordReset?.deleteMany?.({ where: { userId: user.id } });
    await transaction.notificationConnection?.deleteMany?.({ where: { userId: user.id } });
    await transaction.playbackSession?.updateMany?.({
      where: { studentId: user.id, status: "active" },
      data: { status: "closed", closedAt: now },
    });

    await transaction.auditLog?.create?.({
      data: {
        actorId: user.id,
        action: "account_deletion_scheduled",
        entityType: "user",
        entityId: user.id,
        details: {
          role: user.roles,
          deletionRequestedAt: deletionRequestedAt.toISOString(),
          deletionScheduledFor: deletionScheduledFor.toISOString(),
          graceDays: ACCOUNT_DELETION_GRACE_DAYS,
        },
      },
    });
  });

  if (req.get?.("x-client") !== "native") {
    clearRefreshCookie(res);
    clearDeviceChangeCookie(res);
  }

  return res.status(200).json({
    message: messages.user.accountDeletionScheduled,
    success: true,
    status: userStatuses.PENDING_DELETION,
    deletionRequestedAt: deletionRequestedAt.toISOString(),
    deletionScheduledFor: deletionScheduledFor.toISOString(),
    graceDays: ACCOUNT_DELETION_GRACE_DAYS,
  });
};

// Cancel a pending deletion during the 30-day grace period and restore the account to active status.
export const reactivateMyAccount = async (req, res, next) => {
  const payload = verifyDeletionDecisionToken(req.body.deletionDecisionToken);
  if (!payload) {
    return next(new AppError(messages.user.invalidDeletionToken, 401, "INVALID_DELETION_TOKEN"));
  }

  const now = new Date();
  const outcome = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${payload._id} FOR UPDATE`;
    const user = await transaction.user.findUnique({ where: { id: payload._id } });
    if (!user || user.sessionVersion !== payload.sessionVersion || user.status !== userStatuses.PENDING_DELETION) {
      return { status: "invalid" };
    }
    if (isDeletionExpired(user, now)) {
      return { status: "expired", userId: user.id };
    }

    await transaction.user.update({
      where: { id: user.id },
      data: {
        status: userStatuses.ACTIVE,
        deletionRequestedAt: null,
        deletionScheduledFor: null,
        sessionVersion: { increment: 1 },
      },
    });

    await transaction.auditLog?.create?.({
      data: {
        actorId: user.id,
        action: "account_reactivated",
        entityType: "user",
        entityId: user.id,
        details: { role: user.roles, reactivatedAt: now.toISOString() },
      },
    });

    return { status: "reactivated" };
  });

  if (outcome.status === "expired") {
    await finalizePermanentAccountDeletion(outcome.userId, {
      actorId: outcome.userId,
      trigger: "grace_period_expired",
      now,
    });
    return next(new AppError(messages.user.accountAlreadyDeleted, 410, "ACCOUNT_ALREADY_DELETED"));
  }

  if (outcome.status !== "reactivated") {
    return next(new AppError(messages.user.invalidDeletionToken, 401, "INVALID_DELETION_TOKEN"));
  }

  return res.status(200).json({
    message: messages.user.accountReactivated,
    success: true,
    reactivated: true,
  });
};

// Immediately finalize permanent anonymization & erasure for an account in the 30-day pending-deletion window.
export const permanentlyDeleteMyAccount = async (req, res, next) => {
  const payload = verifyDeletionDecisionToken(req.body.deletionDecisionToken);
  if (!payload) {
    return next(new AppError(messages.user.invalidDeletionToken, 401, "INVALID_DELETION_TOKEN"));
  }

  const user = await User.findUnique({ where: { id: payload._id } });
  if (!user || user.sessionVersion !== payload.sessionVersion || user.status !== userStatuses.PENDING_DELETION) {
    return next(new AppError(messages.user.invalidDeletionToken, 401, "INVALID_DELETION_TOKEN"));
  }

  if (user.roles === roles.SUPER_ADMIN) {
    return next(new AppError(messages.user.selfDeleteForbidden, 403, "SELF_DELETE_FORBIDDEN"));
  }

  const now = new Date();
  await finalizePermanentAccountDeletion(user.id, {
    actorId: user.id,
    trigger: "user_immediate",
    now,
  });

  if (req.get?.("x-client") !== "native") {
    clearRefreshCookie(res);
    clearDeviceChangeCookie(res);
  }

  return res.status(200).json({
    message: messages.user.accountDeleted,
    success: true,
    deleted: true,
  });
};
