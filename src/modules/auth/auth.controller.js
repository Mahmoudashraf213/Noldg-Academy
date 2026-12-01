import bcrypt from "bcrypt";
import { createHash, randomBytes } from "crypto";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { generateToken, verifyToken } from "../../utils/token.js";
import { StudyTrack, User, prisma } from "../../../db/index.js";
import { academicStages, academicSystems, deviceStatuses, roles, userStatuses } from "../../utils/constant/enum.js";
import { getClientDeviceInfo } from "../user/device.utils.js";
import { createEmailOtp, requireEmailReverification } from "./email-otp.utils.js";

const dummyPasswordHash = "$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2uheWG/igi.";
const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const hashRefreshToken = (token) => createHash("sha256").update(token).digest("hex");
const refreshCookieOptions = () => ({ httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: process.env.NODE_ENV === "production" ? "none" : "lax", path: "/api/auth", maxAge: refreshLifetimeMs });
const clearRefreshCookie = (res) => {
  const { maxAge, ...options } = refreshCookieOptions();
  res.clearCookie("refreshToken", options);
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

// Create an access token using the configured session lifetime.
const createToken = (user, deviceId) => {
  const payload = {
    _id: user.id,
    email: user.email,
    sessionVersion: user.sessionVersion,
    deviceId,
  };

  return generateToken({ payload: { ...payload, tokenType: "access" } });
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

// Register a new user with an active study track.
export const register = async (req, res, next) => {
  const { name, email, phone, password, trackId, parentPhone, acceptTerms } = req.body;
  const normalizedEmail = email.trim().toLowerCase();
  const trimmedName = name.trim();

  const userExists = await User.findFirst({
    where: { email: normalizedEmail },
  });

  if (userExists) {
    return next(new AppError(messages.user.emailTaken, 409, "EMAIL_TAKEN"));
  }

  const track = await StudyTrack.findFirst({
    where: { id: trackId, isActive: true, stage: { in: Object.values(academicStages) }, system: { in: Object.values(academicSystems) }, grade: { in: [1, 2, 3] }, NOT: { system: { in: [academicSystems.AMERICAN_DIPLOMA, academicSystems.EGYPTIAN_BACCALAUREATE] }, stage: { not: academicStages.SECONDARY } } },
  });
  if (!track) return next(new AppError(messages.academic.trackNotExist, 404));

  const hashedPassword = await bcrypt.hash(password, 10);
  const skipEmailVerification = process.env.SKIP_EMAIL_VERIFICATION === "true";
  const user = await prisma.$transaction(async (transaction) => {
    const created = await transaction.user.create({
      data: {
        name: trimmedName,
        email: normalizedEmail,
        phone,
        ...(parentPhone && { parentPhone }),
        ...(acceptTerms && { termsAcceptedAt: new Date() }),
        password: hashedPassword,
        trackId: track.id,
        isVerified: skipEmailVerification,
      },
    });
    if (!skipEmailVerification) await createEmailOtp(created, transaction);
    await fanoutNotification({
      userIds: [created.id], managerRoles: notificationManagers,
      type: "account_created", title: "Student account created", body: created.name,
      entityId: created.id, eventKey: `account_created:${created.id}`,
    }, transaction);
    return created;
  });

  return res.status(201).json({
    message: messages.user.accountCreated,
    success: true,
    data: publicUser(user),
    userId: user.id,
    emailVerificationRequired: !user.isVerified,
  });
};

// Log in with an email and password.
export const login = async (req, res, next) => {
  const { email, password } = req.body;
  const { deviceId, ipAddress, userAgent } = getClientDeviceInfo(req);

  if (!email) {
    return next(new AppError(messages.auth.loginIdentifierRequired, 400));
  }

  const user = await User.findFirst({ where: { email: email.trim().toLowerCase() } });

  const passwordMatches = await bcrypt.compare(password, user?.password || dummyPasswordHash);
  if (!user || !passwordMatches) {
    return next(new AppError(messages.user.invalidCredentials, 401, "INVALID_CREDENTIALS"));
  }

  if (!user.isVerified) return next(new AppError(messages.auth.invalidToken, 403, "EMAIL_NOT_VERIFIED"));

  if (user.status !== userStatuses.ACTIVE) {
    return next(new AppError(messages.user.accountSuspended, 403, "ACCOUNT_SUSPENDED"));
  }

  const session = await prisma.$transaction(async (transaction) => {
    // Serialize logins so only the latest session remains valid.
    await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${user.id} FOR UPDATE`;
    const currentUser = await transaction.user.findUnique({ where: { id: user.id } });
    if (!currentUser || currentUser.password !== user.password) {
      throw new AppError(messages.user.invalidCredentials, 401);
    }
    if (currentUser.status !== userStatuses.ACTIVE) {
      throw new AppError(messages.user.accountSuspended, 403);
    }

    const now = new Date();
    const sessionToken = createToken(
      { ...currentUser, sessionVersion: currentUser.sessionVersion + 1 },
      deviceId
    );
    const tokenPayload = verifyToken(sessionToken);
    const activeSessionExpiresAt = tokenPayload.exp === undefined
      ? null
      : new Date(tokenPayload.exp * 1000);

    await transaction.user.update({
      where: { id: user.id },
      data: {
        sessionVersion: { increment: 1 },
        activeDeviceId: deviceId,
        activeSessionExpiresAt,
      },
    });

    await transaction.device.updateMany({
      where: { userId: user.id, status: deviceStatuses.ACTIVE },
      data: { status: deviceStatuses.INACTIVE },
    });

    await transaction.device.upsert({
      where: { userId_deviceId: { userId: user.id, deviceId } },
      update: {
        ipAddress,
        userAgent,
        status: deviceStatuses.ACTIVE,
        lastSeenAt: now,
      },
      create: {
        userId: user.id,
        deviceId,
        ipAddress,
        userAgent,
        status: deviceStatuses.ACTIVE,
        lastSeenAt: now,
      },
    });

    await transaction.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } });
    const refreshToken = randomBytes(32).toString("base64url");
    await transaction.refreshToken.create({ data: { tokenHash: hashRefreshToken(refreshToken), familyId: randomBytes(32).toString("hex"), userId: user.id, deviceId, sessionVersion: currentUser.sessionVersion + 1, expiresAt: new Date(now.getTime() + refreshLifetimeMs) } });
    return { token: sessionToken, refreshToken };
  });

  const { token, refreshToken } = session;
  const isNative = req.get("x-client") === "native";
  if (!isNative) res.cookie("refreshToken", refreshToken, refreshCookieOptions());

  return res.status(200).json({
    message: messages.user.loginSuccess,
    success: true,
    token,
    accessToken: token,
    expiresInSeconds: (() => { const payload = verifyToken(token); return payload.exp === undefined ? null : payload.exp - payload.iat; })(),
    user: publicUser(user),
    ...(isNative && { refreshToken }),
  });
};

export const refreshSession = async (req, res, next) => {
  const isNative = req.get("x-client") === "native";
  const cookies = Object.fromEntries((req.headers.cookie || "").split(";").map((part) => part.trim().split("=", 2)).filter(([key]) => key));
  const token = isNative ? req.body.refreshToken : cookies.refreshToken;
  if (!isNative) {
    const allowed = (process.env.CLIENT_ORIGIN || "").split(",").map((origin) => origin.trim()).filter(Boolean);
    let origin = req.get("origin");
    if (!origin && req.get("referer")) {
      try { origin = new URL(req.get("referer")).origin; } catch { origin = undefined; }
    }
    if (!origin || !allowed.includes(origin)) return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return next(new AppError(messages.auth.invalidToken, 401, "UNAUTHORIZED"));
  const tokenHash = hashRefreshToken(token);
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
    const device = await transaction.device.findFirst({ where: { userId: user.id, deviceId: saved.deviceId, status: deviceStatuses.ACTIVE }, select: { id: true } });
    if (!device) return null;
    const accessToken = createToken(user, saved.deviceId);
    const payload = verifyToken(accessToken);
    const refreshToken = randomBytes(32).toString("base64url");
    await transaction.refreshToken.update({ where: { id: saved.id }, data: { usedAt: now } });
    await transaction.refreshToken.create({ data: { tokenHash: hashRefreshToken(refreshToken), familyId: saved.familyId, userId: user.id, deviceId: saved.deviceId, sessionVersion: saved.sessionVersion, expiresAt: saved.expiresAt } });
    await transaction.user.update({ where: { id: user.id }, data: { activeSessionExpiresAt: payload.exp === undefined ? null : new Date(payload.exp * 1000) } });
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

  return res.status(200).json({
    message: messages.user.logoutSuccess,
    success: true,
  });
};

export const changePassword = async (req, res, next) => {
  const user = await User.findUnique({ where: { id: req.authUser.id } });
  if (!user || !(await bcrypt.compare(req.body.currentPassword, user.password))) {
    return next(new AppError(messages.user.invalidCredentials, 401, "INVALID_CREDENTIALS"));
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
  if (!changed) return next(new AppError(messages.user.invalidCredentials, 401, "INVALID_CREDENTIALS"));
  return res.status(200).json({ message: messages.auth.passwordReset, success: true });
};

// Get the authenticated user's profile.
export const getUserProfile = async (req, res, next) => {
  const user = await User.findUnique({
    where: { id: req.authUser.id },
    include: { track: { select: { id: true, name: true, system: true, stage: true, grade: true } }, teacherProfile: { select: { approvalStatus: true, rejectionReason: true } } },
  });

  if (!user) {
    return next(new AppError(messages.user.notExist, 404));
  }

  const { teacherProfile, ...account } = publicUser(user);
  const data = { ...account, ...(teacherProfile && { applicationStatus: teacherProfile.approvalStatus, rejectionReason: teacherProfile.rejectionReason }) };
  return res.status(200).json({
    message: messages.user.fetchedSuccessfully,
    success: true,
    data,
    user: data,
  });
};

// Update the authenticated user's profile.
export const updateUserProfile = async (req, res, next) => {
  const { name, email, phone, trackId } = req.body;
  const user = await User.findUnique({ where: { id: req.authUser.id } });

  if (!user) {
    return next(new AppError(messages.user.notExist, 404));
  }

  if (trackId !== undefined) {
    if (user.roles !== roles.STUDENT) return next(new AppError(messages.user.unauthorized, 403));
    const track = await StudyTrack.findFirst({
      where: { id: trackId, isActive: true, stage: { in: Object.values(academicStages) }, system: { in: Object.values(academicSystems) }, grade: { in: [1, 2, 3] }, NOT: { system: { in: [academicSystems.AMERICAN_DIPLOMA, academicSystems.EGYPTIAN_BACCALAUREATE] }, stage: { not: academicStages.SECONDARY } } },
    });
    if (!track) return next(new AppError(messages.academic.trackNotExist, 404));
  }

  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail && normalizedEmail !== user.email) {
    const emailExists = await User.findUnique({ where: { email: normalizedEmail } });
    if (emailExists) {
      return next(new AppError(messages.user.emailTaken, 409, "EMAIL_TAKEN"));
    }
  }

  const trimmedName = name?.trim();
  const emailChanged = Boolean(normalizedEmail && normalizedEmail !== user.email);
  const data = {
      ...(trimmedName && { name: trimmedName }),
      ...(normalizedEmail && { email: normalizedEmail }),
      ...(phone && { phone }),
      ...(trackId && { trackId }),
      ...(emailChanged && { isVerified: false, sessionVersion: { increment: 1 }, activeDeviceId: null, activeSessionExpiresAt: null }),
  };
  const updatedUser = emailChanged ? await prisma.$transaction(async (transaction) => {
    const updated = await transaction.user.update({ where: { id: user.id }, data });
    await requireEmailReverification(updated, transaction);
    return updated;
  }) : await User.update({ where: { id: user.id }, data });

  return res.status(200).json({
    message: messages.user.updated,
    success: true,
    data: publicUser(updatedUser),
    ...(emailChanged && { emailVerificationRequired: true }),
  });
};
