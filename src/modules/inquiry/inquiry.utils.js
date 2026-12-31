import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { cairoMidnightToUtc, toCairoDateString } from "../../utils/cairo-date.js";
import {
  deleteCloudImage,
  optimizeCloudinaryImageUrl,
  uploadCompressedInquiryImage,
} from "../../utils/cloud.js";
import {
  lessonStatuses,
  productTypes,
  teacherApprovalStatuses,
} from "../../utils/constant/enum.js";
import { messages } from "../../utils/constant/messages.js";

export const BUSY_DAILY_MESSAGE_LIMIT = 10;
export const MAX_INQUIRY_IMAGES = 5;

export const inquiryChannelName = (inquiryId) => `private-inquiry-${inquiryId}`;
export const teacherInquiriesChannelName = (teacherId) => `private-teacher-inquiries-${teacherId}`;
export const studentInquiriesChannelName = (studentId) => `private-student-inquiries-${studentId}`;

export const resolveSafeAvatarUrl = (profileImage) => {
  const raw = profileImage?.url ?? profileImage?.secure_url;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" ? optimizeCloudinaryImageUrl(parsed.toString(), 300) : null;
  } catch {
    return null;
  }
};

export const formatCourseLabel = (course) => {
  const subjectName = course?.subject?.name || "";
  const trackName = course?.track?.name || "";
  return trackName && subjectName ? `${subjectName} — ${trackName}` : subjectName || trackName || "";
};

export const computeLessonAvailability = (lesson, now = new Date()) => {
  if (lesson.availableFrom && lesson.availableFrom > now) return "upcoming";
  if (lesson.availableUntil && lesson.availableUntil <= now) return "ended";
  return "available";
};

export const normalizeImagesList = (raw) => {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item.url === "string" && item.url.trim())
    .slice(0, MAX_INQUIRY_IMAGES)
    .map((item) => ({
      url: optimizeCloudinaryImageUrl(item.url, 1400) ?? item.url,
      ...(typeof item.publicId === "string" && item.publicId ? { publicId: item.publicId } : {}),
    }));
};

export const formatMessageDto = (message) => ({
  id: message.id,
  inquiryId: message.inquiryId,
  senderId: message.senderId,
  senderRole: message.senderRole,
  body: message.body || "",
  images: normalizeImagesList(message.images).map(({ url }) => ({ url })),
  createdAt: message.createdAt,
});

/** Formats a pinned lesson FAQ strictly without student identity or side chat messages. */
export const formatPublicFaqDto = (inquiry) => {
  const ordered = [...(inquiry.messages ?? [])].sort(
    (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
  );
  const answer =
    (inquiry.faqAnswerMessageId
      ? ordered.find((msg) => msg.id === inquiry.faqAnswerMessageId && msg.senderRole === "teacher")
      : null) ??
    [...ordered].reverse().find((msg) => msg.senderRole === "teacher");
  if (!answer) return null;

  const answerIndex = ordered.findIndex((msg) => msg.id === answer.id);
  let question = null;
  for (let idx = answerIndex - 1; idx >= 0; idx -= 1) {
    if (ordered[idx].senderRole === "student") {
      question = ordered[idx];
      break;
    }
  }
  if (!question) {
    question = ordered.find((msg) => msg.senderRole === "student") ?? ordered[0];
  }
  if (!question) return null;

  return {
    id: inquiry.id,
    lessonId: inquiry.lessonId,
    questionBody: question.body || "",
    questionImages: normalizeImagesList(question.images).map(({ url }) => ({ url })),
    answerBody: answer.body || "",
    answerImages: normalizeImagesList(answer.images).map(({ url }) => ({ url })),
    answeredAt: answer.createdAt,
  };
};

export const countStudentMessagesTodayForTeacher = async (studentId, teacherId, now = new Date()) => {
  const startUtc = cairoMidnightToUtc(toCairoDateString(now));
  return prisma.lessonInquiryMessage.count({
    where: {
      senderId: studentId,
      senderRole: "student",
      createdAt: { gte: startUtc },
      inquiry: { teacherId },
    },
  });
};

export const resolveBusyQuota = async (studentId, teacherId, inquiriesAvailable, now = new Date()) => {
  if (inquiriesAvailable !== false) {
    return { available: true, dailyLimitWhenBusy: BUSY_DAILY_MESSAGE_LIMIT, remainingToday: null };
  }
  const used = await countStudentMessagesTodayForTeacher(studentId, teacherId, now);
  return {
    available: false,
    dailyLimitWhenBusy: BUSY_DAILY_MESSAGE_LIMIT,
    remainingToday: Math.max(0, BUSY_DAILY_MESSAGE_LIMIT - used),
  };
};

export const assertBusyQuotaAvailable = async (studentId, teacherId, inquiriesAvailable, now = new Date()) => {
  const quota = await resolveBusyQuota(studentId, teacherId, inquiriesAvailable, now);
  if (!quota.available && (quota.remainingToday ?? 0) <= 0) {
    throw new AppError(messages.inquiry.dailyLimitReached, 429, "INQUIRY_DAILY_LIMIT_REACHED", {
      dailyLimit: BUSY_DAILY_MESSAGE_LIMIT,
      remainingToday: 0,
    });
  }
  return quota;
};

/** Verifies student access to a lesson (free lessons in student's track OR owned/granted paid lessons). */
export const assertStudentLessonInquiryAccess = async (studentId, lessonId) => {
  const [student, lesson] = await Promise.all([
    prisma.user.findUnique({ where: { id: studentId }, select: { id: true, name: true, trackId: true } }),
    prisma.lesson.findFirst({
      where: { id: lessonId, status: lessonStatuses.PUBLISHED },
      select: {
        id: true,
        courseId: true,
        title: true,
        isFree: true,
        availableFrom: true,
        availableUntil: true,
        course: {
          select: {
            id: true,
            trackId: true,
            teacherId: true,
            subject: { select: { id: true, name: true } },
            track: { select: { id: true, name: true } },
            teacher: {
              select: {
                id: true,
                name: true,
                teacherProfile: {
                  select: { approvalStatus: true, inquiriesAvailable: true, profileImage: true },
                },
              },
            },
          },
        },
      },
    }),
  ]);
  if (!lesson) throw new AppError(messages.lesson.notFound, 404, "LESSON_NOT_FOUND");
  if (lesson.course.teacher?.teacherProfile?.approvalStatus !== teacherApprovalStatuses.APPROVED) {
    throw new AppError(messages.lesson.notFound, 404, "LESSON_NOT_FOUND");
  }

  let hasAccess = false;
  if (lesson.isFree) {
    hasAccess = !student?.trackId || student.trackId === lesson.course.trackId;
  }
  if (!hasAccess) {
    const ownedAccess = await prisma.productAccess.findFirst({
      where: {
        studentId,
        product: {
          is: {
            OR: [
              { lessonId: lesson.id },
              {
                type: productTypes.PACKAGE,
                lessonLinks: { some: { lessonId: lesson.id } },
              },
            ],
          },
        },
      },
      select: { id: true },
    });
    hasAccess = Boolean(ownedAccess);
  }
  if (!hasAccess) {
    throw new AppError(messages.inquiry.lessonAccessRequired, 403, "LESSON_ACCESS_REQUIRED");
  }
  return { student, lesson };
};

export const assertApprovedTeacher = async (teacherId) => {
  const profile = await prisma.teacherProfile.findUnique({
    where: { userId: teacherId },
    select: { id: true, approvalStatus: true, inquiriesAvailable: true, profileImage: true },
  });
  if (!profile || profile.approvalStatus !== teacherApprovalStatuses.APPROVED) {
    throw new AppError(messages.user.unauthorized, 403, "TEACHER_APPROVAL_REQUIRED");
  }
  return profile;
};

export const cleanupUploadedInquiryImages = async (uploaded) => {
  if (!Array.isArray(uploaded) || uploaded.length === 0) return;
  await Promise.all(
    uploaded.map((img) =>
      img?.publicId ? deleteCloudImage(img.publicId).catch(() => {}) : Promise.resolve(),
    ),
  );
};

/** Uploads up to 5 inquiry images to Cloudinary in parallel with rollback cleanup if any upload fails. */
export const uploadInquiryImages = async (files, folder, uploader = uploadCompressedInquiryImage) => {
  const list = Array.isArray(files) ? files : [];
  if (list.length > MAX_INQUIRY_IMAGES) {
    throw new AppError(messages.inquiry.tooManyImages, 400, "TOO_MANY_IMAGES");
  }
  if (list.length === 0) return [];
  const results = await Promise.allSettled(list.map((file) => uploader(file.path, folder)));
  const uploaded = results
    .filter((entry) => entry.status === "fulfilled")
    .map((entry) => entry.value);
  const failed = results.find((entry) => entry.status === "rejected");
  if (failed) {
    await cleanupUploadedInquiryImages(uploaded);
    throw failed.reason;
  }
  return uploaded;
};

export const formatInquirySummary = (inquiry) => {
  const ordered = [...(inquiry.messages ?? [])].sort(
    (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
  );
  const first = ordered[0];
  const last = ordered.at(-1);
  const lastTeacherMsg = [...ordered].reverse().find((msg) => msg.senderRole === "teacher");
  const unreadByStudent = Boolean(
    lastTeacherMsg && (!inquiry.studentReadAt || inquiry.studentReadAt < lastTeacherMsg.createdAt),
  );
  const lastStudentMsg = [...ordered].reverse().find((msg) => msg.senderRole === "student");
  const unreadByTeacher = Boolean(
    lastStudentMsg && (!inquiry.teacherReadAt || inquiry.teacherReadAt < lastStudentMsg.createdAt),
  );
  const firstImages = normalizeImagesList(first?.images);
  const lastImages = normalizeImagesList(last?.images);

  return {
    id: inquiry.id,
    status: inquiry.status,
    isPublicFaq: inquiry.isPublicFaq,
    faqAnswerMessageId: inquiry.faqAnswerMessageId ?? null,
    lesson: {
      id: inquiry.lesson?.id ?? inquiry.lessonId,
      title: inquiry.lesson?.title ?? "",
    },
    course: {
      id: inquiry.course?.id ?? inquiry.courseId,
      name: formatCourseLabel(inquiry.course),
      subjectName: inquiry.course?.subject?.name ?? "",
      trackName: inquiry.course?.track?.name ?? "",
    },
    student: {
      id: inquiry.student?.id ?? inquiry.studentId,
      name: inquiry.student?.name ?? "",
      photoUrl: resolveSafeAvatarUrl(inquiry.student?.profileImage),
    },
    teacher: {
      id: inquiry.teacher?.id ?? inquiry.teacherId,
      name: inquiry.teacher?.name ?? "",
      photoUrl: resolveSafeAvatarUrl(inquiry.teacher?.teacherProfile?.profileImage),
    },
    questionPreview: (first?.body || "").slice(0, 200),
    lastMessagePreview: (last?.body || "").slice(0, 200),
    lastSenderRole: last?.senderRole ?? "student",
    imageCount: firstImages.length,
    lastMessageImageCount: lastImages.length,
    messageCount: ordered.length,
    unreadByStudent,
    unreadByTeacher,
    teacherReadAt: inquiry.teacherReadAt ?? null,
    studentReadAt: inquiry.studentReadAt ?? null,
    lastMessageAt: inquiry.lastMessageAt,
    createdAt: inquiry.createdAt,
  };
};
