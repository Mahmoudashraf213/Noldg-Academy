import { createHash } from "crypto";
import { prisma } from "../../db/index.js";
import { AppError } from "../utils/appError.js";
import { messages } from "../utils/constant/messages.js";

// Keep counters in PostgreSQL so limits apply across application instances.
export const rateLimit = ({ scope, limit, windowMs, key = (req) => req.ip || req.socket.remoteAddress }) => {
  return async (req, res, next) => {
    const now = Date.now();
    const window = Math.floor(now / windowMs);
    const digest = createHash("sha256").update(`${scope}:${window}:${key(req)}`).digest("hex");
    const counter = await prisma.securityRateLimit.upsert({
      where: { key: digest },
      create: { key: digest, expiresAt: new Date((window + 1) * windowMs) },
      update: { count: { increment: 1 } },
    });
    if (counter.count > limit) {
      res.setHeader("Retry-After", Math.max(1, Math.ceil(((window + 1) * windowMs - now) / 1000)));
      return next(new AppError(messages.error.rateLimited, 429));
    }
    next();
  };
};

import { normalizePhone } from "../utils/phone.js";

export const loginAccountKey = (req) => {
  const raw = req.body.phone || req.body.name || "";
  return normalizePhone(raw) || String(raw).trim().toLowerCase();
};

// Lightweight in-memory burst guard for global read traffic (avoids writing to Postgres on every GET).
const memoryBuckets = new Map();

export const memoryRateLimit = ({ scope, limit, windowMs, key = (req) => req.ip || req.socket.remoteAddress }) => {
  return (req, res, next) => {
    const now = Date.now();
    const windowId = Math.floor(now / windowMs);
    const bucketKey = `${scope}:${windowId}:${key(req)}`;
    if (memoryBuckets.size > 5000) {
      for (const [k, entry] of memoryBuckets) {
        if (entry.expiresAt <= now) memoryBuckets.delete(k);
      }
    }
    const existing = memoryBuckets.get(bucketKey);
    const count = (existing && existing.expiresAt > now ? existing.count : 0) + 1;
    const expiresAt = (windowId + 1) * windowMs;
    memoryBuckets.set(bucketKey, { count, expiresAt });
    if (count > limit) {
      res.setHeader("Retry-After", Math.max(1, Math.ceil((expiresAt - now) / 1000)));
      return next(new AppError(messages.error.rateLimited, 429));
    }
    return next();
  };
};
