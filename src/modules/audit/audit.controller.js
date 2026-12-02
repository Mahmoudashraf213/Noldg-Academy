import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { cairoDateBounds, isCairoDateString } from "../../utils/cairo-date.js";

const resolveAuditRange = (from, to) => {
  if (!from && !to) return undefined;
  const filter = {};
  if (from) {
    filter.gte = isCairoDateString(from) ? cairoDateBounds(from).startUtc : new Date(from);
  }
  if (to) {
    if (isCairoDateString(to)) {
      filter.lt = cairoDateBounds(to).endUtc;
    } else {
      filter.lte = new Date(to);
    }
  }
  return filter;
};

const normalizeActor = (item, byId) => {
  const found = item.actorId ? byId.get(item.actorId) : null;
  if (found) return found;
  return {
    id: item.actorId || "system",
    name: item.actorId ? "System / Archived user" : "System",
    role: "super_admin",
  };
};

const normalizeDetails = (raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { before: null, after: raw ?? null };
  }
  const hasBefore = Object.prototype.hasOwnProperty.call(raw, "before");
  const hasAfter = Object.prototype.hasOwnProperty.call(raw, "after");
  if (hasBefore || hasAfter) {
    return {
      before: raw.before ?? null,
      after: raw.after ?? null,
    };
  }
  if (Object.prototype.hasOwnProperty.call(raw, "from") && Object.prototype.hasOwnProperty.call(raw, "to")) {
    const { from, to, ...rest } = raw;
    return {
      before: { status: from },
      after: { status: to, ...rest },
    };
  }
  return {
    before: null,
    after: Object.keys(raw).length > 0 ? raw : null,
  };
};

const formatAuditItem = (item, byId, includeDetails = false) => {
  const createdAt = item.createdAt instanceof Date
    ? item.createdAt.toISOString()
    : (item.createdAt || new Date().toISOString());
  const base = {
    id: item.id || "audit",
    actor: normalizeActor(item, byId),
    action: item.action,
    entityType: item.entityType || "record",
    entityId: item.entityId || "unknown",
    createdAt,
  };
  if (includeDetails) {
    return { ...base, details: normalizeDetails(item.details) };
  }
  return base;
};

const fetchActorsMap = async (items) => {
  const ids = [...new Set(items.map((item) => item.actorId).filter(Boolean))];
  if (!ids.length) return new Map();
  const actors = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, roles: true },
  });
  return new Map(actors.map(({ roles, ...actor }) => [actor.id, { ...actor, role: roles }]));
};

export const getAuditLogs = async (req, res) => {
  const { page, pageSize, actorId, action, entityId, entityType, from, to } = req.validatedQuery;
  const createdAt = resolveAuditRange(from, to);
  const where = {
    ...(actorId && { actorId }),
    ...(action && { action }),
    ...(entityId && { entityId }),
    ...(entityType && { entityType }),
    ...(createdAt && { createdAt }),
  };
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.auditLog.count({ where }),
  ]);
  const byId = await fetchActorsMap(items);
  return res.status(200).json({
    items: items.map((item) => formatAuditItem(item, byId, false)),
    page,
    pageSize,
    total,
  });
};

export const getAuditLog = async (req, res, next) => {
  const item = await prisma.auditLog.findUnique({ where: { id: req.validatedParams.auditId } });
  if (!item) return next(new AppError(messages.error.invalidRequest, 404, "NOT_FOUND"));
  const byId = await fetchActorsMap([item]);
  return res.status(200).json(formatAuditItem(item, byId, true));
};
