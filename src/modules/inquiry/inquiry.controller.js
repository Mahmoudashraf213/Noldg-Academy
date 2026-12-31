import { prisma } from "../../../db/index.js";
import { AppError } from "../../utils/appError.js";
import { inquiryStatuses, roles } from "../../utils/constant/enum.js";
import { messages } from "../../utils/constant/messages.js";
import { authorizePrivateChannel, isPusherConfigured, triggerPusherEvent } from "../../utils/pusher.js";
import { fanoutNotification } from "../notification/notification.utils.js";
import {
  assertApprovedTeacher,
  assertBusyQuotaAvailable,
  assertStudentLessonInquiryAccess,
  cleanupUploadedInquiryImages,
  computeLessonAvailability,
  formatCourseLabel,
  formatInquirySummary,
  formatMessageDto,
  formatPublicFaqDto,
  inquiryChannelName,
  resolveBusyQuota,
  studentInquiriesChannelName,
  teacherInquiriesChannelName,
  uploadInquiryImages,
} from "./inquiry.utils.js";

const inquiryListInclude = {
  lesson: { select: { id: true, title: true, availableFrom: true, availableUntil: true } },
  course: {
    select: {
      id: true,
      subject: { select: { id: true, name: true } },
      track: { select: { id: true, name: true } },
    },
  },
  student: { select: { id: true, name: true, profileImage: true } },
  teacher: {
    select: {
      id: true,
      name: true,
      teacherProfile: { select: { profileImage: true, inquiriesAvailable: true } },
    },
  },
  messages: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, inquiryId: true, senderId: true, senderRole: true, body: true, images: true, createdAt: true },
  },
};

// GET /api/inquiries/lessons/:lessonId — student views pinned FAQs + own inquiries for an accessible lesson.
export const getLessonInquiries = async (req, res) => {
  const studentId = req.authUser.id;
  const { lessonId } = req.validatedParams;
  const { lesson } = await assertStudentLessonInquiryAccess(studentId, lessonId);
  const now = new Date();
  const availability = computeLessonAvailability(lesson, now);
  const teacherAvailable = lesson.course.teacher?.teacherProfile?.inquiriesAvailable ?? true;

  const [faqRows, myRows, teacherAvailability] = await Promise.all([
    prisma.lessonInquiry.findMany({
      where: { lessonId, isPublicFaq: true },
      orderBy: { updatedAt: "desc" },
      take: 30,
      select: {
        id: true,
        lessonId: true,
        faqAnswerMessageId: true,
        messages: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { id: true, senderRole: true, body: true, images: true, createdAt: true },
        },
      },
    }),
    prisma.lessonInquiry.findMany({
      where: { lessonId, studentId },
      orderBy: { lastMessageAt: "desc" },
      take: 50,
      include: inquiryListInclude,
    }),
    resolveBusyQuota(studentId, lesson.course.teacherId, teacherAvailable, now),
  ]);

  const faqs = faqRows.map(formatPublicFaqDto).filter(Boolean);
  return res.status(200).json({
    success: true,
    data: {
      lesson: {
        id: lesson.id,
        title: lesson.title,
        courseId: lesson.courseId,
        courseName: formatCourseLabel(lesson.course),
        teacherId: lesson.course.teacherId,
        teacherName: lesson.course.teacher?.name ?? "",
        availability,
        canAsk: availability !== "ended",
      },
      teacherAvailability,
      faqs,
      myInquiries: myRows.map(formatInquirySummary),
      realtimeEnabled: isPusherConfigured(),
    },
  });
};

// POST /api/inquiries/lessons/:lessonId — student creates a lesson-bound inquiry (text + up to 5 images).
export const createLessonInquiry = async (req, res, next) => {
  const studentId = req.authUser.id;
  const { lessonId } = req.validatedParams;
  const body = String(req.body.body || "").trim();
  const files = Array.isArray(req.files) ? req.files : [];
  if (!body && files.length === 0) {
    return next(new AppError(messages.inquiry.emptyMessage, 400, "VALIDATION_ERROR"));
  }

  const { student, lesson } = await assertStudentLessonInquiryAccess(studentId, lessonId);
  const now = new Date();
  if (computeLessonAvailability(lesson, now) === "ended") {
    return next(new AppError(messages.inquiry.lessonEnded, 400, "LESSON_ENDED"));
  }

  const teacherAvailable = lesson.course.teacher?.teacherProfile?.inquiriesAvailable ?? true;
  await assertBusyQuotaAvailable(studentId, lesson.course.teacherId, teacherAvailable, now);

  const uploadedImages = await uploadInquiryImages(files, `noldg/inquiries/${lesson.id}`);

  let created;
  let appendedMessage = null;
  try {
    ({ inquiry: created, appendedMessage } = await prisma.$transaction(async (tx) => {
      const existingOpen =
        typeof tx.lessonInquiry?.findFirst === "function"
          ? await tx.lessonInquiry.findFirst({
              where: {
                studentId,
                lessonId: lesson.id,
                status: { not: inquiryStatuses.CLOSED },
              },
              orderBy: { lastMessageAt: "desc" },
              select: { id: true },
            })
          : null;

      if (existingOpen) {
        const addedMsg = await tx.lessonInquiryMessage.create({
          data: {
            inquiryId: existingOpen.id,
            senderId: studentId,
            senderRole: "student",
            body,
            images: uploadedImages,
          },
        });
        const reopened = await tx.lessonInquiry.update({
          where: { id: existingOpen.id },
          data: {
            status: inquiryStatuses.PENDING,
            studentReadAt: now,
            lastMessageAt: addedMsg.createdAt ?? now,
          },
          include: inquiryListInclude,
        });
        await fanoutNotification(
          {
            userIds: [lesson.course.teacherId],
            type: "inquiry_new",
            title: "New student question",
            body: `${student?.name || "Student"} · ${lesson.title}`,
            entityId: reopened.id,
            eventKey: `inquiry_new:${addedMsg.id}`,
            data: {
              inquiryId: reopened.id,
              lessonId: lesson.id,
              courseId: lesson.courseId,
              lessonTitle: lesson.title,
              studentName: student?.name || "",
            },
          },
          tx,
        );
        return { inquiry: reopened, appendedMessage: addedMsg };
      }

      const inquiry = await tx.lessonInquiry.create({
        data: {
          lessonId: lesson.id,
          courseId: lesson.courseId,
          teacherId: lesson.course.teacherId,
          studentId,
          status: inquiryStatuses.PENDING,
          studentReadAt: now,
          lastMessageAt: now,
          messages: {
            create: {
              senderId: studentId,
              senderRole: "student",
              body,
              images: uploadedImages,
            },
          },
        },
        include: inquiryListInclude,
      });
      const firstMsg = inquiry.messages[0];
      await fanoutNotification(
        {
          userIds: [lesson.course.teacherId],
          type: "inquiry_new",
          title: "New student question",
          body: `${student?.name || "Student"} · ${lesson.title}`,
          entityId: inquiry.id,
          eventKey: `inquiry_new:${firstMsg.id}`,
          data: {
            inquiryId: inquiry.id,
            lessonId: lesson.id,
            courseId: lesson.courseId,
            lessonTitle: lesson.title,
            studentName: student?.name || "",
          },
        },
        tx,
      );
      return { inquiry, appendedMessage: null };
    }));
  } catch (error) {
    await cleanupUploadedInquiryImages(uploadedImages);
    throw error;
  }

  const summary = formatInquirySummary(created);
  if (appendedMessage) {
    await triggerPusherEvent(
      [inquiryChannelName(created.id), teacherInquiriesChannelName(lesson.course.teacherId)],
      "inquiry:message",
      {
        inquiryId: created.id,
        status: created.status,
        isPublicFaq: created.isPublicFaq,
        message: formatMessageDto(appendedMessage),
      },
    );
  } else {
    await triggerPusherEvent(teacherInquiriesChannelName(lesson.course.teacherId), "inquiry:created", {
      inquiryId: created.id,
      courseId: created.courseId,
      lessonId: created.lessonId,
    });
  }

  return res.status(appendedMessage ? 200 : 201).json({
    success: true,
    message: appendedMessage ? messages.inquiry.messageSent : messages.inquiry.created,
    data: {
      inquiry: summary,
      messages: created.messages.map(formatMessageDto),
    },
  });
};

// GET /api/inquiries/me/courses — student's inquiries grouped by course/subject with counts and unread badge.
export const listStudentInquiryCourses = async (req, res) => {
  const studentId = req.authUser.id;
  const rows = await prisma.lessonInquiry.findMany({
    where: { studentId },
    orderBy: { lastMessageAt: "desc" },
    include: inquiryListInclude,
  });

  const byCourse = new Map();
  for (const row of rows) {
    const summary = formatInquirySummary(row);
    const existing = byCourse.get(summary.course.id) ?? {
      courseId: summary.course.id,
      courseName: summary.course.name,
      subjectName: summary.course.subjectName,
      trackName: summary.course.trackName,
      teacherId: summary.teacher.id,
      teacherName: summary.teacher.name,
      teacherPhotoUrl: summary.teacher.photoUrl,
      totalCount: 0,
      unreadCount: 0,
      pendingCount: 0,
      lastMessageAt: summary.lastMessageAt,
    };
    existing.totalCount += 1;
    if (summary.unreadByStudent) existing.unreadCount += 1;
    if (summary.status === inquiryStatuses.PENDING) existing.pendingCount += 1;
    if (summary.lastMessageAt > existing.lastMessageAt) existing.lastMessageAt = summary.lastMessageAt;
    byCourse.set(summary.course.id, existing);
  }

  const items = [...byCourse.values()].sort((left, right) => {
    if (right.unreadCount !== left.unreadCount) return right.unreadCount - left.unreadCount;
    return right.lastMessageAt - left.lastMessageAt;
  });

  return res.status(200).json({
    success: true,
    data: {
      items,
      totalUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0),
      realtimeEnabled: isPusherConfigured(),
    },
  });
};

// GET /api/inquiries/me — paginated list of the student's inquiries (optionally filtered by course/lesson/status).
export const listStudentInquiries = async (req, res) => {
  const studentId = req.authUser.id;
  const { courseId, lessonId, status, page, pageSize } = req.validatedQuery;
  const where = {
    studentId,
    ...(courseId ? { courseId } : {}),
    ...(lessonId ? { lessonId } : {}),
    ...(status ? { status } : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.lessonInquiry.count({ where }),
    prisma.lessonInquiry.findMany({
      where,
      orderBy: { lastMessageAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: inquiryListInclude,
    }),
  ]);

  return res.status(200).json({
    success: true,
    data: {
      items: rows.map(formatInquirySummary),
      page,
      pageSize,
      total,
    },
  });
};

// GET /api/inquiries/teacher/courses — teacher's courses with pending/answered/FAQ counts + availability toggle.
export const listTeacherInquiryCourses = async (req, res) => {
  const teacherId = req.authUser.id;
  const profile = await assertApprovedTeacher(teacherId);

  const [courses, inquiries] = await Promise.all([
    prisma.course.findMany({
      where: { teacherId },
      select: {
        id: true,
        subject: { select: { id: true, name: true } },
        track: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.lessonInquiry.findMany({
      where: { teacherId },
      select: { id: true, courseId: true, status: true, isPublicFaq: true, lastMessageAt: true },
    }),
  ]);

  const statsMap = new Map();
  for (const row of inquiries) {
    const entry = statsMap.get(row.courseId) ?? {
      pendingCount: 0,
      answeredCount: 0,
      faqCount: 0,
      totalCount: 0,
      lastMessageAt: null,
    };
    entry.totalCount += 1;
    if (row.status === inquiryStatuses.PENDING) entry.pendingCount += 1;
    else entry.answeredCount += 1;
    if (row.isPublicFaq) entry.faqCount += 1;
    if (!entry.lastMessageAt || row.lastMessageAt > entry.lastMessageAt) entry.lastMessageAt = row.lastMessageAt;
    statsMap.set(row.courseId, entry);
  }

  const items = courses
    .map((course) => {
      const stats = statsMap.get(course.id) ?? {
        pendingCount: 0,
        answeredCount: 0,
        faqCount: 0,
        totalCount: 0,
        lastMessageAt: null,
      };
      return {
        courseId: course.id,
        courseName: formatCourseLabel(course),
        subjectName: course.subject?.name ?? "",
        trackName: course.track?.name ?? "",
        ...stats,
      };
    })
    .sort((left, right) => {
      if (right.pendingCount !== left.pendingCount) return right.pendingCount - left.pendingCount;
      if (right.totalCount !== left.totalCount) return right.totalCount - left.totalCount;
      return (right.lastMessageAt?.getTime() ?? 0) - (left.lastMessageAt?.getTime() ?? 0);
    });

  return res.status(200).json({
    success: true,
    data: {
      inquiriesAvailable: profile.inquiriesAvailable,
      totalPendingCount: items.reduce((sum, item) => sum + item.pendingCount, 0),
      items,
      realtimeEnabled: isPusherConfigured(),
    },
  });
};

// GET /api/inquiries/teacher — teacher's paginated inquiries filtered by course, optional lesson, and tab.
export const listTeacherInquiries = async (req, res) => {
  const teacherId = req.authUser.id;
  await assertApprovedTeacher(teacherId);
  const { courseId, lessonId, tab, page, pageSize } = req.validatedQuery;

  const tabWhere =
    tab === "pending"
      ? { status: inquiryStatuses.PENDING }
      : tab === "answered"
        ? { status: { in: [inquiryStatuses.ANSWERED, inquiryStatuses.CLOSED] } }
        : tab === "faq"
          ? { isPublicFaq: true }
          : {};

  const where = {
    teacherId,
    ...(courseId ? { courseId } : {}),
    ...(lessonId ? { lessonId } : {}),
    ...tabWhere,
  };

  const [total, rows, courseLessons] = await Promise.all([
    prisma.lessonInquiry.count({ where }),
    prisma.lessonInquiry.findMany({
      where,
      orderBy: { lastMessageAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: inquiryListInclude,
    }),
    courseId
      ? prisma.lesson.findMany({
          where: { courseId, course: { teacherId } },
          select: { id: true, title: true },
          orderBy: { createdAt: "asc" },
        })
      : Promise.resolve([]),
  ]);

  return res.status(200).json({
    success: true,
    data: {
      items: rows.map(formatInquirySummary),
      lessons: courseLessons,
      page,
      pageSize,
      total,
    },
  });
};

// PATCH /api/inquiries/teacher/availability — teacher switches between Available and Busy (10 msg/day cap).
export const updateTeacherAvailability = async (req, res) => {
  const teacherId = req.authUser.id;
  await assertApprovedTeacher(teacherId);
  const { available } = req.body;

  const updated = await prisma.teacherProfile.update({
    where: { userId: teacherId },
    data: { inquiriesAvailable: available },
    select: { inquiriesAvailable: true },
  });

  return res.status(200).json({
    success: true,
    message: messages.inquiry.availabilityUpdated,
    data: { available: updated.inquiriesAvailable },
  });
};

// GET /api/inquiries/:inquiryId — full thread + automatic read receipt broadcast.
export const getInquiryDetail = async (req, res, next) => {
  const { inquiryId } = req.validatedParams;
  const userId = req.authUser.id;
  const isTeacher = req.authUser.roles === roles.TEACHER;

  const inquiry = await prisma.lessonInquiry.findUnique({
    where: { id: inquiryId },
    include: inquiryListInclude,
  });
  if (!inquiry) return next(new AppError(messages.inquiry.notFound, 404, "INQUIRY_NOT_FOUND"));
  if (inquiry.studentId !== userId && inquiry.teacherId !== userId) {
    return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }

  const now = new Date();
  const shouldMarkRead = isTeacher
    ? !inquiry.teacherReadAt || inquiry.teacherReadAt < inquiry.lastMessageAt
    : !inquiry.studentReadAt || inquiry.studentReadAt < inquiry.lastMessageAt;

  let refreshed = inquiry;
  if (shouldMarkRead) {
    refreshed = await prisma.lessonInquiry.update({
      where: { id: inquiry.id },
      data: isTeacher ? { teacherReadAt: now } : { studentReadAt: now },
      include: inquiryListInclude,
    });
    await triggerPusherEvent(inquiryChannelName(inquiry.id), "inquiry:read", {
      inquiryId: inquiry.id,
      readerRole: isTeacher ? "teacher" : "student",
      readAt: now.toISOString(),
    });
  }

  const lessonAvailability = computeLessonAvailability(refreshed.lesson, now);
  const teacherAvailable = refreshed.teacher?.teacherProfile?.inquiriesAvailable ?? true;
  const teacherAvailability = isTeacher
    ? { available: teacherAvailable, dailyLimitWhenBusy: 10, remainingToday: null }
    : await resolveBusyQuota(refreshed.studentId, refreshed.teacherId, teacherAvailable, now);

  const canReply = isTeacher
    ? true
    : refreshed.status !== inquiryStatuses.CLOSED && lessonAvailability !== "ended";

  return res.status(200).json({
    success: true,
    data: {
      inquiry: formatInquirySummary(refreshed),
      messages: refreshed.messages.map(formatMessageDto),
      lessonAvailability,
      teacherAvailability,
      canReply,
      realtimeEnabled: isPusherConfigured(),
    },
  });
};

// POST /api/inquiries/:inquiryId/messages — student follow-up or teacher reply (text + up to 5 images).
export const sendInquiryMessage = async (req, res, next) => {
  const { inquiryId } = req.validatedParams;
  const userId = req.authUser.id;
  const isTeacher = req.authUser.roles === roles.TEACHER;
  const body = String(req.body.body || "").trim();
  const publishAsFaq = isTeacher && Boolean(req.body.publishAsFaq);
  const files = Array.isArray(req.files) ? req.files : [];
  if (!body && files.length === 0) {
    return next(new AppError(messages.inquiry.emptyMessage, 400, "VALIDATION_ERROR"));
  }

  const inquiry = await prisma.lessonInquiry.findUnique({
    where: { id: inquiryId },
    include: {
      lesson: { select: { id: true, title: true, availableFrom: true, availableUntil: true } },
      student: { select: { id: true, name: true } },
      teacher: {
        select: {
          id: true,
          name: true,
          teacherProfile: { select: { inquiriesAvailable: true } },
        },
      },
    },
  });
  if (!inquiry) return next(new AppError(messages.inquiry.notFound, 404, "INQUIRY_NOT_FOUND"));
  if (inquiry.studentId !== userId && inquiry.teacherId !== userId) {
    return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }

  const now = new Date();
  if (!isTeacher) {
    if (inquiry.status === inquiryStatuses.CLOSED) {
      return next(new AppError(messages.inquiry.closed, 400, "INQUIRY_CLOSED"));
    }
    await assertStudentLessonInquiryAccess(userId, inquiry.lessonId);
    if (computeLessonAvailability(inquiry.lesson, now) === "ended") {
      return next(new AppError(messages.inquiry.lessonEnded, 400, "LESSON_ENDED"));
    }
    const teacherAvailable = inquiry.teacher?.teacherProfile?.inquiriesAvailable ?? true;
    await assertBusyQuotaAvailable(inquiry.studentId, inquiry.teacherId, teacherAvailable, now);
  } else {
    await assertApprovedTeacher(userId);
  }

  const uploadedImages = await uploadInquiryImages(files, `noldg/inquiries/${inquiry.lessonId}`);

  let message;
  let updated;
  try {
    ({ message, updated } = await prisma.$transaction(async (tx) => {
      const createdMsg = await tx.lessonInquiryMessage.create({
        data: {
          inquiryId: inquiry.id,
          senderId: userId,
          senderRole: isTeacher ? "teacher" : "student",
          body,
          images: uploadedImages,
        },
      });
      const nextInquiry = await tx.lessonInquiry.update({
        where: { id: inquiry.id },
        data: {
          status: isTeacher ? inquiryStatuses.ANSWERED : inquiryStatuses.PENDING,
          lastMessageAt: createdMsg.createdAt,
          ...(isTeacher ? { teacherReadAt: createdMsg.createdAt } : { studentReadAt: createdMsg.createdAt }),
          ...(publishAsFaq ? { isPublicFaq: true, faqAnswerMessageId: createdMsg.id } : {}),
        },
        include: inquiryListInclude,
      });

      await fanoutNotification(
        isTeacher
          ? {
              userIds: [inquiry.studentId],
              type: "inquiry_replied",
              title: "Teacher replied to your question",
              body: `${inquiry.teacher?.name || "Teacher"} · ${inquiry.lesson.title}`,
              entityId: inquiry.id,
              eventKey: `inquiry_replied:${createdMsg.id}`,
              data: {
                inquiryId: inquiry.id,
                lessonId: inquiry.lessonId,
                courseId: inquiry.courseId,
                lessonTitle: inquiry.lesson.title,
                teacherName: inquiry.teacher?.name || "",
              },
            }
          : {
              userIds: [inquiry.teacherId],
              type: "inquiry_new",
              title: "New student question",
              body: `${inquiry.student?.name || "Student"} · ${inquiry.lesson.title}`,
              entityId: inquiry.id,
              eventKey: `inquiry_new:${createdMsg.id}`,
              data: {
                inquiryId: inquiry.id,
                lessonId: inquiry.lessonId,
                courseId: inquiry.courseId,
                lessonTitle: inquiry.lesson.title,
                studentName: inquiry.student?.name || "",
              },
            },
        tx,
      );

      return { message: createdMsg, updated: nextInquiry };
    }));
  } catch (error) {
    await cleanupUploadedInquiryImages(uploadedImages);
    throw error;
  }

  const messageDto = formatMessageDto(message);
  const summary = formatInquirySummary(updated);
  await triggerPusherEvent(
    [
      inquiryChannelName(inquiry.id),
      isTeacher
        ? studentInquiriesChannelName(inquiry.studentId)
        : teacherInquiriesChannelName(inquiry.teacherId),
    ],
    "inquiry:message",
    {
      inquiryId: inquiry.id,
      status: updated.status,
      isPublicFaq: updated.isPublicFaq,
      message: messageDto,
    },
  );

  return res.status(201).json({
    success: true,
    message: messages.inquiry.messageSent,
    data: {
      inquiry: summary,
      message: messageDto,
    },
  });
};

// PATCH /api/inquiries/:inquiryId — teacher toggles FAQ pinning or marks inquiry resolved/reopened.
export const updateInquiry = async (req, res, next) => {
  const { inquiryId } = req.validatedParams;
  const teacherId = req.authUser.id;
  await assertApprovedTeacher(teacherId);

  const inquiry = await prisma.lessonInquiry.findUnique({
    where: { id: inquiryId },
    include: {
      messages: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, senderRole: true },
      },
    },
  });
  if (!inquiry) return next(new AppError(messages.inquiry.notFound, 404, "INQUIRY_NOT_FOUND"));
  if (inquiry.teacherId !== teacherId) {
    return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }

  const data = {};
  if (req.body.status !== undefined) data.status = req.body.status;

  if (req.body.isPublicFaq === false) {
    data.isPublicFaq = false;
    data.faqAnswerMessageId = null;
  } else if (req.body.isPublicFaq === true || req.body.faqAnswerMessageId) {
    const teacherReplies = inquiry.messages.filter((msg) => msg.senderRole === "teacher");
    const chosenId = req.body.faqAnswerMessageId
      ? teacherReplies.find((msg) => msg.id === req.body.faqAnswerMessageId)?.id
      : teacherReplies.at(-1)?.id;
    if (!chosenId) {
      return next(new AppError(messages.inquiry.faqRequiresReply, 400, "FAQ_REQUIRES_TEACHER_REPLY"));
    }
    data.isPublicFaq = true;
    data.faqAnswerMessageId = chosenId;
  }

  const updated = await prisma.lessonInquiry.update({
    where: { id: inquiry.id },
    data,
    include: inquiryListInclude,
  });

  const summary = formatInquirySummary(updated);
  await triggerPusherEvent(inquiryChannelName(inquiry.id), "inquiry:updated", {
    inquiryId: inquiry.id,
    status: updated.status,
    isPublicFaq: updated.isPublicFaq,
    faqAnswerMessageId: updated.faqAnswerMessageId ?? null,
  });

  return res.status(200).json({
    success: true,
    message: messages.inquiry.updated,
    data: { inquiry: summary },
  });
};

// POST /api/inquiries/realtime-auth — authenticates private Pusher Channels subscriptions.
export const authorizeInquiryRealtime = async (req, res, next) => {
  const { socket_id: socketId, channel_name: channelName } = req.body;
  const userId = req.authUser.id;
  const role = req.authUser.roles;

  if (!isPusherConfigured()) {
    return next(new AppError("Realtime service is not configured", 503, "REALTIME_UNAVAILABLE"));
  }

  let allowed = false;
  if (channelName === teacherInquiriesChannelName(userId) && role === roles.TEACHER) {
    allowed = true;
  } else if (channelName === studentInquiriesChannelName(userId) && role === roles.STUDENT) {
    allowed = true;
  } else if (channelName.startsWith("private-inquiry-")) {
    const inquiryId = channelName.slice("private-inquiry-".length);
    if (/^[a-f0-9]{24}$/i.test(inquiryId)) {
      const row = await prisma.lessonInquiry.findUnique({
        where: { id: inquiryId },
        select: { studentId: true, teacherId: true },
      });
      allowed = Boolean(row && (row.studentId === userId || row.teacherId === userId));
    }
  }

  if (!allowed) {
    return next(new AppError(messages.user.unauthorized, 403, "FORBIDDEN"));
  }

  const authPayload = authorizePrivateChannel(socketId, channelName);
  if (!authPayload) {
    return next(new AppError("Realtime authorization failed", 400, "VALIDATION_ERROR"));
  }
  return res.status(200).json(authPayload);
};
