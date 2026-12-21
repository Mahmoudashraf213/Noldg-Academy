import { ProductAccess, prisma } from "../../../db/index.js";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { entitlementSources, productTypes, roles, teacherApprovalStatuses, userStatuses } from "../../utils/constant/enum.js";

// Grant one lesson or package without creating an order, payment, or commission.
export const createGrant = async (req, res) => {
  const { studentId, productId, reason } = req.body;
  const entitlement = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${productId} FOR UPDATE`;
    const student = await transaction.user.findFirst({
      where: { id: studentId, roles: roles.STUDENT, status: userStatuses.ACTIVE },
      select: { id: true, trackId: true },
    });
    if (!student) {
      throw new AppError(messages.order.studentNotActive, 409);
    }

    const product = await transaction.product.findFirst({
      where: { id: productId, isActive: true },
      select: { id: true, name: true, type: true, course: { select: { teacherId: true, trackId: true, teacher: { select: { status: true, teacherProfile: { select: { approvalStatus: true } } } } } } },
    });
    if (!product) {
      throw new AppError(messages.product.notFound, 404);
    }
    if (req.authUser.roles === roles.TEACHER && (product.type !== productTypes.LESSON || product.course.teacherId !== req.authUser.id || product.course.teacher.status !== userStatuses.ACTIVE || product.course.teacher.teacherProfile?.approvalStatus !== teacherApprovalStatuses.APPROVED || student.trackId !== product.course.trackId)) {
      throw new AppError(messages.user.unauthorized, 403);
    }

    const access = await transaction.productAccess.findUnique({
      where: { studentId_productId: { studentId, productId } },
      select: { id: true },
    });
    if (access) {
      throw new AppError(messages.entitlement.alreadyGranted, 409);
    }

    const grant = await transaction.productAccess.create({
      data: {
        studentId,
        productId,
        source: entitlementSources.COMPLIMENTARY,
        confirmedBy: req.authUser.id,
        reason,
      },
    });
    await transaction.auditLog.create({ data: { actorId: req.authUser.id, action: "access_granted", entityId: grant.id, details: { studentId, productId, reason } } });
    await fanoutNotification({
      userIds: [studentId, product.course.teacherId], managerRoles: notificationManagers,
      type: "access_granted", title: "Complimentary access granted", body: product.name,
      entityId: grant.id, eventKey: `access_granted:${grant.id}`,
    }, transaction);
    return grant;
  });

  return res.status(201).json({
    message: messages.entitlement.granted,
    success: true,
    data: entitlement,
  });
};

// Revoke an administration complimentary grant only (super admin cannot delete teacher-issued grants or paid orders).
export const revokeAdminGrant = async (req, res) => {
  const { grantId } = req.validatedParams;
  await prisma.$transaction(async (transaction) => {
    const existing = await transaction.productAccess.findUnique({
      where: { id: grantId },
      select: {
        id: true,
        studentId: true,
        productId: true,
        source: true,
        product: { select: { name: true } },
      },
    });
    if (!existing) {
      throw new AppError(messages.teacher.grantNotFound, 404, "GRANT_NOT_FOUND");
    }
    if (existing.source !== entitlementSources.COMPLIMENTARY) {
      throw new AppError(messages.entitlement.revokeForbidden, 403, "GRANT_REVOKE_FORBIDDEN");
    }
    await transaction.productAccess.delete({ where: { id: existing.id } });
    await transaction.auditLog.create({
      data: {
        actorId: req.authUser.id,
        action: "admin_grant_revoked",
        entityType: "product_access",
        entityId: existing.id,
        details: { studentId: existing.studentId, productId: existing.productId, source: existing.source },
      },
    });
    await fanoutNotification({
      userIds: [existing.studentId],
      managerRoles: notificationManagers,
      type: "access_revoked",
      title: "Complimentary access revoked",
      body: existing.product.name,
      entityId: existing.id,
      eventKey: `access_revoked:${existing.id}`,
    }, transaction);
  });

  return res.status(200).json({
    message: messages.entitlement.revoked,
    success: true,
    data: { id: grantId },
  });
};

// List paid and complimentary access while keeping students scoped to their own records.
export const getEntitlements = async (req, res) => {
  const { page, limit, source, studentId, productId } = req.validatedQuery;
  const where = {
    ...(source && { source }),
    ...(req.authUser.roles === roles.STUDENT
      ? { studentId: req.authUser.id }
      : { ...(studentId && { studentId }), ...(productId && { productId }) }),
  };
  const [entitlements, total] = await Promise.all([
    ProductAccess.findMany({
      where,
      include: {
        student: { select: { id: true, name: true, phone: true } },
        product: { select: { id: true, courseId: true, lessonId: true, type: true, name: true, isActive: true } },
        confirmer: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    ProductAccess.count({ where }),
  ]);

  return res.status(200).json({
    message: messages.entitlement.fetchedSuccessfully,
    success: true,
    count: total,
    data: entitlements,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};
