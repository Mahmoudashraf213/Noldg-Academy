import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt } from "crypto";
import axios from "axios";
import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";

const otpSecret = () => {
  const secret = process.env.PASSWORD_RESET_SECRET;
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) throw new AppError(messages.error.internal, 503);
  return secret;
};
const encryptionKey = () => createHash("sha256").update(`email-otp:${otpSecret()}`).digest();
export const hashEmailOtp = (userId, challengeId, code) => createHmac("sha256", otpSecret()).update(`${userId}:${challengeId}:${code}`).digest("hex");

export const createEmailOtp = async (user, transaction, now = new Date()) => {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) throw new AppError(messages.error.internal, 503);
  const code = String(randomInt(100000, 1000000));
  const challengeId = randomBytes(16).toString("hex");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
  const encryptedCode = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  const data = { email: user.email, challengeId, codeHash: hashEmailOtp(user.id, challengeId, code), encryptedCode, attempts: 0, deliveryAttempts: 0, delivered: false, expiresAt: new Date(now.getTime() + 300000), lastSentAt: now, nextDeliveryAt: now };
  return transaction.emailOtp.upsert({ where: { userId: user.id }, create: { userId: user.id, ...data }, update: data });
};

export const requireEmailReverification = async (user, transaction) => {
  await createEmailOtp(user, transaction);
  await transaction.device.updateMany({ where: { userId: user.id, status: "active" }, data: { status: "inactive" } });
  await transaction.playbackSession.updateMany({ where: { studentId: user.id, status: "active" }, data: { status: "closed", closedAt: new Date() } });
  await transaction.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
  await transaction.passwordReset.deleteMany({ where: { userId: user.id } });
};

export const deliverEmailOtp = async () => {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) return false;
  let challenge;
  try {
    await prisma.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw`SELECT "userId" FROM "email_otps" WHERE "delivered" = false AND "encryptedCode" IS NOT NULL AND "deliveryAttempts" < 3 AND "expiresAt" > NOW() AND "nextDeliveryAt" <= NOW() ORDER BY "lastSentAt" LIMIT 1 FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return;
      challenge = await transaction.emailOtp.findUnique({ where: { userId: rows[0].userId } });
      const user = await transaction.user.findUnique({ where: { id: challenge.userId }, select: { email: true, isVerified: true } });
      if (!user || user.isVerified || user.email !== challenge.email) {
        await transaction.emailOtp.delete({ where: { userId: challenge.userId } });
        return;
      }
      const payload = Buffer.from(challenge.encryptedCode, "base64");
      const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), payload.subarray(0, 12));
      decipher.setAuthTag(payload.subarray(12, 28));
      const code = Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString("utf8");
      await axios.post("https://api.resend.com/emails", { from: process.env.EMAIL_FROM, to: [user.email], subject: "Noldg Academy verification code", html: `<p>Your verification code is <strong>${code}</strong>. It expires in 5 minutes.</p>` }, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, timeout: 10000 });
      await transaction.emailOtp.update({ where: { userId: challenge.userId }, data: { delivered: true, encryptedCode: null } });
    });
  } catch (error) {
    if (challenge) await prisma.emailOtp.updateMany({ where: { userId: challenge.userId, challengeId: challenge.challengeId, delivered: false }, data: { deliveryAttempts: { increment: 1 }, nextDeliveryAt: new Date(Date.now() + 60000) } }).catch(() => {});
    console.error(messages.error.internal, "email verification delivery failed");
    return false;
  }
  return Boolean(challenge);
};

export const startEmailOtpDelivery = () => {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await deliverEmailOtp(); } finally { running = false; }
  };
  run();
  const timer = setInterval(run, 5000);
  timer.unref();
};
