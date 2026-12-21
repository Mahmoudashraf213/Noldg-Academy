import { AppError } from "../utils/appError.js";
import { messages } from "../utils/constant/messages.js";
import { verifyToken } from "../utils/token.js";
import { Device, User } from "../../db/index.js";
import { deviceStatuses, userStatuses } from "../utils/constant/enum.js";

// Verify the access token and attach the active account to the request.
export const isAuthenticated = ({ streamTicket = false } = {}) => {
  return async (req, res, next) => {

    const authorization = req.headers.authorization;
    const token = streamTicket ? req.query.ticket : authorization?.match(/^Bearer\s+(.+)$/i)?.[1] || req.headers.token;

    if (!token) {
      return next(new AppError(messages.auth.tokenMissing, 401));
    }

    const payload = streamTicket && req.streamAuthPayload ? req.streamAuthPayload : verifyToken(token);

    if (payload.message) {
      return next(new AppError(payload.message, 401));
    }

    if (payload.tokenType !== (streamTicket ? "notification_stream" : "access")) {
      return next(new AppError(messages.user.invalidCredentials, 401));
    }

    if (!payload.deviceId) {
      return next(new AppError(messages.auth.deviceIdMismatch, 401));
    }

    const authUser = await User.findFirst({
      where: { id: payload._id, isVerified: true },
      select: {
        id: true,
        name: true,
        phone: true,
        parentPhone: true,
        trackId: true,
        isVerified: true,
        status: true,
        sessionVersion: true,
        activeDeviceId: true,
        activeSessionExpiresAt: true,
        roles: true,
        createdAt: true,
        updatedAt: true,
        devices: {
          where: {
            deviceId: payload.deviceId,
            status: deviceStatuses.ACTIVE,
            revokedAt: null,
          },
          select: { id: true, revokedAt: true },
          take: 1,
        },
      },
    });

    if (!authUser) {
      return next(new AppError(messages.user.notExist, 404));
    }

    if (authUser.status !== userStatuses.ACTIVE) {
      return next(new AppError(messages.user.accountSuspended, 403));
    }

    if (authUser.sessionVersion !== payload.sessionVersion) {
      return next(new AppError(messages.user.invalidCredentials, 401));
    }

    if (
      authUser.activeDeviceId !== payload.deviceId ||
      (authUser.activeSessionExpiresAt
        ? authUser.activeSessionExpiresAt <= new Date()
        : (!streamTicket && payload.exp !== undefined) || process.env.ACCESS_TOKEN_TTL !== "none")
    ) {
      return next(new AppError(messages.auth.deviceIdMismatch, 401));
    }

    const joinedDevice = Array.isArray(authUser.devices) ? authUser.devices[0] : undefined;
    const device =
      Array.isArray(authUser.devices)
        ? joinedDevice
        : await Device.findFirst({
            where: {
              userId: authUser.id,
              deviceId: payload.deviceId,
              status: deviceStatuses.ACTIVE,
            },
          });

    if (!device || device.revokedAt) {
      return next(new AppError(messages.auth.deviceIdMismatch, 401));
    }

    const { devices: _attachedDevices, ...userWithoutDevices } = authUser;
    req.authUser = { ...userWithoutDevices, _id: authUser.id };
    if (streamTicket) req.streamAuthPayload = payload;

    next();
  };
};

// Attach req.authUser when a bearer/token header is supplied; allow public visitors when absent.
export const optionalAuth = () => {
  const authenticator = isAuthenticated();
  return (req, res, next) => {
    const authorization = req.headers.authorization;
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1] || req.headers.token;
    if (!token) {
      req.authUser = null;
      return next();
    }
    return authenticator(req, res, next);
  };
};
