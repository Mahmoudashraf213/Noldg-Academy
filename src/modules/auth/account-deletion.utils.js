import bcrypt from "bcrypt";
import { randomBytes } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../../db/index.js";
import { deviceStatuses, roles, userStatuses } from "../../utils/constant/enum.js";
import { queueMediaCleanup } from "../../utils/media-cleanup.js";
import { generateToken, verifyToken } from "../../utils/token.js";

export const ACCOUNT_DELETION_GRACE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const DELETION_DECISION_TOKEN_TYPE = "account_deletion_decision";
const DELETION_DECISION_TOKEN_TTL = "15m";

export const computeDeletionSchedule = (now = new Date()) => ({
  deletionRequestedAt: now,
  deletionScheduledFor: new Date(now.getTime() + ACCOUNT_DELETION_GRACE_DAYS * DAY_MS),
});

export const computeGraceDaysRemaining = (deletionScheduledFor, now = new Date()) => {
  if (!deletionScheduledFor) return 0;
  const remainingMs = new Date(deletionScheduledFor).getTime() - now.getTime();
  if (remainingMs <= 0) return 0;
  return Math.max(1, Math.ceil(remainingMs / DAY_MS));
};

export const isDeletionExpired = (user, now = new Date()) =>
  Boolean(
    user &&
      user.status === userStatuses.PENDING_DELETION &&
      user.deletionScheduledFor &&
      new Date(user.deletionScheduledFor).getTime() <= now.getTime()
  );

export const createDeletionDecisionToken = (user) =>
  generateToken({
    payload: {
      _id: user.id,
      sessionVersion: user.sessionVersion,
      tokenType: DELETION_DECISION_TOKEN_TYPE,
    },
    expiresIn: DELETION_DECISION_TOKEN_TTL,
  });

export const verifyDeletionDecisionToken = (rawToken) => {
  if (typeof rawToken !== "string" || !rawToken.trim()) return null;
  const payload = verifyToken(rawToken.trim());
  if (!payload || payload.message) return null;
  if (payload.tokenType !== DELETION_DECISION_TOKEN_TYPE) return null;
  if (!payload._id || typeof payload.sessionVersion !== "number") return null;
  return payload;
};

// Permanently anonymize a user account while preserving financial ledger referential integrity.
export const finalizePermanentAccountDeletion = async (
  userId,
  { actorId = userId, trigger = "user_immediate", now = new Date() } = {}
) => {
  const replacementPasswordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 10);

  return prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
    const user = await transaction.user.findUnique({
      where: { id: userId },
      include: { teacherProfile: { select: { id: true, profileImage: true } } },
    });

    if (!user || user.status === userStatuses.DELETED || user.roles === roles.SUPER_ADMIN) {
      return { finalized: false, userId };
    }

    const anonymizedPhone = `deleted_${user.id}`;
    await transaction.user.update({
      where: { id: user.id },
      data: {
        name: "Deleted User",
        phone: anonymizedPhone,
        parentPhone: null,
        profileImage: Prisma.DbNull,
        password: replacementPasswordHash,
        status: userStatuses.DELETED,
        isVerified: false,
        suspensionReason: null,
        deletionRequestedAt: null,
        deletionScheduledFor: null,
        sessionVersion: { increment: 1 },
        activeDeviceId: null,
        activeSessionExpiresAt: null,
      },
    });
    if (user.profileImage?.publicId) {
      await queueMediaCleanup(user.profileImage, "image", false, transaction);
    }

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
    await transaction.notification?.deleteMany?.({ where: { userId: user.id } });
    await transaction.playbackSession?.updateMany?.({
      where: { studentId: user.id, status: "active" },
      data: { status: "closed", closedAt: now },
    });

    if (user.teacherProfile?.id) {
      await transaction.teacherProfile?.update?.({
        where: { id: user.teacherProfile.id },
        data: {
          bio: "",
          profileImage: Prisma.DbNull,
          rejectionReason: null,
          approvalStatus: "rejected",
        },
      });
      if (user.teacherProfile.profileImage?.publicId) {
        await queueMediaCleanup(user.teacherProfile.profileImage, "image", false, transaction);
      }
    }

    await transaction.auditLog?.create?.({
      data: {
        actorId: actorId || user.id,
        action: "account_deleted",
        entityType: "user",
        entityId: user.id,
        details: { role: user.roles, trigger, deletedAt: now.toISOString() },
      },
    });

    return { finalized: true, userId: user.id };
  });
};

// On-demand enforcement so an expired pending-deletion account is erased and frees its phone number immediately.
export const purgeExpiredPendingDeletionIfNeeded = async (user, now = new Date()) => {
  if (!isDeletionExpired(user, now)) return false;
  const result = await finalizePermanentAccountDeletion(user.id, {
    actorId: user.id,
    trigger: "grace_period_expired",
    now,
  });
  return Boolean(result.finalized);
};

// Scheduled sweep for expired pending-deletion accounts (called by /api/jobs/security & local security-cleanup).
export const purgeExpiredPendingDeletions = async (now = new Date(), limit = 50) => {
  if (typeof prisma?.user?.findMany !== "function") return 0;
  const expiredUsers = await prisma.user.findMany({
    where: {
      status: userStatuses.PENDING_DELETION,
      deletionScheduledFor: { lte: now },
    },
    select: { id: true, status: true, deletionScheduledFor: true },
    take: limit,
  });

  let purged = 0;
  for (const entry of expiredUsers) {
    if (!isDeletionExpired(entry, now)) continue;
    const result = await finalizePermanentAccountDeletion(entry.id, {
      actorId: entry.id,
      trigger: "grace_period_expired",
      now,
    });
    if (result.finalized) purged += 1;
  }
  return purged;
};
