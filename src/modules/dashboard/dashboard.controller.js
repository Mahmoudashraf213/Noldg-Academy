import { Prisma } from "@prisma/client";
import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import {
  assessmentStatuses,
  assessmentTargetModes,
  assessmentTypes,
  attemptStatuses,
  lessonStatuses,
  orderStatuses,
  productTypes,
  roles,
  teacherApprovalStatuses,
  userStatuses,
} from "../../utils/constant/enum.js";
import { resolvePeriodStartUtc } from "../../utils/cairo-date.js";
import { isResultsVisibleForAttempt } from "../assessment/assessment.utils.js";
import { createProtectedThumbnailUrl } from "../learning/video-delivery.utils.js";
import { optimizeCloudinaryImageUrl } from "../../utils/cloud.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ENDING_SOON_MS = 48 * HOUR_MS;
const ORDER_EXPIRING_SOON_MS = 6 * HOUR_MS;

const round1 = (value) => Math.round(value * 10) / 10;
const round2 = (value) => Math.round(value * 100) / 100;

const toSafeHttpsUrl = (url) => {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
};

const resolveProfilePhotoUrl = (profileImage) =>
  optimizeCloudinaryImageUrl(toSafeHttpsUrl(profileImage?.url ?? profileImage?.secure_url));

const computeLessonAvailability = (lesson, now) => {
  if (lesson.availableFrom && lesson.availableFrom > now) return "upcoming";
  if (lesson.availableUntil && lesson.availableUntil <= now) return "ended";
  if (lesson.availableUntil && lesson.availableUntil.getTime() - now.getTime() <= ENDING_SOON_MS) {
    return "ending_soon";
  }
  return "available";
};

const computeWatchedPercent = (progressRow) => {
  if (!progressRow || !progressRow.durationSeconds || progressRow.durationSeconds <= 0) return 0;
  const pct = (Number(progressRow.watchedSeconds || 0) / Number(progressRow.durationSeconds)) * 100;
  return round1(Math.max(0, Math.min(100, pct)));
};

const formatCourseTitle = (course) => {
  const subjectName = course.subject?.name || "Course";
  const trackName = course.track?.name || "";
  return trackName ? `${subjectName} — ${trackName}` : subjectName;
};

const mapOrderStatusForStudent = (status) => {
  if (status === orderStatuses.PENDING_PAYMENT) return "awaiting_payment";
  if (status === orderStatuses.APPROVED) return "completed";
  return status;
};

// GET /api/dashboard/student — role-isolated student dashboard snapshot (never exposes "missed lessons").
export const getStudentDashboard = async (req, res) => {
  const studentId = req.authUser.id;
  const now = new Date();
  const nowIso = now.toISOString();

  const [student, settings, accesses, openOrdersRaw, progressRows, attemptsRaw] = await Promise.all([
    prisma.user.findUnique({
      where: { id: studentId },
      select: {
        id: true,
        name: true,
        trackId: true,
        track: { select: { id: true, name: true } },
      },
    }),
    prisma.platformSettings.findUnique({
      where: { settingsKey: "platform" },
      select: { quizUnlockWatchPercentage: true },
    }),
    prisma.productAccess.findMany({
      where: { studentId },
      include: {
        product: {
          include: {
            lessonLinks: { select: { lessonId: true } },
            course: {
              select: {
                id: true,
                teacherId: true,
                trackId: true,
                subject: { select: { name: true } },
                teacher: {
                  select: {
                    id: true,
                    name: true,
                    status: true,
                    teacherProfile: { select: { approvalStatus: true, profileImage: true } },
                  },
                },
              },
            },
          },
        },
      },
    }),
    prisma.order.findMany({
      where: {
        studentId,
        status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    prisma.lessonProgress.findMany({
      where: { studentId },
      orderBy: { updatedAt: "desc" },
    }),
    prisma.assessmentAttempt.findMany({
      where: {
        studentId,
        status: { in: [attemptStatuses.SUBMITTED, attemptStatuses.GRADED] },
      },
      include: {
        assessment: {
          select: {
            id: true,
            title: true,
            type: true,
            showResults: true,
            closesAt: true,
            status: true,
          },
        },
      },
      orderBy: { submittedAt: "desc" },
    }),
  ]);

  const quizThreshold = settings?.quizUnlockWatchPercentage ?? 75;
  const ownedLessonIds = new Set();
  const ownedPackageCourseIds = new Set();
  const ownedAnyCourseIds = new Set();
  const myTeachersMap = new Map();

  for (const access of accesses) {
    const product = access.product;
    if (!product?.course) continue;
    const teacher = product.course.teacher;
    if (
      teacher?.status === userStatuses.ACTIVE &&
      teacher.teacherProfile?.approvalStatus === teacherApprovalStatuses.APPROVED
    ) {
      let entry = myTeachersMap.get(teacher.id);
      if (!entry) {
        entry = {
          id: teacher.id,
          name: teacher.name,
          photoUrl: resolveProfilePhotoUrl(teacher.teacherProfile?.profileImage),
          courseIds: new Set(),
          subjectNames: new Set(),
        };
        myTeachersMap.set(teacher.id, entry);
      }
      entry.courseIds.add(product.courseId);
      if (product.course.subject?.name) entry.subjectNames.add(product.course.subject.name);
    }
    ownedAnyCourseIds.add(product.courseId);
    if (product.type === productTypes.LESSON && product.lessonId) {
      ownedLessonIds.add(product.lessonId);
    } else if (product.type === productTypes.PACKAGE) {
      ownedPackageCourseIds.add(product.courseId);
      for (const link of product.lessonLinks ?? []) {
        ownedLessonIds.add(link.lessonId);
      }
    }
  }

  const lessonFilterOr = [];
  if (ownedLessonIds.size > 0) lessonFilterOr.push({ id: { in: [...ownedLessonIds] } });
  if (ownedPackageCourseIds.size > 0) lessonFilterOr.push({ courseId: { in: [...ownedPackageCourseIds] } });
  if (student?.trackId) {
    lessonFilterOr.push({ isFree: true, course: { trackId: student.trackId } });
  }

  const accessibleLessons = lessonFilterOr.length
    ? await prisma.lesson.findMany({
        where: {
          status: lessonStatuses.PUBLISHED,
          availableFrom: { not: null },
          availableUntil: { not: null },
          OR: lessonFilterOr,
          course: {
            teacher: {
              status: userStatuses.ACTIVE,
              teacherProfile: { is: { approvalStatus: teacherApprovalStatuses.APPROVED } },
            },
          },
        },
        include: {
          course: {
            select: {
              id: true,
              teacherId: true,
              subject: { select: { name: true } },
              teacher: { select: { id: true, name: true, teacherProfile: { select: { profileImage: true } } } },
            },
          },
        },
      })
    : [];

  // Map best LessonProgress per lessonId.
  const progressByLesson = new Map();
  for (const row of progressRows) {
    const pct = computeWatchedPercent(row);
    const existing = progressByLesson.get(row.lessonId);
    if (!existing || pct > existing.watchedPercent || (pct === existing.watchedPercent && row.updatedAt > existing.updatedAt)) {
      progressByLesson.set(row.lessonId, { watchedPercent: pct, updatedAt: row.updatedAt });
    }
  }

  let lessonsAvailableNow = 0;
  let lessonsWatched = 0;
  const continueCandidates = [];
  const endingSoonCandidates = [];
  const sevenDaysAgo = new Date(now.getTime() - 7 * DAY_MS);
  const newLessonsByTeacher = new Map();

  for (const lesson of accessibleLessons) {
    const availability = computeLessonAvailability(lesson, now);
    const prog = progressByLesson.get(lesson.id);
    if (lesson.isFree && prog && lesson.course.teacher) {
      let entry = myTeachersMap.get(lesson.course.teacher.id);
      if (!entry) {
        entry = {
          id: lesson.course.teacher.id,
          name: lesson.course.teacher.name,
          photoUrl: resolveProfilePhotoUrl(lesson.course.teacher.teacherProfile?.profileImage),
          courseIds: new Set(),
          subjectNames: new Set(),
        };
        myTeachersMap.set(lesson.course.teacher.id, entry);
      }
      entry.courseIds.add(lesson.courseId);
      if (lesson.course.subject?.name) entry.subjectNames.add(lesson.course.subject.name);
    }
    const watchedPercent = prog?.watchedPercent ?? 0;
    const threshold = Number(lesson.requiredWatchPercentage || quizThreshold);

    if (watchedPercent >= threshold) lessonsWatched += 1;
    if (availability === "available" || availability === "ending_soon") {
      lessonsAvailableNow += 1;
      const thumbnailUrl = createProtectedThumbnailUrl(lesson.video, lesson.availableUntil);
      const item = {
        lessonId: lesson.id,
        title: lesson.title,
        teacherName: lesson.course.teacher.name,
        watchedPercent,
        windowEnd: lesson.availableUntil.toISOString(),
        availability,
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
      };
      if (watchedPercent > 0 && watchedPercent < 100) {
        continueCandidates.push({ item, updatedAt: prog.updatedAt });
      }
      if (availability === "ending_soon" && watchedPercent < threshold) {
        endingSoonCandidates.push({ item, windowEndMs: lesson.availableUntil.getTime() });
      }
    }

    const publishedStamp = lesson.publishedAt ?? lesson.createdAt;
    if (
      myTeachersMap.has(lesson.course.teacherId) &&
      publishedStamp >= sevenDaysAgo &&
      lesson.availableUntil > now
    ) {
      newLessonsByTeacher.set(
        lesson.course.teacherId,
        (newLessonsByTeacher.get(lesson.course.teacherId) ?? 0) + 1
      );
    }
  }

  continueCandidates.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  endingSoonCandidates.sort((a, b) => a.windowEndMs - b.windowEndMs);

  // Accessible published assessments for this student.
  const accessibleCourseIds = new Set([
    ...ownedAnyCourseIds,
    ...accessibleLessons.map((lesson) => lesson.courseId),
  ]);
  const accessibleLessonIdSet = new Set(accessibleLessons.map((lesson) => lesson.id));
  const assessmentWhereOr = [];
  if (accessibleCourseIds.size) {
    assessmentWhereOr.push({ courseId: { in: [...accessibleCourseIds] } });
  }
  if (student?.trackId) {
    assessmentWhereOr.push({
      targetMode: assessmentTargetModes.ALL_TRACK_STUDENTS,
      course: { is: { trackId: student.trackId } },
    });
  }

  const assessmentsRaw = assessmentWhereOr.length
    ? await prisma.assessment.findMany({
        where: {
          status: assessmentStatuses.PUBLISHED,
          OR: assessmentWhereOr,
        },
        orderBy: [{ closesAt: "asc" }, { createdAt: "desc" }],
      })
    : [];

  const accessibleAssessments = assessmentsRaw.filter((assessment) => {
    if (assessment.targetMode === assessmentTargetModes.SELECTED_STUDENTS) {
      const ids = Array.isArray(assessment.targetStudentIds) ? assessment.targetStudentIds : [];
      if (!ids.includes(studentId)) return false;
    }
    if (assessment.targetMode === assessmentTargetModes.ALL_TRACK_STUDENTS) {
      return true;
    }
    if (assessment.type === assessmentTypes.EXAM) {
      return ownedAnyCourseIds.has(assessment.courseId);
    }
    if (assessment.lessonId) {
      if (!accessibleLessonIdSet.has(assessment.lessonId)) return false;
      if (assessment.type === assessmentTypes.QUIZ) {
        const threshold =
          typeof assessment.requiredWatchPercentage === "number"
            ? assessment.requiredWatchPercentage
            : quizThreshold;
        const watched = progressByLesson.get(assessment.lessonId)?.watchedPercent ?? 0;
        if (watched < threshold) return false;
      }
      return true;
    }
    return ownedAnyCourseIds.has(assessment.courseId);
  });

  const submittedAssessmentIds = new Set(attemptsRaw.map((attempt) => attempt.assessmentId));

  let examsTaken = 0;
  let examsNotTaken = 0;
  const upcomingAssessments = [];

  for (const assessment of accessibleAssessments) {
    const isSubmitted = submittedAssessmentIds.has(assessment.id);
    if (assessment.type === assessmentTypes.EXAM) {
      if (isSubmitted) examsTaken += 1;
      else examsNotTaken += 1;
    }
    const windowStart = (assessment.opensAt ?? assessment.publishedAt ?? assessment.createdAt).toISOString();
    const windowEndDate = assessment.closesAt ?? new Date(now.getTime() + 30 * DAY_MS);
    const windowEnd = windowEndDate.toISOString();

    let availability;
    if (isSubmitted) availability = "submitted";
    else if (assessment.closesAt && assessment.closesAt <= now) availability = "closed";
    else if (assessment.opensAt && assessment.opensAt > now) availability = "upcoming";
    else availability = "open";

    if (availability === "open" || availability === "upcoming") {
      upcomingAssessments.push({
        id: assessment.id,
        title: assessment.title,
        type: assessment.type,
        windowStart,
        windowEnd,
        availability,
      });
    }
  }

  // Recent results & averages (strictly obeying resultsVisible).
  const quizPercentages = [];
  const examPercentages = [];
  const recentResults = [];

  for (const attempt of attemptsRaw) {
    if (!attempt.assessment) continue;
    if (!isResultsVisibleForAttempt(attempt.assessment, attempt, now)) continue;
    const total = Number(attempt.totalPoints || 0);
    if (total <= 0) continue;
    const score = Math.max(0, Number(attempt.score ?? attempt.autoScore ?? 0));
    const percentage = round1(Math.max(0, Math.min(100, (score / total) * 100)));

    if (attempt.assessment.type === assessmentTypes.QUIZ) quizPercentages.push(percentage);
    if (attempt.assessment.type === assessmentTypes.EXAM) examPercentages.push(percentage);

    if (recentResults.length < 5) {
      recentResults.push({
        attemptId: attempt.id,
        assessmentId: attempt.assessmentId,
        title: attempt.assessment.title,
        type: attempt.assessment.type,
        score: round2(score),
        total: round2(total),
        percentage,
        submittedAt: (attempt.submittedAt ?? attempt.updatedAt).toISOString(),
      });
    }
  }

  const avgQuizPercent = quizPercentages.length
    ? round1(quizPercentages.reduce((sum, val) => sum + val, 0) / quizPercentages.length)
    : null;
  const avgExamPercent = examPercentages.length
    ? round1(examPercentages.reduce((sum, val) => sum + val, 0) / examPercentages.length)
    : null;

  const openOrders = openOrdersRaw.map((order) => ({
    orderId: order.id,
    orderNumber: order.referenceNumber,
    productName: order.productName,
    status: mapOrderStatusForStudent(order.status),
    amount: Number(order.salePrice),
    expiresAt: order.expiresAt ? order.expiresAt.toISOString() : null,
  }));

  const trackSubjectsRaw =
    student?.trackId && prisma?.course?.findMany
      ? await prisma.course.findMany({
          where: {
            trackId: student.trackId,
            subject: { is: { isActive: true } },
            teacher: {
              status: userStatuses.ACTIVE,
              teacherProfile: { is: { approvalStatus: teacherApprovalStatuses.APPROVED } },
            },
          },
          select: {
            teacherId: true,
            subject: { select: { id: true, name: true } },
          },
        })
      : [];

  const subjectTeacherSets = new Map();
  for (const row of trackSubjectsRaw) {
    if (!row.subject?.id) continue;
    let entry = subjectTeacherSets.get(row.subject.id);
    if (!entry) {
      entry = { id: row.subject.id, name: row.subject.name, teachers: new Set() };
      subjectTeacherSets.set(row.subject.id, entry);
    }
    entry.teachers.add(row.teacherId);
  }
  const trackSubjects = [...subjectTeacherSets.values()]
    .map(({ id, name, teachers }) => ({ id, name, teacherCount: teachers.size }))
    .filter((item) => item.teacherCount > 0)
    .sort((a, b) => b.teacherCount - a.teacherCount || a.name.localeCompare(b.name, "ar"));

  const myTeachers = [...myTeachersMap.values()].map(({ courseIds, subjectNames, ...teacher }) => ({
    ...teacher,
    newLessonsCount: newLessonsByTeacher.get(teacher.id) ?? 0,
    coursesCount: courseIds?.size ?? 0,
    subjects: [...(subjectNames ?? [])],
  }));

  return res.status(200).json({
    serverNow: nowIso,
    generatedAt: nowIso,
    profile: {
      name: student?.name || req.authUser.name || "Student",
      track: student?.track ? { id: student.track.id, name: student.track.name } : null,
    },
    stats: {
      lessonsWatched,
      lessonsAvailableNow,
      avgQuizPercent,
      avgExamPercent,
      examsTaken,
      examsNotTaken,
    },
    continueWatching: continueCandidates.slice(0, 3).map((entry) => entry.item),
    endingSoon: endingSoonCandidates.slice(0, 5).map((entry) => entry.item),
    openOrders,
    upcomingAssessments: upcomingAssessments.slice(0, 10),
    recentResults,
    myTeachers,
    trackSubjects,
  });
};

// GET /api/dashboard/teacher — approved teacher KPIs & zero-PII sales feed.
export const getTeacherDashboard = async (req, res, next) => {
  const teacherId = req.authUser.id;
  const { courseId = null, period = "7d" } = req.validatedQuery;
  const now = new Date();
  const nowIso = now.toISOString();

  const profile = await prisma.teacherProfile.findUnique({
    where: { userId: teacherId },
    select: { approvalStatus: true },
  });
  if (!profile || profile.approvalStatus !== teacherApprovalStatuses.APPROVED) {
    return next(new AppError("Approved teacher account required", 403, "FORBIDDEN"));
  }

  const [teacherCourses, settings, ratingAgg] = await Promise.all([
    prisma.course.findMany({
      where: { teacherId },
      include: {
        subject: { select: { id: true, name: true } },
        track: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.platformSettings.findUnique({
      where: { settingsKey: "platform" },
      select: { videoRetentionDays: true, quizUnlockWatchPercentage: true },
    }),
    prisma.teacherRating.aggregate({
      where: { teacherId },
      _count: { _all: true },
      _avg: { stars: true },
    }),
  ]);

  if (courseId && !teacherCourses.some((course) => course.id === courseId)) {
    return next(new AppError("Course not found", 404, "NOT_FOUND"));
  }

  const scopedCourseIds = courseId ? [courseId] : teacherCourses.map((course) => course.id);
  const periodStartUtc = resolvePeriodStartUtc(period, now);
  const videoRetentionDays = settings?.videoRetentionDays ?? 30;
  const defaultThreshold = settings?.quizUnlockWatchPercentage ?? 75;

  const [accesses, salesEntries, pendingOrders, lessons, assessments] = await Promise.all([
    scopedCourseIds.length
      ? prisma.productAccess.findMany({
          where: { product: { courseId: { in: scopedCourseIds } } },
          select: { studentId: true, createdAt: true },
        })
      : [],
    scopedCourseIds.length
      ? prisma.ledgerEntry.findMany({
          where: {
            type: "sale",
            teacherId,
            occurredAt: { gte: periodStartUtc, lte: now },
            ...(courseId ? { product: { courseId } } : {}),
          },
          select: {
            id: true,
            orderId: true,
            productName: true,
            amount: true,
            platformAmount: true,
            teacherAmount: true,
            occurredAt: true,
            student: { select: { name: true } },
            product: { select: { name: true } },
          },
          orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
        })
      : [],
    scopedCourseIds.length
      ? prisma.order.findMany({
          where: {
            teacherId,
            status: orderStatuses.PENDING_REVIEW,
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            ...(courseId ? { product: { courseId } } : {}),
          },
          select: { id: true, product: { select: { courseId: true } }, productName: true },
          take: 5,
        })
      : [],
    scopedCourseIds.length
      ? prisma.lesson.findMany({
          where: { courseId: { in: scopedCourseIds } },
          orderBy: [{ availableFrom: "asc" }, { createdAt: "desc" }],
        })
      : [],
    scopedCourseIds.length
      ? prisma.assessment.findMany({
          where: {
            courseId: { in: scopedCourseIds },
            status: { not: assessmentStatuses.ARCHIVED },
          },
          orderBy: { updatedAt: "desc" },
        })
      : [],
  ]);

  // Distinct enrolled students & new students in period.
  const firstSeenByStudent = new Map();
  for (const row of accesses) {
    const prev = firstSeenByStudent.get(row.studentId);
    if (!prev || row.createdAt < prev) firstSeenByStudent.set(row.studentId, row.createdAt);
  }
  const studentsCount = firstSeenByStudent.size;
  let newStudents = 0;
  for (const firstSeen of firstSeenByStudent.values()) {
    if (firstSeen >= periodStartUtc) newStudents += 1;
  }

  let grossSales = 0;
  let platformFee = 0;
  let netAmount = 0;
  for (const entry of salesEntries) {
    grossSales += Number(entry.amount);
    platformFee += Number(entry.platformAmount);
    netAmount += Number(entry.teacherAmount);
  }

  const publishedLessonsList = lessons.filter((lesson) => lesson.status === lessonStatuses.PUBLISHED);
  const examsCount = assessments.filter((a) => a.type === assessmentTypes.EXAM).length;
  const homeworkCount = assessments.filter((a) => a.type === assessmentTypes.HOMEWORK).length;

  const ratingCount = ratingAgg._count._all;
  const ratingAverage = ratingCount >= 3 && ratingAgg._avg.stars !== null ? round1(Number(ratingAgg._avg.stars)) : null;

  // Progress and attempts for lesson performance & assessment summaries.
  const publishedLessonIds = publishedLessonsList.map((lesson) => lesson.id);
  const assessmentIds = assessments.map((a) => a.id);

  const [lessonProgressRows, assessmentAttempts] = await Promise.all([
    publishedLessonIds.length
      ? prisma.lessonProgress.findMany({
          where: { lessonId: { in: publishedLessonIds } },
          select: { lessonId: true, studentId: true, watchedSeconds: true, durationSeconds: true },
        })
      : [],
    assessmentIds.length
      ? prisma.assessmentAttempt.findMany({
          where: {
            assessmentId: { in: assessmentIds },
            status: { in: [attemptStatuses.SUBMITTED, attemptStatuses.GRADED] },
          },
          select: { assessmentId: true, score: true, autoScore: true, totalPoints: true },
        })
      : [],
  ]);

  const viewersByLesson = new Map();
  const bestWatchByLessonStudent = new Map();
  for (const row of lessonProgressRows) {
    if (Number(row.watchedSeconds || 0) > 0) {
      if (!viewersByLesson.has(row.lessonId)) viewersByLesson.set(row.lessonId, new Set());
      viewersByLesson.get(row.lessonId).add(row.studentId);
    }
    const pct = computeWatchedPercent(row);
    const key = `${row.lessonId}:${row.studentId}`;
    const prev = bestWatchByLessonStudent.get(key) ?? 0;
    if (pct > prev) bestWatchByLessonStudent.set(key, pct);
  }

  const attemptsByAssessment = new Map();
  for (const attempt of assessmentAttempts) {
    if (!attemptsByAssessment.has(attempt.assessmentId)) {
      attemptsByAssessment.set(attempt.assessmentId, []);
    }
    attemptsByAssessment.get(attempt.assessmentId).push(attempt);
  }

  const currentLessons = publishedLessonsList
    .filter((lesson) => lesson.availableFrom && lesson.availableUntil && lesson.availableUntil > now)
    .slice(0, 10)
    .map((lesson) => ({
      lessonId: lesson.id,
      courseId: lesson.courseId,
      title: lesson.title,
      windowStart: lesson.availableFrom.toISOString(),
      windowEnd: lesson.availableUntil.toISOString(),
      availability: computeLessonAvailability(lesson, now),
      viewersCount: viewersByLesson.get(lesson.id)?.size ?? 0,
    }));

  // Strict zero-PII sale rows sourced from the same occurredAt ledger window as stats.
  const latestSales = salesEntries.slice(0, 10).map((entry) => ({
    orderId: entry.orderId || entry.id,
    studentDisplayName: entry.student?.name || "Student",
    productName: entry.productName || entry.product?.name || "Product",
    amount: round2(Number(entry.amount)),
    fee: round2(Number(entry.platformAmount)),
    net: round2(Number(entry.teacherAmount)),
    createdAt: (entry.occurredAt ? new Date(entry.occurredAt) : now).toISOString(),
  }));

  // Actionable alerts.
  const alerts = [];
  const purgeWarningWindowMs = 7 * DAY_MS;
  for (const lesson of publishedLessonsList) {
    if (lesson.video && lesson.video !== Prisma.DbNull && lesson.availableUntil && lesson.availableUntil <= now) {
      const purgeAt = lesson.availableUntil.getTime() + videoRetentionDays * DAY_MS;
      if (purgeAt > now.getTime() && purgeAt - now.getTime() <= purgeWarningWindowMs) {
        alerts.push({
          id: `purge-${lesson.id}`,
          type: "video_purge_soon",
          messageKey: "dashboard:alerts.videoPurgeSoon",
          entityId: lesson.id,
          courseId: lesson.courseId,
          title: lesson.title,
        });
      }
    }
  }
  for (const assessment of assessments) {
    if (
      assessment.status === assessmentStatuses.PUBLISHED &&
      assessment.closesAt &&
      assessment.closesAt > now &&
      assessment.closesAt.getTime() - now.getTime() <= ENDING_SOON_MS
    ) {
      alerts.push({
        id: `closing-${assessment.id}`,
        type: "assessment_closing_soon",
        messageKey: "dashboard:alerts.assessmentClosingSoon",
        entityId: assessment.id,
        courseId: assessment.courseId,
        title: assessment.title,
      });
    }
  }
  for (const order of pendingOrders) {
    alerts.push({
      id: `order-${order.id}`,
      type: "orders_pending",
      messageKey: "dashboard:alerts.ordersPending",
      entityId: order.id,
      ...(order.product?.courseId ? { courseId: order.product.courseId } : {}),
      title: order.productName,
    });
  }

  // Lesson performance (threshold attainment + lesson quiz average).
  const quizAssessmentByLesson = new Map();
  for (const assessment of assessments) {
    if (assessment.type === assessmentTypes.QUIZ && assessment.lessonId) {
      quizAssessmentByLesson.set(assessment.lessonId, assessment.id);
    }
  }

  const lessonPerformance = publishedLessonsList
    .filter((lesson) => lesson.availableFrom && lesson.availableFrom <= now)
    .slice(0, 10)
    .map((lesson) => {
      const viewers = viewersByLesson.get(lesson.id) ?? new Set();
      const threshold = Number(lesson.requiredWatchPercentage || defaultThreshold);
      let reached = 0;
      for (const sid of viewers) {
        const pct = bestWatchByLessonStudent.get(`${lesson.id}:${sid}`) ?? 0;
        if (pct >= threshold) reached += 1;
      }
      const reachedThresholdPercent = viewers.size > 0 ? round1((reached / viewers.size) * 100) : 0;

      const quizId = quizAssessmentByLesson.get(lesson.id);
      const quizAttempts = quizId ? attemptsByAssessment.get(quizId) ?? [] : [];
      const validQuizPcts = quizAttempts
        .filter((a) => Number(a.totalPoints) > 0)
        .map((a) => Math.max(0, Math.min(100, (Number(a.score ?? a.autoScore ?? 0) / Number(a.totalPoints)) * 100)));
      const quizAverage = validQuizPcts.length
        ? round1(validQuizPcts.reduce((sum, p) => sum + p, 0) / validQuizPcts.length)
        : null;

      return {
        lessonId: lesson.id,
        courseId: lesson.courseId,
        title: lesson.title,
        reachedThresholdPercent,
        quizAverage,
      };
    });

  const recentAssessmentResults = assessments
    .filter((assessment) => assessment.status === assessmentStatuses.PUBLISHED || assessment.status === assessmentStatuses.CLOSED)
    .slice(0, 10)
    .map((assessment) => {
      const list = attemptsByAssessment.get(assessment.id) ?? [];
      const validPcts = list
        .filter((a) => Number(a.totalPoints) > 0)
        .map((a) => Math.max(0, Math.min(100, (Number(a.score ?? a.autoScore ?? 0) / Number(a.totalPoints)) * 100)));
      return {
        assessmentId: assessment.id,
        courseId: assessment.courseId,
        title: assessment.title,
        type: assessment.type,
        submittedCount: list.length,
        averagePercent: validPcts.length
          ? round1(validPcts.reduce((sum, p) => sum + p, 0) / validPcts.length)
          : null,
      };
    });

  return res.status(200).json({
    serverNow: nowIso,
    generatedAt: nowIso,
    period,
    courseId,
    courses: teacherCourses.map((course) => ({ id: course.id, title: formatCourseTitle(course) })),
    stats: {
      studentsCount,
      newStudents,
      grossSales: round2(grossSales),
      platformFee: round2(platformFee),
      netAmount: round2(netAmount),
      publishedLessons: publishedLessonsList.length,
      examsCount,
      homeworkCount,
      ratingAverage,
      ratingCount,
    },
    currentLessons,
    latestSales,
    alerts: alerts.slice(0, 15),
    lessonPerformance,
    recentAssessmentResults,
  });
};

// GET /api/dashboard/admin — strictly operational queue metrics (NO money or student study fields).
export const getAdminDashboard = async (req, res) => {
  const now = new Date();
  const nowIso = now.toISOString();
  const todayStartUtc = resolvePeriodStartUtc("today", now);
  const expiringSoonCutoff = new Date(now.getTime() + ORDER_EXPIRING_SOON_MS);

  const openOrderWhere = {
    status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] },
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };

  const [
    ordersAwaiting,
    oldestAwaiting,
    ordersExpiringSoon,
    teacherApplicationsPending,
    deviceRequestsPending,
    registrationsToday,
    ordersCreatedToday,
    ordersApprovedToday,
    ordersRejectedToday,
    recentReviews,
  ] = await Promise.all([
    prisma.order.count({ where: openOrderWhere }),
    prisma.order.findFirst({
      where: openOrderWhere,
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    }),
    prisma.order.count({
      where: {
        status: { in: [orderStatuses.PENDING_PAYMENT, orderStatuses.PENDING_REVIEW] },
        expiresAt: { gt: now, lte: expiringSoonCutoff },
      },
    }),
    prisma.teacherProfile.count({
      where: {
        approvalStatus: teacherApprovalStatuses.PENDING,
        user: { is: { status: { notIn: [userStatuses.DELETED, userStatuses.PENDING_DELETION] } } },
      },
    }),
    prisma.deviceChangeRequest.count({
      where: {
        status: "pending",
        user: { is: { status: { notIn: [userStatuses.DELETED, userStatuses.PENDING_DELETION] } } },
      },
    }),
    prisma.user.count({ where: { roles: roles.STUDENT, createdAt: { gte: todayStartUtc } } }),
    prisma.order.count({ where: { createdAt: { gte: todayStartUtc } } }),
    prisma.orderApproval.count({
      where: { status: orderStatuses.APPROVED, reviewedAt: { gte: todayStartUtc } },
    }),
    prisma.orderApproval.count({
      where: { status: orderStatuses.REJECTED, reviewedAt: { gte: todayStartUtc } },
    }),
    prisma.orderApproval.findMany({
      where: { reviewedAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } },
      select: { reviewedAt: true, order: { select: { createdAt: true } } },
      take: 200,
      orderBy: { reviewedAt: "desc" },
    }),
  ]);

  const oldestAwaitingAgeSeconds = oldestAwaiting
    ? Math.max(0, Math.floor((now.getTime() - oldestAwaiting.createdAt.getTime()) / 1000))
    : null;

  let averageReviewSeconds = null;
  if (recentReviews.length > 0) {
    const totalSeconds = recentReviews.reduce((sum, review) => {
      const diff = Math.max(0, (review.reviewedAt.getTime() - review.order.createdAt.getTime()) / 1000);
      return sum + diff;
    }, 0);
    averageReviewSeconds = Math.round(totalSeconds / recentReviews.length);
  }

  return res.status(200).json({
    serverNow: nowIso,
    generatedAt: nowIso,
    counters: {
      ordersAwaiting,
      oldestAwaitingAgeSeconds,
      ordersExpiringSoon,
      teacherApplicationsPending,
      deviceRequestsPending,
    },
    today: {
      registrations: registrationsToday,
      ordersCreated: ordersCreatedToday,
      ordersApproved: ordersApprovedToday,
      ordersRejected: ordersRejectedToday,
    },
    averageReviewSeconds,
  });
};
