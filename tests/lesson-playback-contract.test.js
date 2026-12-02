import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import cloudinary from "../src/utils/cloud.js";
import { startLessonPlayback } from "../src/modules/learning/learning.controller.js";

test("lesson playback issues a scoped short-lived source and masked watermark", async () => {
  const oldTransaction = prisma.$transaction;
  const oldUrl = cloudinary.utils.private_download_url;
  const now = Date.now();
  const lesson = { id: "lesson", courseId: "course", status: "published", isFree: true, availableFrom: new Date(now - 1000), availableUntil: new Date(now + 3600000), video: { publicId: "private-video", duration: 100, format: "mp4" }, prerequisiteLessonId: null };
  try {
    prisma.$transaction = async (callback) => callback({
      lesson: { findUnique: async () => lesson },
      user: { findUnique: async () => ({ trackId: "track" }) },
      course: { findUnique: async () => ({ trackId: "track" }) },
      lessonProgress: { upsert: async () => ({ durationSeconds: 100, watchedSeconds: 0, lastPosition: 0 }) },
      playbackSession: { updateMany: async () => ({ count: 0 }), create: async ({ data }) => ({ id: "session", ...data }) },
    });
    cloudinary.utils.private_download_url = (publicId, format, options) => {
      assert.equal(publicId, "private-video");
      assert.equal(options.type, "authenticated");
      return "https://example.invalid/signed";
    };
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
    const result = await startLessonPlayback({ authUser: { id: "student", name: "Student", phone: "01012345678", sessionVersion: 1, activeDeviceId: "device" }, validatedParams: { lessonId: "lesson" }, body: { playbackRate: 1 } }, res);
    assert.equal(result.sessionId, "session");
    assert.equal(result.source.method, "file");
    assert.ok(result.source.expiresAt <= lesson.availableUntil);
    assert.ok(result.source.expiresAt.getTime() - now >= 4 * 60 * 1000);
    assert.ok(result.source.expiresAt.getTime() - now <= 5 * 60 * 1000 + 5000);
    assert.ok(result.watermark.text.includes("****5678"));
    assert.ok(!JSON.stringify(result).includes("private-video"));
  } finally {
    prisma.$transaction = oldTransaction;
    cloudinary.utils.private_download_url = oldUrl;
  }
});
