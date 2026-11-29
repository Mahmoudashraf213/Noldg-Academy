import bcrypt from "bcrypt";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { generateToken, verifyToken } from "../../utils/token.js";
import { StudyTrack, User, prisma } from "../../../db/index.js";
import { academicStages, academicSystems, deviceStatuses, roles, userStatuses } from "../../utils/constant/enum.js";
import { getClientDeviceInfo } from "../user/device.utils.js";

const dummyPasswordHash = "$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2uheWG/igi.";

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
    where: { id: trackId, isActive: true, stage: { in: Object.values(academicStages) }, system: { in: Object.values(academicSystems) }, grade: { in: [1, 2, 3] } },
  });
  if (!track) return next(new AppError(messages.academic.trackNotExist, 404));

  const hashedPassword = await bcrypt.hash(password, 10);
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
      },
    });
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
  });
};

// Log in with a name or email and password.
export const login = async (req, res, next) => {
  const { name, email, password } = req.body;
  const { deviceId, ipAddress, userAgent } = getClientDeviceInfo(req);

  if ((!name && !email) || (name && email)) {
    return next(new AppError(messages.auth.loginIdentifierRequired, 400));
  }

  const matchingUsers = name ? await User.findMany({ where: { name: name.trim() }, take: 2 }) : null;
  const user = email ? await User.findFirst({ where: { email: email.trim().toLowerCase() } }) : matchingUsers.length === 1 ? matchingUsers[0] : null;

  const passwordMatches = await bcrypt.compare(password, user?.password || dummyPasswordHash);
  if (!user || !passwordMatches) {
    return next(new AppError(messages.user.invalidCredentials, 401, "INVALID_CREDENTIALS"));
  }

  if (!user.isVerified) return next(new AppError(messages.auth.invalidToken, 403, "EMAIL_NOT_VERIFIED"));

  if (user.status !== userStatuses.ACTIVE) {
    return next(new AppError(messages.user.accountSuspended, 403, "ACCOUNT_SUSPENDED"));
  }

  const token = await prisma.$transaction(async (transaction) => {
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

    return sessionToken;
  });

  return res.status(200).json({
    message: messages.user.loginSuccess,
    success: true,
    token,
    accessToken: token,
    expiresInSeconds: (() => { const payload = verifyToken(token); return payload.exp === undefined ? null : payload.exp - payload.iat; })(),
    user: publicUser(user),
  });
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
  });

  return res.status(200).json({
    message: messages.user.logoutSuccess,
    success: true,
  });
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
      where: { id: trackId, isActive: true, stage: { in: Object.values(academicStages) }, system: { in: Object.values(academicSystems) }, grade: { in: [1, 2, 3] } },
    });
    if (!track) return next(new AppError(messages.academic.trackNotExist, 404));
  }

  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail && normalizedEmail !== user.email) {
    const emailExists = await User.findUnique({ where: { email: normalizedEmail } });
    if (emailExists) {
      return next(new AppError(messages.user.emailTaken, 409));
    }
  }

  const trimmedName = name?.trim();
  const updatedUser = await User.update({
    where: { id: user.id },
    data: {
      ...(trimmedName && { name: trimmedName }),
      ...(normalizedEmail && { email: normalizedEmail }),
      ...(phone && { phone }),
      ...(trackId && { trackId }),
    },
  });

  return res.status(200).json({
    message: messages.user.updated,
    success: true,
    data: publicUser(updatedUser),
  });
};
