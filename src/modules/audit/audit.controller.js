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

const formatAuditItem = (item, byId, entityLabels, includeDetails = false) => {
  const createdAt = item.createdAt instanceof Date
    ? item.createdAt.toISOString()
    : (item.createdAt || new Date().toISOString());
  const entityType = item.entityType || "record";
  const entityId = item.entityId || "unknown";
  const entityLabel = entityLabels.get(`${entityType}:${entityId}`);
  const base = {
    id: item.id || "audit",
    actor: normalizeActor(item, byId),
    action: item.action,
    entityType,
    entityId,
    ...(entityLabel ? { entityLabel } : {}),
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

const fetchEntityLabelsMap = async (items) => {
  const labels = new Map();
  const collectIds = (type) => [
    ...new Set(items.filter((i) => i.entityType === type && i.entityId).map((i) => i.entityId)),
  ];

  const userIds = collectIds("user");
  const orderIds = collectIds("order");
  const appIds = collectIds("teacher_application");
  const trackIds = collectIds("study_track");
  const subjectIds = collectIds("subject");
  const deviceReqIds = collectIds("device_change_request");

  try {
    const [users, orders, apps, tracks, subjects, deviceReqs] = await Promise.all([
      userIds.length && prisma.user?.findMany
        ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, phone: true } })
        : [],
      orderIds.length && prisma.order?.findMany
        ? prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, referenceNumber: true, productName: true } })
        : [],
      appIds.length && prisma.teacherProfile?.findMany
        ? prisma.teacherProfile.findMany({ where: { id: { in: appIds } }, select: { id: true, user: { select: { name: true, phone: true } } } })
        : [],
      trackIds.length && prisma.studyTrack?.findMany
        ? prisma.studyTrack.findMany({ where: { id: { in: trackIds } }, select: { id: true, name: true } })
        : [],
      subjectIds.length && prisma.subject?.findMany
        ? prisma.subject.findMany({ where: { id: { in: subjectIds } }, select: { id: true, name: true } })
        : [],
      deviceReqIds.length && prisma.deviceChangeRequest?.findMany
        ? prisma.deviceChangeRequest.findMany({ where: { id: { in: deviceReqIds } }, select: { id: true, user: { select: { name: true, phone: true } } } })
        : [],
    ]);

    for (const u of users) labels.set(`user:${u.id}`, u.phone ? `${u.name} (${u.phone})` : u.name);
    for (const o of orders) labels.set(`order:${o.id}`, `${o.referenceNumber} — ${o.productName}`);
    for (const a of apps) if (a.user) labels.set(`teacher_application:${a.id}`, a.user.phone ? `${a.user.name} (${a.user.phone})` : a.user.name);
    for (const tr of tracks) labels.set(`study_track:${tr.id}`, tr.name);
    for (const s of subjects) labels.set(`subject:${s.id}`, s.name);
    for (const d of deviceReqs) if (d.user) labels.set(`device_change_request:${d.id}`, d.user.phone ? `${d.user.name} (${d.user.phone})` : d.user.name);
  } catch {
    // Gracefully skip label enrichment when running isolated DB-less unit tests.
  }

  return labels;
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
  const [byId, entityLabels] = await Promise.all([fetchActorsMap(items), fetchEntityLabelsMap(items)]);
  return res.status(200).json({
    items: items.map((item) => formatAuditItem(item, byId, entityLabels, false)),
    page,
    pageSize,
    total,
  });
};

export const getAuditLog = async (req, res, next) => {
  const item = await prisma.auditLog.findUnique({ where: { id: req.validatedParams.auditId } });
  if (!item) return next(new AppError(messages.error.invalidRequest, 404, "NOT_FOUND"));
  const [byId, entityLabels] = await Promise.all([fetchActorsMap([item]), fetchEntityLabelsMap([item])]);
  return res.status(200).json(formatAuditItem(item, byId, entityLabels, true));
};
