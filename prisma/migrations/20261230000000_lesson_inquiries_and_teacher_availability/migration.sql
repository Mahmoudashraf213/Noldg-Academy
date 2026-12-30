-- Add teacher availability toggle and lesson inquiries + messages tables with indexes.
ALTER TABLE "teacher_profiles" ADD COLUMN IF NOT EXISTS "inquiriesAvailable" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS "lesson_inquiries" (
  "id" VARCHAR(24) NOT NULL DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 24),
  "lessonId" VARCHAR(24) NOT NULL,
  "courseId" VARCHAR(24) NOT NULL,
  "teacherId" VARCHAR(24) NOT NULL,
  "studentId" VARCHAR(24) NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'pending',
  "isPublicFaq" BOOLEAN NOT NULL DEFAULT false,
  "faqAnswerMessageId" VARCHAR(24),
  "teacherReadAt" TIMESTAMPTZ(3),
  "studentReadAt" TIMESTAMPTZ(3),
  "lastMessageAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "lesson_inquiries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lesson_inquiries_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "lesson_inquiries_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "lesson_inquiries_teacherId_fkey" FOREIGN KEY ("teacherId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "lesson_inquiries_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "lesson_inquiries_lessonId_studentId_lastMessageAt_idx" ON "lesson_inquiries"("lessonId", "studentId", "lastMessageAt" DESC);
CREATE INDEX IF NOT EXISTS "lesson_inquiries_lessonId_isPublicFaq_updatedAt_idx" ON "lesson_inquiries"("lessonId", "isPublicFaq", "updatedAt" DESC);
CREATE INDEX IF NOT EXISTS "lesson_inquiries_teacherId_status_lastMessageAt_idx" ON "lesson_inquiries"("teacherId", "status", "lastMessageAt" DESC);
CREATE INDEX IF NOT EXISTS "lesson_inquiries_teacherId_courseId_status_lastMessageAt_idx" ON "lesson_inquiries"("teacherId", "courseId", "status", "lastMessageAt" DESC);
CREATE INDEX IF NOT EXISTS "lesson_inquiries_studentId_courseId_lastMessageAt_idx" ON "lesson_inquiries"("studentId", "courseId", "lastMessageAt" DESC);
CREATE INDEX IF NOT EXISTS "lesson_inquiries_studentId_lastMessageAt_idx" ON "lesson_inquiries"("studentId", "lastMessageAt" DESC);

CREATE TABLE IF NOT EXISTS "lesson_inquiry_messages" (
  "id" VARCHAR(24) NOT NULL DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 24),
  "inquiryId" VARCHAR(24) NOT NULL,
  "senderId" VARCHAR(24) NOT NULL,
  "senderRole" VARCHAR(16) NOT NULL,
  "body" VARCHAR(2000) NOT NULL DEFAULT '',
  "images" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "lesson_inquiry_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lesson_inquiry_messages_inquiryId_fkey" FOREIGN KEY ("inquiryId") REFERENCES "lesson_inquiries"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "lesson_inquiry_messages_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "lesson_inquiry_messages_inquiryId_createdAt_id_idx" ON "lesson_inquiry_messages"("inquiryId", "createdAt" ASC, "id");
CREATE INDEX IF NOT EXISTS "lesson_inquiry_messages_senderId_createdAt_idx" ON "lesson_inquiry_messages"("senderId", "createdAt" DESC);
