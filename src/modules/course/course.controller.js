import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import {
  Course,
  Product,
  ProductAccess,
  TeacherProfile,
  User,
} from "../../../db/index.js";
import {
  roles,
  teacherApprovalStatuses,
  userStatuses,
  productTypes,
} from "../../utils/constant/enum.js";
import { syncTeacherCourses } from "./course.utils.js";

// Return the authenticated teacher's courses created from their offerings.
export const getMyCourses = async (req, res, next) => {
  const profile = await TeacherProfile.findUnique({
    where: { userId: req.authUser.id },
    include: { offerings: true },
  });

  if (!profile) {
    return next(new AppError(messages.teacher.applicationNotFound, 404));
  }

  await syncTeacherCourses(profile.userId, profile.offerings);

  const { page, pageSize, q } = req.validatedQuery;
  const where = {
    teacherId: profile.userId,
    OR: profile.offerings.map(({ trackId, subjectId }) => ({ trackId, subjectId })),
    ...(q
      ? {
          AND: [
            {
              OR: [
                { subject: { is: { name: { contains: q, mode: "insensitive" } } } },
                { track: { is: { name: { contains: q, mode: "insensitive" } } } },
              ],
            },
          ],
        }
      : {}),
  };
  const [courses, total] = await Promise.all([Course.findMany({
    where,
    include: { track: true, subject: true, _count: { select: { lessons: true, products: { where: { type: productTypes.PACKAGE } } } } },
    orderBy: { createdAt: "desc" },
    skip: (page - 1) * pageSize,
    take: pageSize,
  }), Course.count({ where })]);
  const data = courses.map(({ track, subject, _count, ...course }) => ({
    ...course,
    trackId: track,
    subjectId: subject,
    status: "active",
    lessonCount: _count.lessons,
    packageCount: _count.products,
  }));

  return res.status(200).json({
    message: messages.course.fetchedSuccessfully,
    success: true,
    count: courses.length,
    data,
    items: data,
    page,
    pageSize,
    total,
  });
};

// List students who have access to any purchased product in the teacher's course.
export const getCourseStudents = async (req, res, next) => {
  const teacherProfile = await TeacherProfile.findFirst({
    where: {
      userId: req.authUser.id,
      approvalStatus: teacherApprovalStatuses.APPROVED,
    },
  });

  if (!teacherProfile) {
    return next(new AppError(messages.lesson.teacherApprovalRequired, 403));
  }

  const course = await Course.findFirst({
    where: { id: req.validatedParams.courseId, teacherId: req.authUser.id },
  });

  if (!course) {
    return next(new AppError(messages.course.notFound, 404));
  }

  const products = await Product.findMany({
    where: { courseId: course.id },
    select: { id: true },
  });
  const productIds = products.map(({ id }) => id);
  const accesses = productIds.length
    ? await ProductAccess.findMany({
        where: { productId: { in: productIds } },
        select: { studentId: true },
        distinct: ["studentId"],
      })
    : [];
  const students = await User.findMany({
    where: {
      id: { in: accesses.map(({ studentId }) => studentId) },
      roles: roles.STUDENT,
      status: userStatuses.ACTIVE,
    },
    select: { id: true, name: true },
  });

  return res.status(200).json({
    message: messages.course.studentsFetchedSuccessfully,
    success: true,
    count: students.length,
    data: students,
  });
};
