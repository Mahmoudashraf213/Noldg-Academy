import { prisma } from "../../../db/index.js";

export const getAuditLogs = async (req, res) => {
  const { page, pageSize, actorId, action } = req.validatedQuery;
  const where = { ...(actorId && { actorId }), ...(action && { action }) };
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.auditLog.count({ where }),
  ]);
  return res.status(200).json({ items, page, pageSize, total });
};
