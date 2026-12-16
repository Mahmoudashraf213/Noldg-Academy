import { prisma } from "../../../db/index.js";
import { isAuthenticated } from "../../middleware/authentication.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { getNotificationInbox } from "./notification.utils.js";
import { generateToken } from "../../utils/token.js";

const SSE_POLL_INTERVAL_MS = 2500;
const SSE_PING_EVERY_TICKS = 10; // ~25 seconds when idle

const formatNotificationEvent = (row) => ({
  id: row.id,
  type: row.type,
  title: row.title,
  body: row.body,
  data: row.data && typeof row.data === "object" && !Array.isArray(row.data) ? row.data : {},
  entityId: row.entityId ?? null,
  readAt: row.readAt ? row.readAt.toISOString() : null,
  createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
});

export const createStreamTicket = async (req, res) => {
  const ticket = generateToken({
    payload: {
      tokenType: "notification_stream",
      _id: req.authUser.id,
      sessionVersion: req.authUser.sessionVersion,
      deviceId: req.authUser.activeDeviceId,
    },
    expiresIn: "30s",
  });
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({ ticket, expiresInSeconds: 30 });
};

export const getNotifications = async (req, res) => {
  const inbox = await getNotificationInbox(req.authUser.id, req.validatedQuery);
  const formatted = inbox.data.map(formatNotificationEvent);
  return res.status(200).json({
    message: messages.notification.fetchedSuccessfully,
    success: true,
    count: inbox.count,
    data: formatted,
    items: formatted,
    page: inbox.pagination.page,
    pageSize: inbox.pagination.limit,
    total: inbox.pagination.total,
    unreadCount: inbox.unreadCount,
    pagination: inbox.pagination,
  });
};

export const getUnreadCount = async (req, res) => {
  const count = await prisma.notification.count({ where: { userId: req.authUser.id, readAt: null } });
  return res.status(200).json({ unreadCount: count });
};

export const markNotificationRead = async (req, res, next) => {
  const where = { id: req.validatedParams.notificationId, userId: req.authUser.id };
  const notification = await prisma.notification.findFirst({ where, select: { id: true, readAt: true } });
  if (!notification) return next(new AppError(messages.notification.notExist, 404, "NOT_FOUND"));
  const readAt = notification.readAt ?? new Date();
  if (!notification.readAt) {
    await prisma.notification.updateMany({ where: { ...where, readAt: null }, data: { readAt } });
  }
  const unreadCount = await prisma.notification.count({ where: { userId: req.authUser.id, readAt: null } });
  return res.status(200).json({
    id: notification.id,
    readAt: readAt.toISOString(),
    unreadCount,
    message: messages.notification.read,
    success: true,
  });
};

export const markAllNotificationsRead = async (req, res) => {
  await prisma.notification.updateMany({ where: { userId: req.authUser.id, readAt: null }, data: { readAt: new Date() } });
  return res.status(200).json({
    unreadCount: 0,
    message: messages.notification.read,
    success: true,
  });
};

const normalizePushLocale = (value) => {
  if (value === "ar" || value === "en") return value;
  return undefined;
};

export const registerPushToken = async (req, res) => {
  const { token, platform, deviceId, locale, appVersionCode } = req.body;
  const resolvedDeviceId = (deviceId && String(deviceId).trim()) || req.authUser.activeDeviceId || null;
  const normalizedLocale = normalizePushLocale(locale);
  const normalizedAppVersionCode =
    Number.isInteger(appVersionCode) && appVersionCode >= 1 && appVersionCode <= 999999
      ? appVersionCode
      : undefined;
  const saved = await prisma.devicePushToken.upsert({
    where: { token },
    update: {
      userId: req.authUser.id,
      platform,
      deviceId: resolvedDeviceId,
      ...(normalizedLocale ? { locale: normalizedLocale } : {}),
      ...(normalizedAppVersionCode !== undefined ? { appVersionCode: normalizedAppVersionCode } : {}),
    },
    create: {
      userId: req.authUser.id,
      token,
      platform,
      deviceId: resolvedDeviceId,
      locale: normalizedLocale || "ar",
      ...(normalizedAppVersionCode !== undefined ? { appVersionCode: normalizedAppVersionCode } : {}),
    },
    select: { id: true, platform: true, locale: true, appVersionCode: true, updatedAt: true },
  });
  return res.status(200).json({
    id: saved.id,
    platform: saved.platform,
    locale: saved.locale ?? "ar",
    appVersionCode: saved.appVersionCode ?? null,
    registered: true,
    updatedAt: saved.updatedAt.toISOString(),
  });
};

export const unregisterPushToken = async (req, res) => {
  const { token } = req.body;
  const deleted = await prisma.devicePushToken.deleteMany({
    where: { token, userId: req.authUser.id },
  });
  return res.status(200).json({
    unregistered: true,
    removed: deleted.count,
  });
};

const fetchNotificationsAfterCursor = async (userId, cursor) => {
  const where = cursor
    ? {
        userId,
        OR: [
          { createdAt: { gt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { gt: cursor.id } },
        ],
      }
    : { userId };

  return prisma.notification.findMany({
    where,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 100,
  });
};

// Stream incremental per-notification SSE frames with Last-Event-ID replay and shared PostgreSQL leases.
export const streamNotifications = async (req, res) => {
  const userId = req.authUser.id;
  const lease = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(710326491::bigint)::text AS "lock"`;
    await transaction.notificationConnection.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    const [owned, total] = await Promise.all([
      transaction.notificationConnection.count({ where: { userId } }),
      transaction.notificationConnection.count(),
    ]);
    if (owned >= 2 || total >= 100) {
      res.setHeader("Retry-After", 60);
      throw new AppError(messages.error.rateLimited, 429, "RATE_LIMITED");
    }
    return transaction.notificationConnection.create({
      data: { userId, expiresAt: new Date(Date.now() + 60000) },
    });
  });

  const rawLastEventId = req.headers?.["last-event-id"] ?? req.query?.lastEventId ?? null;
  const lastEventId = typeof rawLastEventId === "string" && rawLastEventId.trim() ? rawLastEventId.trim() : null;

  let cursor = null;
  let replayRows = [];
  try {
    if (lastEventId) {
      const anchor = await prisma.notification.findFirst({
        where: { id: lastEventId, userId },
        select: { id: true, createdAt: true },
      });
      if (anchor) {
        cursor = anchor;
        replayRows = await fetchNotificationsAfterCursor(userId, cursor);
      } else {
        const latest = await prisma.notification.findFirst({
          where: { userId },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, createdAt: true },
        });
        cursor = latest;
      }
    } else {
      const latest = await prisma.notification.findFirst({
        where: { userId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, createdAt: true },
      });
      cursor = latest;
    }
  } catch (error) {
    await prisma.notificationConnection.deleteMany({ where: { id: lease.id } }).catch(() => {});
    throw error;
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  let closed = false;
  let timer;
  let idleTicks = 0;

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    prisma.notificationConnection.deleteMany({ where: { id: lease.id } }).catch(() => {});
    if (!res.writableEnded) res.end();
  };

  const writeNotificationFrame = (row) => {
    const payload = JSON.stringify(formatNotificationEvent(row));
    const ok = res.write(`id: ${row.id}\nevent: notification\ndata: ${payload}\n\n`);
    if (!ok) close();
    return ok;
  };

  const emitRows = (rows) => {
    for (const row of rows) {
      if (closed) return;
      cursor = { id: row.id, createdAt: row.createdAt };
      if (!writeNotificationFrame(row)) return;
    }
  };

  const poll = async () => {
    try {
      let authError;
      await isAuthenticated({ streamTicket: Boolean(req.streamAuthPayload) })(req, res, (error) => {
        authError = error;
      });
      if (authError || closed) return close();
      const renewed = await prisma.notificationConnection.updateMany({
        where: { id: lease.id, expiresAt: { gt: new Date() } },
        data: { expiresAt: new Date(Date.now() + 60000) },
      });
      if (!renewed.count) return close();

      const freshRows = await fetchNotificationsAfterCursor(userId, cursor);
      if (closed) return;
      if (freshRows.length > 0) {
        idleTicks = 0;
        emitRows(freshRows);
      } else {
        idleTicks += 1;
        if (idleTicks >= SSE_PING_EVERY_TICKS) {
          idleTicks = 0;
          if (!res.write(": ping\n\n")) return close();
        }
      }
      if (!closed) timer = setTimeout(poll, SSE_POLL_INTERVAL_MS);
    } catch {
      close();
    }
  };

  res.on("close", close);
  res.on("error", close);
  if (res.destroyed) return close();

  if (replayRows.length > 0) {
    emitRows(replayRows);
  } else if (!res.write(": connected\n\n")) {
    return close();
  }
  if (!closed) timer = setTimeout(poll, SSE_POLL_INTERVAL_MS);
};
