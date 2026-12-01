import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";

const withActors = async (items) => {
  const ids = [...new Set(items.map((item) => item.actorId).filter(Boolean))];
  if (!ids.length) return items;
  const actors = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, roles: true } });
  const byId = new Map(actors.map(({ roles, ...actor }) => [actor.id, { ...actor, role: roles }]));
  return items.map((item) => ({ ...item, actor: byId.get(item.actorId) ?? null }));
};

export const getAuditLogs = async (req, res) => {
  const { page, pageSize, actorId, action, entityId, entityType, from, to } = req.validatedQuery;
  const where = { ...(actorId && { actorId }), ...(action && { action }), ...(entityId && { entityId }), ...(entityType && { entityType }), ...((from || to) && { createdAt: { ...(from && { gte: from }), ...(to && { lte: to }) } }) };
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.auditLog.count({ where }),
  ]);
  return res.status(200).json({ items: await withActors(items), page, pageSize, total });
};

export const getAuditLog = async (req, res, next) => {
  const item = await prisma.auditLog.findUnique({ where: { id: req.validatedParams.auditId } });
  if (!item) return next(new AppError(messages.error.invalidRequest, 404));
  const [result] = await withActors([item]);
  return res.status(200).json(result);
};
