import { timingSafeEqual } from "crypto";
import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { createEmailOtp, hashEmailOtp } from "./email-otp.utils.js";

export const verifyEmail = async (req, res, next) => {
  const email = req.body.email.trim().toLowerCase();
  const result = await prisma.$transaction(async (transaction) => {
    const rows = await transaction.$queryRaw`SELECT "id", clock_timestamp() AS "now" FROM "users" WHERE "email" = ${email} FOR UPDATE`;
    if (!rows.length) return "invalid";
    const user = await transaction.user.findUnique({ where: { id: rows[0].id } });
    const challenge = await transaction.emailOtp.findUnique({ where: { userId: rows[0].id } });
    if (!user || user.isVerified || !challenge || challenge.email !== user.email || !challenge.delivered) return "invalid";
    if (challenge.expiresAt <= rows[0].now) return "expired";
    if (challenge.attempts >= 5) return "limited";
    const candidate = hashEmailOtp(user.id, challenge.challengeId, req.body.code);
    if (!timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(challenge.codeHash, "hex"))) {
      await transaction.emailOtp.update({ where: { userId: user.id }, data: { attempts: { increment: 1 } } });
      return "invalid";
    }
    await transaction.user.update({ where: { id: user.id }, data: { isVerified: true } });
    await transaction.emailOtp.delete({ where: { userId: user.id } });
    return "verified";
  });
  if (result !== "verified") {
    const codes = { invalid: "OTP_INVALID", expired: "OTP_EXPIRED", limited: "OTP_RATE_LIMITED" };
    return next(new AppError(messages.auth.invalidToken, result === "limited" ? 429 : 400, codes[result]));
  }
  return res.status(200).json({ success: true });
};

export const resendEmailOtp = async (req, res) => {
  const email = req.body.email.trim().toLowerCase();
  await prisma.$transaction(async (transaction) => {
    const rows = await transaction.$queryRaw`SELECT "id", clock_timestamp() AS "now" FROM "users" WHERE "email" = ${email} FOR UPDATE`;
    if (!rows.length) return;
    const user = await transaction.user.findUnique({ where: { id: rows[0].id } });
    if (!user || user.isVerified || user.status !== "active") return;
    const current = await transaction.emailOtp.findUnique({ where: { userId: user.id } });
    if (current && rows[0].now.getTime() - current.lastSentAt.getTime() < 60000) return;
    await createEmailOtp(user, transaction, rows[0].now);
  });
  return res.status(200).json({ success: true });
};
