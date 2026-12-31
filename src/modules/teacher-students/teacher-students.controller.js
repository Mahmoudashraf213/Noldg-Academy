import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import {
  assessmentTypes,
  entitlementSources,
  lessonStatuses,
  orderStatuses,
  productTypes,
  roles,
  teacherApprovalStatuses,
  userStatuses,
} from "../../utils/constant/enum.js";
import { fanoutNotification, notificationManagers } from "../notification/notification.utils.js";
import { optimizeCloudinaryImageUrl } from "../../utils/cloud.js";

const ACTIVE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const resolveStudentAvatarUrl = (student) => {
  const raw = student?.profileImage?.url || null;
  return raw ? optimizeCloudinaryImageUrl(raw) : undefined;
};

const formatCourseTitle = (course) => {
  const subjectName = course?.subject?.name || "Course";
  const trackName = course?.track?.name || "";
  return trackName ? `${subjectName} — ${trackName}` : subjectName;
};

const assertApprovedTeacher = async (teacherId, transaction = prisma) => {
  const profile = await transaction.teacherProfile.findFirst({
    where: {
      userId: teacherId,
      approvalStatus: teacherApprovalStatuses.APPROVED,
      user: { is: { roles: roles.TEACHER, status: userStatuses.ACTIVE } },
    },
    select: { id: true },
  });
  if (!profile) {
    throw new AppError(messages.teacher.approvalRequired, 403, "FORBIDDEN");
  }
};

const maxDate = (dates) => {
  let latest = null;
  for (const value of dates) {
    if (!value) continue;
    const d = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(d.getTime()) && (!latest || d.getTime() > latest.getTime())) {
      latest = d;
    }
  }
  return latest;
};

const toActivity = (lastActivityAt, now) => {
  if (!lastActivityAt) return "inactive";
  return now.getTime() - lastActivityAt.getTime() <= ACTIVE_WINDOW_MS ? "active" : "inactive";
};

const mapPurchaseStatus = (status) => {
  if (status === orderStatuses.PENDING_PAYMENT) return "awaiting_payment";
  if (status === orderStatuses.PENDING_REVIEW) return "pending_review";
  if (status === orderStatuses.APPROVED) return "completed";
  if (status === orderStatuses.REJECTED) return "rejected";
  return "cancelled";
};

const formatAssessmentScore = (attempt) => {
  const total = Number(attempt.totalPoints);
  const score = Math.max(0, Number(attempt.score ?? attempt.autoScore ?? 0));
  const percentage = total > 0 ? Number(Math.min(100, Math.max(0, (score / total) * 100)).toFixed(2)) : 0;
  return {
    assessmentId: attempt.assessmentId,
    title: attempt.assessment.title,
    score,
    total,
    percentage,
    submittedAt: attempt.submittedAt.toISOString(),
  };
};

// List students enrolled with or ordering from the authenticated teacher — strictly without contact PII.
export const listTeacherStudents = async (req, res) => {
  const teacherId = req.authUser.id;
  await assertApprovedTeacher(teacherId);
  const { courseId, q, activity, page, pageSize } = req.validatedQuery;
  const now = new Date();

  const teacherCourses = await prisma.course.findMany({
    where: { teacherId, ...(courseId ? { id: courseId } : {}) },
    select: { id: true, subject: { select: { name: true } }, track: { select: { name: true } } },
  });
  if (!teacherCourses.length) {
    return res.status(200).json({ items: [], page, pageSize, total: 0 });
  }
  const courseMap = new Map(teacherCourses.map((c) => [c.id, formatCourseTitle(c)]));
  const scopedCourseIds = teacherCourses.map((c) => c.id);

  const students = await prisma.user.findMany({
    where: {
      roles: roles.STUDENT,
      ...(q ? { name: { contains: q, mode: "insensitive" } } : {}),
      OR: [
        { studentProductAccess: { some: { product: { is: { courseId: { in: scopedCourseIds } } } } } },
        { studentOrders: { some: { teacherId, product: { is: { courseId: { in: scopedCourseIds } } } } } },
        { lessonProgress: { some: { lesson: { is: { courseId: { in: scopedCourseIds } } } } } },
        { assessmentAttempts: { some: { assessment: { is: { teacherId, courseId: { in: scopedCourseIds } } } } } },
        { studentInquiries: { some: { teacherId, courseId: { in: scopedCourseIds } } } },
      ],
    },
    select: {
      id: true,
      name: true,
      profileImage: true,
      track: { select: { id: true, name: true } },
      studentProductAccess: {
        where: { product: { is: { courseId: { in: scopedCourseIds } } } },
        select: { createdAt: true, product: { select: { courseId: true } } },
      },
      studentOrders: {
        where: { teacherId, product: { is: { courseId: { in: scopedCourseIds } } } },
        select: { createdAt: true, product: { select: { courseId: true } } },
      },
      lessonProgress: {
        where: { lesson: { is: { courseId: { in: scopedCourseIds } } } },
        select: { updatedAt: true, lesson: { select: { courseId: true } } },
      },
      playbackSessions: {
        where: { lesson: { is: { courseId: { in: scopedCourseIds } } } },
        select: { lastHeartbeatAt: true },
      },
      assessmentAttempts: {
        where: { assessment: { is: { teacherId, courseId: { in: scopedCourseIds } } } },
        select: { updatedAt: true, assessment: { select: { courseId: true } } },
      },
      studentInquiries: {
        where: { teacherId, courseId: { in: scopedCourseIds } },
        select: { courseId: true, lastMessageAt: true },
      },
    },
  });

  const rows = students
    .map((student) => {
      const courseIds = new Set();
      for (const access of student.studentProductAccess ?? []) courseIds.add(access.product.courseId);
      for (const order of student.studentOrders ?? []) courseIds.add(order.product.courseId);
      for (const progress of student.lessonProgress ?? []) {
        if (progress.lesson?.courseId) courseIds.add(progress.lesson.courseId);
      }
      for (const attempt of student.assessmentAttempts ?? []) {
        if (attempt.assessment?.courseId) courseIds.add(attempt.assessment.courseId);
      }
      for (const inquiry of student.studentInquiries ?? []) {
        if (inquiry.courseId) courseIds.add(inquiry.courseId);
      }
      const courses = [...courseIds]
        .filter((id) => courseMap.has(id))
        .map((id) => ({ id, title: courseMap.get(id) }));

      const lastActivityAt = maxDate([
        ...(student.lessonProgress ?? []).map((p) => p.updatedAt),
        ...(student.playbackSessions ?? []).map((s) => s.lastHeartbeatAt),
        ...(student.assessmentAttempts ?? []).map((a) => a.updatedAt),
        ...(student.studentInquiries ?? []).map((i) => i.lastMessageAt),
        ...(student.studentProductAccess ?? []).map((a) => a.createdAt),
        ...(student.studentOrders ?? []).map((o) => o.createdAt),
      ]);
      const studentActivity = toActivity(lastActivityAt, now);

      const avatarUrl = resolveStudentAvatarUrl(student);

      return {
        id: student.id,
        displayName: student.name,
        ...(avatarUrl ? { avatarUrl } : {}),
        track: student.track ? { id: student.track.id, name: student.track.name } : null,
        courses,
        activity: studentActivity,
        lastActivityAt: lastActivityAt ? lastActivityAt.toISOString() : null,
        _sortTime: lastActivityAt ? lastActivityAt.getTime() : 0,
      };
    })
    .filter((row) => !activity || row.activity === activity)
    .sort((left, right) => right._sortTime - left._sortTime || left.displayName.localeCompare(right.displayName));

  const total = rows.length;
  const items = rows.slice((page - 1) * pageSize, page * pageSize).map(({ _sortTime, ...item }) => item);

  return res.status(200).json({ items, page, pageSize, total });
};

// Return one student's progress, assessment results, and orders scoped to this teacher only — zero PII.
export const getTeacherStudentDetail = async (req, res, next) => {
  const teacherId = req.authUser.id;
  await assertApprovedTeacher(teacherId);
  const { studentId } = req.validatedParams;
  const now = new Date();

  const student = await prisma.user.findFirst({
    where: { id: studentId, roles: roles.STUDENT },
    select: {
      id: true,
      name: true,
      profileImage: true,
      track: { select: { id: true, name: true } },
    },
  });
  if (!student) {
    return next(new AppError(messages.teacher.studentNotFound, 404, "STUDENT_NOT_FOUND"));
  }

  const [teacherCourses, settings] = await Promise.all([
    prisma.course.findMany({
      where: { teacherId },
      select: {
        id: true,
        subject: { select: { name: true } },
        track: { select: { name: true } },
        lessons: {
          where: { status: lessonStatuses.PUBLISHED },
          select: { id: true, isFree: true, video: true, requiredWatchPercentage: true },
        },
      },
    }),
    prisma.platformSettings.findUnique({
      where: { settingsKey: "platform" },
      select: { quizUnlockWatchPercentage: true },
    }),
  ]);
  const quizThreshold = settings?.quizUnlockWatchPercentage ?? 75;
  const courseIds = teacherCourses.map((c) => c.id);
  if (!courseIds.length) {
    return next(new AppError(messages.teacher.studentNotFound, 404, "STUDENT_NOT_FOUND"));
  }

  const [accesses, orders, progressRows, playbackRows, attempts, inquiries] = await Promise.all([
    prisma.productAccess.findMany({
      where: { studentId, product: { is: { courseId: { in: courseIds } } } },
      select: {
        createdAt: true,
        product: {
          select: {
            id: true,
            courseId: true,
            type: true,
            lessonId: true,
            lessonLinks: { select: { lessonId: true } },
          },
        },
      },
    }),
    prisma.order.findMany({
      where: { studentId, teacherId },
      select: {
        id: true,
        referenceNumber: true,
        productName: true,
        salePrice: true,
        status: true,
        createdAt: true,
        product: { select: { courseId: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.lessonProgress.findMany({
      where: { studentId, lesson: { is: { courseId: { in: courseIds } } } },
      select: {
        lessonId: true,
        videoPublicId: true,
        durationSeconds: true,
        watchedSeconds: true,
        updatedAt: true,
        lesson: { select: { courseId: true } },
      },
    }),
    prisma.playbackSession.findMany({
      where: { studentId, lesson: { is: { courseId: { in: courseIds } } } },
      select: { lastHeartbeatAt: true },
      orderBy: { lastHeartbeatAt: "desc" },
      take: 1,
    }),
    prisma.assessmentAttempt.findMany({
      where: {
        studentId,
        submittedAt: { not: null },
        assessment: { is: { teacherId, courseId: { in: courseIds } } },
      },
      select: {
        assessmentId: true,
        totalPoints: true,
        score: true,
        autoScore: true,
        submittedAt: true,
        updatedAt: true,
        assessment: { select: { courseId: true, title: true, type: true } },
      },
      orderBy: { submittedAt: "desc" },
    }),
    typeof prisma.lessonInquiry?.findMany === "function"
      ? prisma.lessonInquiry.findMany({
          where: { studentId, teacherId, courseId: { in: courseIds } },
          select: { courseId: true, lastMessageAt: true },
        })
      : Promise.resolve([]),
  ]);

  if (!accesses.length && !orders.length && !progressRows.length && !attempts.length && !inquiries.length) {
    return next(new AppError(messages.teacher.studentNotFound, 404, "STUDENT_NOT_FOUND"));
  }

  const relatedCourseIds = new Set();
  const ownedLessonIds = new Set();
  for (const access of accesses) {
    relatedCourseIds.add(access.product.courseId);
    if (access.product.type === productTypes.LESSON && access.product.lessonId) {
      ownedLessonIds.add(access.product.lessonId);
    }
    for (const link of access.product.lessonLinks) {
      ownedLessonIds.add(link.lessonId);
    }
  }
  for (const order of orders) {
    if (order.product?.courseId) relatedCourseIds.add(order.product.courseId);
  }
  for (const row of progressRows) {
    if (row.lesson?.courseId) relatedCourseIds.add(row.lesson.courseId);
  }
  for (const attempt of attempts) {
    if (attempt.assessment?.courseId) relatedCourseIds.add(attempt.assessment.courseId);
  }
  for (const inquiry of inquiries) {
    if (inquiry.courseId) relatedCourseIds.add(inquiry.courseId);
  }

  const progressByLesson = new Map();
  for (const row of progressRows) {
    const existing = progressByLesson.get(row.lessonId) ?? [];
    existing.push(row);
    progressByLesson.set(row.lessonId, existing);
  }

  const courses = teacherCourses
    .filter((course) => relatedCourseIds.has(course.id))
    .map((course) => {
      const accessibleLessons = course.lessons.filter(
        (lesson) => lesson.isFree || ownedLessonIds.has(lesson.id)
      );
      const lessonsAvailable = accessibleLessons.length;
      let lessonsWatched = 0;
      for (const lesson of accessibleLessons) {
        const threshold = Number(lesson.requiredWatchPercentage || quizThreshold);
        const rows = progressByLesson.get(lesson.id) ?? [];
        const matchingRows = lesson.video?.publicId
          ? rows.filter((row) => row.videoPublicId === lesson.video.publicId)
          : rows;
        const bestPct = matchingRows.reduce((best, row) => {
          const duration = Number(row.durationSeconds || lesson.video?.duration || 0);
          if (!Number.isFinite(duration) || duration <= 0) return best;
          const pct = Math.max(0, Math.min(100, (Number(row.watchedSeconds || 0) / duration) * 100));
          return Math.max(best, pct);
        }, 0);
        if (bestPct >= threshold) {
          lessonsWatched += 1;
        }
      }
      const progressPercent =
        lessonsAvailable > 0 ? Math.min(100, Math.round((lessonsWatched / lessonsAvailable) * 100)) : 0;

      const courseAttempts = attempts.filter(
        (a) => a.assessment.courseId === course.id && Number(a.totalPoints) > 0 && a.submittedAt
      );
      const quizResults = courseAttempts
        .filter((a) => a.assessment.type === assessmentTypes.QUIZ)
        .map(formatAssessmentScore);
      const examResults = courseAttempts
        .filter((a) => a.assessment.type === assessmentTypes.EXAM)
        .map(formatAssessmentScore);
      const homeworkResults = courseAttempts
        .filter((a) => a.assessment.type === assessmentTypes.HOMEWORK)
        .map(formatAssessmentScore);

      return {
        courseId: course.id,
        courseTitle: formatCourseTitle(course),
        lessonsWatched,
        lessonsAvailable,
        progressPercent,
        quizResults,
        examResults,
        homeworkResults,
      };
    });

  const purchases = orders.map((order) => ({
    orderId: order.id,
    orderNumber: order.referenceNumber,
    productName: order.productName,
    amount: order.salePrice,
    status: mapPurchaseStatus(order.status),
    purchasedAt: order.createdAt.toISOString(),
  }));

  const lastActivityAt = maxDate([
    ...progressRows.map((p) => p.updatedAt),
    ...playbackRows.map((s) => s.lastHeartbeatAt),
    ...attempts.map((a) => a.updatedAt),
    ...inquiries.map((i) => i.lastMessageAt),
    ...accesses.map((a) => a.createdAt),
    ...orders.map((o) => o.createdAt),
  ]);

  const avatarUrl = resolveStudentAvatarUrl(student);

  return res.status(200).json({
    id: student.id,
    displayName: student.name,
    ...(avatarUrl ? { avatarUrl } : {}),
    track: student.track ? { id: student.track.id, name: student.track.name } : null,
    activity: toActivity(lastActivityAt, now),
    lastActivityAt: lastActivityAt ? lastActivityAt.toISOString() : null,
    courses,
    purchases,
  });
};

// Look up one active student by exact normalized phone for granting complimentary access — returns display name & track only (zero contact PII).
export const lookupTeacherStudent = async (req, res, next) => {
  const teacherId = req.authUser.id;
  await assertApprovedTeacher(teacherId);
  const { phone } = req.validatedQuery;

  const student = await prisma.user.findFirst({
    where: { roles: roles.STUDENT, status: userStatuses.ACTIVE, phone },
    select: {
      id: true,
      name: true,
      track: { select: { id: true, name: true } },
    },
  });
  if (!student) {
    return next(new AppError(messages.teacher.studentNotFound, 404, "STUDENT_NOT_FOUND"));
  }

  return res.status(200).json({
    id: student.id,
    displayName: student.name,
    track: student.track ? { id: student.track.id, name: student.track.name } : null,
  });
};

// List complimentary grants issued to a student for this teacher's products.
export const listTeacherStudentGrants = async (req, res, next) => {
  const teacherId = req.authUser.id;
  await assertApprovedTeacher(teacherId);
  const { studentId } = req.validatedParams;

  const student = await prisma.user.findFirst({
    where: { id: studentId, roles: roles.STUDENT },
    select: { id: true },
  });
  if (!student) {
    return next(new AppError(messages.teacher.studentNotFound, 404, "STUDENT_NOT_FOUND"));
  }

  const grants = await prisma.productAccess.findMany({
    where: {
      studentId,
      source: { in: [entitlementSources.TEACHER_GRANT, entitlementSources.COMPLIMENTARY] },
      product: { is: { course: { is: { teacherId } } } },
    },
    select: {
      id: true,
      productId: true,
      source: true,
      confirmedBy: true,
      reason: true,
      createdAt: true,
      product: {
        select: {
          name: true,
          course: { select: { subject: { select: { name: true } }, track: { select: { name: true } } } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  return res.status(200).json({
    items: grants.map((grant) => ({
      id: grant.id,
      productId: grant.productId,
      productName: grant.product.name,
      courseTitle: formatCourseTitle(grant.product.course),
      source:
        grant.source === entitlementSources.COMPLIMENTARY
          ? entitlementSources.COMPLIMENTARY
          : entitlementSources.TEACHER_GRANT,
      canRevoke:
        grant.source === entitlementSources.TEACHER_GRANT && grant.confirmedBy === teacherId,
      reason: grant.reason || "Teacher grant",
      grantedAt: grant.createdAt.toISOString(),
    })),
  });
};

// Grant complimentary access to one of this teacher's own active products (lesson or package).
export const createTeacherStudentGrant = async (req, res) => {
  const teacherId = req.authUser.id;
  const { studentId } = req.validatedParams;
  const { productId, reason } = req.body;

  const grant = await prisma.$transaction(async (transaction) => {
    await assertApprovedTeacher(teacherId, transaction);
    const student = await transaction.user.findFirst({
      where: { id: studentId, roles: roles.STUDENT, status: userStatuses.ACTIVE },
      select: { id: true, trackId: true },
    });
    if (!student) {
      throw new AppError(messages.teacher.studentNotFound, 404, "STUDENT_NOT_FOUND");
    }

    const product = await transaction.product.findFirst({
      where: { id: productId, isActive: true },
      select: {
        id: true,
        name: true,
        type: true,
        lesson: { select: { status: true } },
        course: {
          select: {
            teacherId: true,
            trackId: true,
            subject: { select: { name: true } },
            track: { select: { name: true } },
          },
        },
      },
    });
    if (!product || product.course.teacherId !== teacherId) {
      throw new AppError(messages.teacher.productNotOwned, 403, "PRODUCT_NOT_OWNED_BY_TEACHER");
    }
    if (product.type === productTypes.LESSON && product.lesson?.status === lessonStatuses.ARCHIVED) {
      throw new AppError(messages.order.notPurchasable, 409, "PRODUCT_NOT_PURCHASABLE");
    }
    if (student.trackId && student.trackId !== product.course.trackId) {
      throw new AppError(messages.user.unauthorized, 403, "FORBIDDEN");
    }

    await transaction.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${productId} FOR UPDATE`;
    const existing = await transaction.productAccess.findUnique({
      where: { studentId_productId: { studentId, productId } },
      select: { id: true },
    });
    if (existing) {
      throw new AppError(messages.teacher.grantAlreadyExists, 409, "GRANT_ALREADY_EXISTS");
    }

    const created = await transaction.productAccess.create({
      data: {
        studentId,
        productId,
        source: entitlementSources.TEACHER_GRANT,
        confirmedBy: teacherId,
        reason,
      },
    });
    await transaction.auditLog.create({
      data: {
        actorId: teacherId,
        action: "teacher_grant_created",
        entityType: "product_access",
        entityId: created.id,
        details: { studentId, productId, reason, source: entitlementSources.TEACHER_GRANT },
      },
    });
    await fanoutNotification({
      userIds: [studentId],
      managerRoles: notificationManagers,
      type: "access_granted",
      title: "Complimentary access granted",
      body: product.name,
      entityId: created.id,
      eventKey: `access_granted:${created.id}`,
      data: { productId, productName: product.name, source: entitlementSources.TEACHER_GRANT },
    }, transaction);

    return {
      id: created.id,
      productId: created.productId,
      productName: product.name,
      courseTitle: formatCourseTitle(product.course),
      source: entitlementSources.TEACHER_GRANT,
      canRevoke: true,
      reason: created.reason,
      grantedAt: created.createdAt.toISOString(),
    };
  });

  return res.status(201).json(grant);
};

// Revoke a complimentary grant that was created by this authenticated teacher only (never admin or paid access).
export const revokeTeacherStudentGrant = async (req, res) => {
  const teacherId = req.authUser.id;
  const { studentId, grantId } = req.validatedParams;

  await prisma.$transaction(async (transaction) => {
    await assertApprovedTeacher(teacherId, transaction);
    const existing = await transaction.productAccess.findFirst({
      where: { id: grantId, studentId },
      select: {
        id: true,
        productId: true,
        source: true,
        confirmedBy: true,
        product: {
          select: {
            name: true,
            course: { select: { teacherId: true } },
          },
        },
      },
    });
    if (!existing) {
      throw new AppError(messages.teacher.grantNotFound, 404, "GRANT_NOT_FOUND");
    }
    if (
      existing.product.course.teacherId !== teacherId ||
      existing.source !== entitlementSources.TEACHER_GRANT ||
      existing.confirmedBy !== teacherId
    ) {
      throw new AppError(messages.teacher.grantRevokeForbidden, 403, "GRANT_REVOKE_FORBIDDEN");
    }

    await transaction.productAccess.delete({ where: { id: existing.id } });
    await transaction.auditLog.create({
      data: {
        actorId: teacherId,
        action: "teacher_grant_revoked",
        entityType: "product_access",
        entityId: existing.id,
        details: { studentId, productId: existing.productId, source: existing.source },
      },
    });
    await fanoutNotification({
      userIds: [studentId],
      managerRoles: notificationManagers,
      type: "access_revoked",
      title: "Complimentary access revoked",
      body: existing.product.name,
      entityId: existing.id,
      eventKey: `access_revoked:${existing.id}`,
      data: { productId: existing.productId, productName: existing.product.name },
    }, transaction);
  });

  return res.status(200).json({ revoked: true, id: grantId });
};
