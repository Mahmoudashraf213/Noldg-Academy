import { Prisma } from "@prisma/client";
import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { orderStatuses, roles, teacherApprovalStatuses, userStatuses } from "../../utils/constant/enum.js";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";

const assertRatingTeacher = async (teacherId, transaction) => {
  const profile = await transaction.teacherProfile.findFirst({
    where: {
      userId: teacherId,
      approvalStatus: teacherApprovalStatuses.APPROVED,
      user: { is: { roles: roles.TEACHER, status: userStatuses.ACTIVE } },
    },
    select: { id: true },
  });
  if (!profile) throw new AppError(messages.teacher.profileNotFound, 404);
};

// An approved purchase qualifies the student; a complimentary entitlement does not.
export const saveRating = async (req, res) => {
  const { teacherId } = req.validatedParams;
  const studentId = req.authUser.id;
  const result = await prisma.$transaction(async (transaction) => {
    await assertRatingTeacher(teacherId, transaction);
    const purchase = await transaction.order.findFirst({
      where: { studentId, teacherId, status: orderStatuses.APPROVED },
      select: { id: true },
    });
    if (!purchase) throw new AppError(messages.rating.purchaseRequired, 403, "RATING_NOT_ALLOWED");
    const existing = await transaction.teacherRating.findUnique({ where: { studentId_teacherId: { studentId, teacherId } } });
    const stars = req.body.stars;
    const comment = "";
    let saved;
    if (existing && existing.stars === stars && existing.comment === comment) {
      saved = { id: existing.id, studentId: existing.studentId, teacherId: existing.teacherId, stars: existing.stars, createdAt: existing.createdAt, updatedAt: existing.updatedAt };
    } else {
      saved = await transaction.teacherRating.upsert({
        where: { studentId_teacherId: { studentId, teacherId } },
        create: { studentId, teacherId, stars, comment },
        update: { stars, comment },
        select: { id: true, studentId: true, teacherId: true, stars: true, createdAt: true, updatedAt: true },
      });
      await fanoutNotification({
        userIds: [teacherId], managerRoles: notificationManagers,
        type: existing ? "teacher_rating_updated" : "teacher_rated",
        title: existing ? "Teacher rating updated" : "New teacher rating",
        body: `${stars}/5`,
        entityId: teacherId, eventKey: `teacher_rating:${saved.id}:${saved.updatedAt.toISOString()}`,
      }, transaction);
    }
    const aggregate = await transaction.teacherRating.aggregate({
      where: { teacherId },
      _avg: { stars: true },
      _count: { _all: true },
    });
    const ratingCount = aggregate._count._all;
    const ratingAverage = ratingCount >= 3 ? Number((aggregate._avg.stars ?? 0).toFixed(2)) : null;
    return { saved, ratingAverage, ratingCount };
  }, { maxWait: 15000, timeout: 60000 });
  return res.status(200).json({
    message: messages.rating.updated,
    success: true,
    data: result.saved,
    summary: {
      ratingAverage: result.ratingAverage,
      ratingCount: result.ratingCount,
      averageStars: result.ratingAverage,
      totalRatings: result.ratingCount,
    },
  });
};

// Public reviews expose the student's name without contact or session details.
export const getTeacherRatings = async (req, res) => {
  const { teacherId } = req.validatedParams;
  const { page, limit } = req.validatedQuery;
  const result = await prisma.$transaction(async (transaction) => {
    await assertRatingTeacher(teacherId, transaction);
    const where = { teacherId };
    const [ratings, summary] = await Promise.all([
      transaction.teacherRating.findMany({
        where,
        select: { id: true, stars: true, createdAt: true, updatedAt: true, student: { select: { name: true } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      transaction.teacherRating.aggregate({ where, _avg: { stars: true }, _count: { _all: true } }),
    ]);
    const total = summary._count._all;
    return { ratings, total, averageStars: total >= 3 ? Number((summary._avg.stars ?? 0).toFixed(2)) : null };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 15000, timeout: 60000 });
  return res.status(200).json({
    message: messages.rating.fetchedSuccessfully,
    success: true,
    count: result.total,
    data: result.ratings,
    summary: { averageStars: result.averageStars, totalRatings: result.total },
    pagination: { page, limit, total: result.total, pages: Math.ceil(result.total / limit) },
  });
};

export const getMyTeacherRating = async (req, res) => {
  const teacherId = req.validatedParams.teacherId;
  const studentId = req.authUser.id;
  const [purchase, rating] = await Promise.all([
    prisma.order.findFirst({ where: { studentId, teacherId, status: orderStatuses.APPROVED }, select: { id: true } }),
    prisma.teacherRating.findUnique({ where: { studentId_teacherId: { studentId, teacherId } }, select: { id: true, stars: true, createdAt: true, updatedAt: true } }),
  ]);
  return res.status(200).json({ message: messages.rating.fetchedSuccessfully, success: true, data: { canRate: Boolean(purchase), myRating: rating } });
};
