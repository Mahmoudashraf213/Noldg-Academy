import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import cloudinary from "../src/utils/cloud.js";
import { downloadLessonAttachment } from "../src/modules/lesson/lesson-access.controller.js";
import { attachmentId } from "../src/modules/lesson/lesson.utils.js";

test("attachment download requires the student's track and returns a bounded link", async () => {
  const originals = [prisma.lesson.findUnique, prisma.user.findUnique, prisma.course.findUnique, cloudinary.utils.private_download_url];
  const attachment = { publicId: "private/file.pdf", name: "file.pdf", format: "pdf" };
  const lesson = { id: "lesson", courseId: "course", status: "published", isFree: true, availableFrom: new Date(Date.now() - 1000), availableUntil: new Date(Date.now() + 300000), attachments: [attachment] };
  let studentTrack = "other";
  try {
    prisma.lesson.findUnique = async () => lesson;
    prisma.user.findUnique = async () => ({ trackId: studentTrack });
    prisma.course.findUnique = async () => ({ trackId: "track" });
    cloudinary.utils.private_download_url = () => "https://example.invalid/signed";
    const res = { status() { return this; }, json(body) { return body; } };
    const req = { authUser: { id: "student" }, validatedParams: { lessonId: "lesson", attachmentId: attachmentId(attachment) } };
    const next = (error) => { if (error) throw error; };
    await assert.rejects(downloadLessonAttachment(req, res, next), (error) => error.statusCode === 403);
    studentTrack = "track";
    const result = await downloadLessonAttachment(req, res, next);
    assert.equal(result.url, "https://example.invalid/signed");
    assert.ok(result.expiresAt <= lesson.availableUntil);
  } finally {
    [prisma.lesson.findUnique, prisma.user.findUnique, prisma.course.findUnique, cloudinary.utils.private_download_url] = originals;
  }
});
