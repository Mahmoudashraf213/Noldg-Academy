import { createHmac, randomBytes, randomInt, timingSafeEqual } from "crypto";
import bcrypt from "bcrypt";
import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { deviceStatuses, roles, userStatuses } from "../../utils/constant/enum.js";
import { normalizePhone } from "../../utils/phone.js";
import { assertWhatsAppResetConfigured, normalizeWhatsAppPhone } from "../../utils/whatsapp.js";
import { deliverPasswordResetCode, encryptResetCode } from "./password-reset.utils.js";

const resetRoles = [roles.STUDENT, roles.TEACHER, roles.ADMIN];
const hashCode = (userId, challengeId, code) =>
  createHmac("sha256", process.env.PASSWORD_RESET_SECRET).update(`${userId}:${challengeId}:${code}`).digest("hex");
const resetResponse = (res) => res.status(200).json({ message: messages.auth.resetRequested, success: true });

// Request a 6-digit WhatsApp OTP for password recovery using the account's registered phone number.
export const forgotPassword = async (req, res) => {
  assertWhatsAppResetConfigured();
  const phone = normalizePhone(req.body.phone);
  await prisma.$transaction(async (transaction) => {
    const users = await transaction.$queryRaw`SELECT "id", clock_timestamp() AS "now" FROM "users" WHERE "phone" = ${phone} FOR UPDATE`;
    if (!users.length) return null;
    const user = await transaction.user.findFirst({ where: { id: users[0].id, status: userStatuses.ACTIVE, roles: { in: resetRoles } } });
    if (!user) return null;
    if (!normalizeWhatsAppPhone(user.phone)) return null;
    const existing = await transaction.passwordReset.findUnique({ where: { userId: user.id } });
    const now = users[0].now;
    if (existing && now.getTime() - existing.lastSentAt.getTime() < 60000) return null;
    const code = String(randomInt(100000, 1000000));
    const challengeId = randomBytes(16).toString("hex");
    const data = {
      challengeId,
      codeHash: hashCode(user.id, challengeId, code),
      encryptedCode: encryptResetCode(code),
      deliveryAttempts: 0,
      nextDeliveryAt: now,
      phone: user.phone,
      deliveryChannel: "whatsapp",
      sessionVersion: user.sessionVersion,
      attempts: 0,
      delivered: false,
      expiresAt: new Date(now.getTime() + 300000),
      lastSentAt: now,
    };
    await transaction.passwordReset.upsert({ where: { userId: user.id }, create: { userId: user.id, ...data }, update: data });
    return null;
  });
  // On Vercel serverless, persistent interval workers do not run; trigger delivery immediately without failing the response.
  if (process.env.VERCEL) {
    await deliverPasswordResetCode().catch(() => {});
  }
  return resetResponse(res);
};

// Verify the WhatsApp recovery OTP, reset the password, and revoke all active sessions & refresh tokens.
export const resetPassword = async (req, res, next) => {
  assertWhatsAppResetConfigured();
  const phone = normalizePhone(req.body.phone);
  const password = await bcrypt.hash(req.body.password, 10);
  const result = await prisma.$transaction(async (transaction) => {
    const users = await transaction.$queryRaw`SELECT "id", clock_timestamp() AS "now" FROM "users" WHERE "phone" = ${phone} FOR UPDATE`;
    if (!users.length) return { status: "invalid" };
    const user = await transaction.user.findFirst({ where: { id: users[0].id, status: userStatuses.ACTIVE, roles: { in: resetRoles } } });
    if (!user) return { status: "invalid" };
    const challenge = await transaction.passwordReset.findUnique({ where: { userId: user.id } });
    if (!challenge || !challenge.delivered || challenge.phone !== user.phone || challenge.sessionVersion !== user.sessionVersion) {
      return { status: "invalid" };
    }
    if (challenge.expiresAt <= users[0].now) return { status: "expired" };
    if (challenge.attempts >= 5) return { status: "limited" };
    const candidate = hashCode(user.id, challenge.challengeId, req.body.code);
    if (!timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(challenge.codeHash, "hex"))) {
      await transaction.passwordReset.update({ where: { userId: user.id }, data: { attempts: { increment: 1 } } });
      return { status: "invalid", remainingAttempts: Math.max(0, 4 - challenge.attempts) };
    }
    const now = new Date();
    await transaction.user.update({ where: { id: user.id }, data: { password, sessionVersion: { increment: 1 }, activeDeviceId: null, activeSessionExpiresAt: null } });
    await transaction.device.updateMany({ where: { userId: user.id, status: deviceStatuses.ACTIVE }, data: { status: deviceStatuses.INACTIVE } });
    await transaction.playbackSession.updateMany({ where: { studentId: user.id, status: "active" }, data: { status: "closed", closedAt: now } });
    if (transaction.refreshToken) {
      await transaction.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } });
    }
    await transaction.passwordReset.delete({ where: { userId: user.id } });
    return { status: "ok" };
  });
  if (result.status !== "ok") {
    const map = { invalid: ["OTP_INVALID", 400], expired: ["OTP_EXPIRED", 400], limited: ["OTP_RATE_LIMITED", 429] };
    const [code, statusCode] = map[result.status] || ["OTP_INVALID", 400];
    return next(new AppError(messages.auth.resetInvalid, statusCode, code, result.remainingAttempts !== undefined ? { remainingAttempts: result.remainingAttempts } : undefined));
  }
  return res.status(200).json({ message: messages.auth.passwordReset, success: true });
};
