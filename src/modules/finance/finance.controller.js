import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { orderStatuses, roles, teacherApprovalStatuses } from "../../utils/constant/enum.js";
import { normalizePhone } from "../../utils/phone.js";
import { optimizeCloudinaryImageUrl } from "../../utils/cloud.js";
import {
  listCairoDates,
  resolveCairoDateRange,
  toCairoDateString,
} from "../../utils/cairo-date.js";

const OBJECT_ID_PATTERN = /^[a-fA-F0-9]{24}$/;
const toLatinDigits = (value) =>
  String(value)
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();

const round1 = (value) => Math.round(value * 10) / 10;
const round2 = (value) => Math.round(value * 100) / 100;

const formatCourseTitle = (course) => {
  const subjectName = course.subject?.name || "Course";
  const trackName = course.track?.name || "";
  return trackName ? `${subjectName} — ${trackName}` : subjectName;
};

const projectSaleEntry = (row, type) => {
  const base = {
    orderNumber: row.referenceNumber,
    teacher: row.teacher ? { id: row.teacher.id, name: row.teacher.name } : { id: row.teacherId, name: "Teacher" },
    studentDisplayName: row.student?.name || "Student",
    createdAt: row.occurredAt.toISOString(),
  };
  if (type === "sale") {
    return { id: `${row.id}:sale`, type: "sale", amount: round2(Number(row.amount)), ...base };
  }
  if (type === "platform_fee") {
    return { id: `${row.id}:fee`, type: "platform_fee", amount: round2(Number(row.platformAmount)), ...base };
  }
  return { id: `${row.id}:share`, type: "teacher_share", amount: round2(Number(row.teacherAmount)), ...base };
};

// GET /api/admin/finance/summary (SUPER_ADMIN only — strictly no balances or payouts).
export const getFinanceSummary = async (req, res) => {
  const { from, to, teacherId } = req.validatedQuery;
  const now = new Date();
  const range = resolveCairoDateRange({ from, to, defaultDays: 30, now });

  const saleWhere = {
    type: "sale",
    occurredAt: { gte: range.startUtc, lt: range.endUtc },
    ...(teacherId && { teacherId }),
  };

  const reviewWhere = {
    reviewedAt: { gte: range.startUtc, lt: range.endUtc },
    ...(teacherId && { order: { teacherId } }),
  };

  const [sales, approvedReviews, totalReviews] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where: saleWhere,
      select: { amount: true, platformAmount: true, teacherAmount: true, studentId: true },
    }),
    prisma.orderApproval.count({ where: { ...reviewWhere, status: orderStatuses.APPROVED } }),
    prisma.orderApproval.count({ where: reviewWhere }),
  ]);

  let grossSales = 0;
  let platformFee = 0;
  let teachersShare = 0;
  const activeStudentIds = new Set();
  for (const row of sales) {
    grossSales += Number(row.amount);
    platformFee += Number(row.platformAmount);
    teachersShare += Number(row.teacherAmount);
    if (row.studentId) activeStudentIds.add(row.studentId);
  }

  const ordersCount = sales.length;
  const averageOrderValue = ordersCount > 0 ? round2(grossSales / ordersCount) : 0;
  const approvalRatePercent = totalReviews > 0 ? round1((approvedReviews / totalReviews) * 100) : 0;
  const nowIso = now.toISOString();

  return res.status(200).json({
    grossSales: round2(grossSales),
    platformFee: round2(platformFee),
    teachersShare: round2(teachersShare),
    ordersCount,
    averageOrderValue,
    approvalRatePercent,
    activeStudents: activeStudentIds.size,
    generatedAt: nowIso,
    serverNow: nowIso,
  });
};

// GET /api/admin/finance/series (SUPER_ADMIN only — daily Cairo calendar buckets).
export const getFinanceSeries = async (req, res) => {
  const { metric, from, to, teacherId } = req.validatedQuery;
  const now = new Date();
  const range = resolveCairoDateRange({ from, to, defaultDays: 30, now });
  const dates = listCairoDates(range.from, range.to);
  const buckets = new Map(dates.map((date) => [date, 0]));

  if (metric === "sales") {
    const sales = await prisma.ledgerEntry.findMany({
      where: {
        type: "sale",
        occurredAt: { gte: range.startUtc, lt: range.endUtc },
        ...(teacherId && { teacherId }),
      },
      select: { amount: true, occurredAt: true },
    });
    for (const row of sales) {
      const key = toCairoDateString(row.occurredAt);
      if (buckets.has(key)) {
        buckets.set(key, round2(buckets.get(key) + Number(row.amount)));
      }
    }
  } else {
    const students = await prisma.user.findMany({
      where: {
        roles: roles.STUDENT,
        createdAt: { gte: range.startUtc, lt: range.endUtc },
      },
      select: { createdAt: true },
    });
    for (const student of students) {
      const key = toCairoDateString(student.createdAt);
      if (buckets.has(key)) {
        buckets.set(key, buckets.get(key) + 1);
      }
    }
  }

  return res.status(200).json({
    metric,
    from: range.from,
    to: range.to,
    points: dates.map((date) => ({ date, value: buckets.get(date) ?? 0 })),
  });
};

// GET /api/admin/finance/breakdown (SUPER_ADMIN only — grouped by teacher or academic system).
export const getFinanceBreakdown = async (req, res) => {
  const { by, from, to } = req.validatedQuery;
  const range = resolveCairoDateRange({ from, to, defaultDays: 30 });

  const sales = await prisma.ledgerEntry.findMany({
    where: {
      type: "sale",
      occurredAt: { gte: range.startUtc, lt: range.endUtc },
    },
    select: {
      amount: true,
      studentId: true,
      teacherId: true,
      teacher: {
        select: {
          id: true,
          name: true,
          profileImage: true,
          teacherProfile: { select: { profileImage: true } },
        },
      },
      product: {
        select: {
          course: {
            select: {
              track: { select: { system: true } },
            },
          },
        },
      },
    },
  });

  if (by === "system") {
    const totals = new Map();
    for (const row of sales) {
      const system = row.product?.course?.track?.system || "general";
      totals.set(system, round2((totals.get(system) ?? 0) + Number(row.amount)));
    }
    return res.status(200).json({
      by: "system",
      rows: [...totals.entries()]
        .map(([system, amount]) => ({ system, amount }))
        .sort((a, b) => b.amount - a.amount),
    });
  }

  const grouped = new Map();
  for (const row of sales) {
    const id = row.teacher?.id || row.teacherId;
    const name = row.teacher?.name || "Teacher";
    const rawPhoto = row.teacher?.teacherProfile?.profileImage?.url || row.teacher?.profileImage?.url || null;
    const avatarUrl = rawPhoto ? optimizeCloudinaryImageUrl(rawPhoto) : undefined;
    const entry = grouped.get(id) ?? { id, name, avatarUrl, students: new Set(), amount: 0 };
    if (!entry.avatarUrl && avatarUrl) entry.avatarUrl = avatarUrl;
    if (row.studentId) entry.students.add(row.studentId);
    entry.amount = round2(entry.amount + Number(row.amount));
    grouped.set(id, entry);
  }

  return res.status(200).json({
    by: "teacher",
    rows: [...grouped.values()]
      .map(({ id, name, avatarUrl, students, amount }) => ({
        id,
        name,
        ...(avatarUrl ? { avatarUrl } : {}),
        studentsCount: students.size,
        amount,
      }))
      .sort((a, b) => b.amount - a.amount),
  });
};

// GET /api/admin/finance/ledger (SUPER_ADMIN only — read-only append-only ledger projection).
export const getFinanceLedger = async (req, res) => {
  const { from, to, teacherId, studentId, type, orderNumber, page, pageSize } = req.validatedQuery;
  const studentSearch = typeof studentId === "string" ? studentId.trim() : "";
  const where = {
    type: "sale",
    ...(teacherId && { teacherId }),
    ...(orderNumber && { referenceNumber: { contains: orderNumber, mode: "insensitive" } }),
  };
  if (studentSearch) {
    if (OBJECT_ID_PATTERN.test(studentSearch)) {
      where.studentId = studentSearch;
    } else {
      const latinDigits = toLatinDigits(studentSearch);
      const normalizedPhone = normalizePhone(latinDigits);
      where.student = {
        is: {
          OR: [
            { name: { contains: studentSearch, mode: "insensitive" } },
            { phone: { contains: latinDigits, mode: "insensitive" } },
            ...(normalizedPhone && normalizedPhone !== latinDigits
              ? [{ phone: { contains: normalizedPhone, mode: "insensitive" } }]
              : []),
          ],
        },
      };
    }
  }
  if (from || to) {
    const range = resolveCairoDateRange({
      from: from || "2000-01-01",
      to: to || toCairoDateString(new Date()),
    });
    where.occurredAt = { gte: range.startUtc, lt: range.endUtc };
  }

  const include = {
    teacher: { select: { id: true, name: true } },
    student: { select: { id: true, name: true } },
  };
  const orderBy = [{ occurredAt: "desc" }, { id: "desc" }];

  if (type) {
    const [rows, total] = await Promise.all([
      prisma.ledgerEntry.findMany({
        where,
        include,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.ledgerEntry.count({ where }),
    ]);
    return res.status(200).json({
      items: rows.map((row) => projectSaleEntry(row, type)),
      page,
      pageSize,
      total,
    });
  }

  // Unfiltered ledger projects each sale into [sale, platform_fee, teacher_share] with O(pageSize) DB slice.
  const saleCount = await prisma.ledgerEntry.count({ where });
  const total = saleCount * 3;
  const offset = (page - 1) * pageSize;
  if (offset >= total) {
    return res.status(200).json({ items: [], page, pageSize, total });
  }
  const startSaleIdx = Math.floor(offset / 3);
  const endSaleIdx = Math.floor((offset + pageSize - 1) / 3);
  const rows = await prisma.ledgerEntry.findMany({
    where,
    include,
    orderBy,
    skip: startSaleIdx,
    take: endSaleIdx - startSaleIdx + 1,
  });
  const expanded = [];
  for (const row of rows) {
    expanded.push(
      projectSaleEntry(row, "sale"),
      projectSaleEntry(row, "platform_fee"),
      projectSaleEntry(row, "teacher_share")
    );
  }
  const localOffset = offset - startSaleIdx * 3;
  return res.status(200).json({
    items: expanded.slice(localOffset, localOffset + pageSize),
    page,
    pageSize,
    total,
  });
};

// GET /api/admin/finance/teachers/:teacherId (SUPER_ADMIN only — per-student statement).
export const getFinanceTeacherStatement = async (req, res, next) => {
  const { teacherId } = req.validatedParams;
  const { from, to } = req.validatedQuery;

  const teacher = await prisma.user.findFirst({
    where: { id: teacherId, roles: roles.TEACHER },
    select: { id: true, name: true },
  });
  if (!teacher) {
    return next(new AppError("Teacher not found", 404, "NOT_FOUND"));
  }

  const range = resolveCairoDateRange({ from, to, defaultDays: 30 });
  const sales = await prisma.ledgerEntry.findMany({
    where: {
      type: "sale",
      teacherId,
      occurredAt: { gte: range.startUtc, lt: range.endUtc },
    },
    select: {
      amount: true,
      platformAmount: true,
      teacherAmount: true,
      studentId: true,
      student: { select: { id: true, name: true } },
    },
  });

  let grossSales = 0;
  let platformFee = 0;
  let teachersShare = 0;
  const byStudent = new Map();

  for (const row of sales) {
    const amount = Number(row.amount);
    grossSales += amount;
    platformFee += Number(row.platformAmount);
    teachersShare += Number(row.teacherAmount);
    const sid = row.student?.id || row.studentId || "unknown";
    const cur = byStudent.get(sid) ?? {
      studentId: sid,
      studentDisplayName: row.student?.name || "Student",
      ordersCount: 0,
      amount: 0,
    };
    cur.ordersCount += 1;
    cur.amount = round2(cur.amount + amount);
    byStudent.set(sid, cur);
  }

  return res.status(200).json({
    teacher: { id: teacher.id, name: teacher.name },
    grossSales: round2(grossSales),
    platformFee: round2(platformFee),
    teachersShare: round2(teachersShare),
    students: [...byStudent.values()].sort((a, b) => b.amount - a.amount),
  });
};

// GET /api/teacher/earnings (TEACHER only — strictly zero student PII, no balances/payouts).
export const getTeacherEarnings = async (req, res, next) => {
  const teacherId = req.authUser.id;
  const { from, to, courseId, page, pageSize } = req.validatedQuery;

  const [teacherCourses, profile, settings] = await Promise.all([
    prisma.course.findMany({
      where: { teacherId },
      include: {
        subject: { select: { id: true, name: true } },
        track: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.teacherProfile.findUnique({
      where: { userId: teacherId },
      select: { approvalStatus: true, commissionPercentage: true },
    }),
    prisma.platformSettings.findUnique({
      where: { settingsKey: "platform" },
      select: { commissionPercentage: true },
    }),
  ]);

  if (!profile || profile.approvalStatus !== teacherApprovalStatuses.APPROVED) {
    return next(new AppError("Approved teacher account required", 403, "FORBIDDEN"));
  }

  if (courseId && !teacherCourses.some((course) => course.id === courseId)) {
    return next(new AppError("Course not found", 404, "NOT_FOUND"));
  }

  const where = {
    type: "sale",
    teacherId,
    ...(courseId && { product: { courseId } }),
  };
  if (from || to) {
    const range = resolveCairoDateRange({
      from: from || "2000-01-01",
      to: to || toCairoDateString(new Date()),
    });
    where.occurredAt = { gte: range.startUtc, lt: range.endUtc };
  }

  const [agg, rows, total] = await Promise.all([
    prisma.ledgerEntry.aggregate({
      where,
      _sum: { amount: true, platformAmount: true, teacherAmount: true },
    }),
    prisma.ledgerEntry.findMany({
      where,
      select: {
        id: true,
        orderId: true,
        referenceNumber: true,
        productName: true,
        amount: true,
        platformAmount: true,
        teacherAmount: true,
        occurredAt: true,
        student: { select: { name: true } },
        product: { select: { name: true } },
      },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.ledgerEntry.count({ where }),
  ]);

  const grossSales = round2(Number(agg._sum.amount ?? 0));
  const platformFee = round2(Number(agg._sum.platformAmount ?? 0));
  const netAmount = round2(Number(agg._sum.teacherAmount ?? 0));
  const defaultCommission = round2(
    Number(profile?.commissionPercentage ?? settings?.commissionPercentage ?? 20)
  );
  const commissionPercentApplied =
    grossSales > 0 ? round2((platformFee / grossSales) * 100) : defaultCommission;

  return res.status(200).json({
    summary: {
      grossSales,
      platformFee,
      netAmount,
      commissionPercentApplied,
    },
    courses: teacherCourses.map((course) => ({ id: course.id, title: formatCourseTitle(course) })),
    sales: {
      items: rows.map((row) => ({
        orderId: row.orderId || row.id,
        orderNumber: row.referenceNumber,
        studentDisplayName: row.student?.name || "Student",
        productName: row.productName || row.product?.name || "Product",
        amount: round2(Number(row.amount)),
        fee: round2(Number(row.platformAmount)),
        net: round2(Number(row.teacherAmount)),
        createdAt: row.occurredAt.toISOString(),
      })),
      page,
      pageSize,
      total,
    },
  });
};
