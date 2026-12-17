import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "stream";

process.env.NODE_ENV = "test";
process.env.SECRET_KEY = process.env.SECRET_KEY || "test-secret-key-at-least-32-characters-long";

const {
  __setColdArchiveDriverForTest,
  buildLessonArchiveKey,
  getColdArchiveConfig,
  isColdArchiveConfigured,
} = await import("../src/utils/cold-archive.provider.js");

const {
  __setBunnyFetchForTest,
  createBunnyCollection,
  createBunnyVideoSlot,
  fetchBunnyVideoFromUrl,
} = await import("../src/modules/lesson/bunny.provider.js");

const {
  buildCourseCollectionName,
  cleanupExpiredLessonVideos,
  ensureCourseBunnyCollection,
} = await import("../src/modules/lesson/lesson.utils.js");

const {
  downloadLessonVideoArchive,
  getTeacherLessonById,
  restoreLessonVideoArchive,
} = await import("../src/modules/lesson/lesson.controller.js");

const { Course, Lesson, TeacherProfile, prisma } = await import("../db/index.js");

const ENV_KEYS = [
  "VIDEO_PROVIDER",
  "BUNNY_STREAM_LIBRARY_ID",
  "BUNNY_STREAM_API_KEY",
  "BUNNY_STREAM_CDN_HOSTNAME",
  "BUNNY_STREAM_TOKEN_KEY",
  "BUNNY_STREAM_STORAGE_ZONE",
  "BUNNY_STREAM_STORAGE_KEY",
  "ARCHIVE_S3_ENDPOINT",
  "ARCHIVE_S3_BUCKET",
  "ARCHIVE_S3_ACCESS_KEY",
  "ARCHIVE_S3_SECRET_KEY",
  "ARCHIVE_S3_REGION",
  "ARCHIVE_S3_PREFIX",
  "VIDEO_COLD_ARCHIVE_ENABLED",
];

const withEnv = async (overrides, fn) => {
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, overrides);
  try {
    await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    __setBunnyFetchForTest(null);
    __setColdArchiveDriverForTest(null);
  }
};

const createMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

test("cold archive auto-activates only when all 4 S3 keys exist and detects Backblaze B2 & Cloudflare R2", async () => {
  await withEnv({}, async () => {
    assert.equal(isColdArchiveConfigured(), false);
  });

  await withEnv(
    {
      ARCHIVE_S3_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com",
      ARCHIVE_S3_BUCKET: "noldg-archive-bucket",
      ARCHIVE_S3_ACCESS_KEY: "b2-key",
      ARCHIVE_S3_SECRET_KEY: "b2-secret",
    },
    async () => {
      assert.equal(isColdArchiveConfigured(), true);
      const cfg = getColdArchiveConfig();
      assert.equal(cfg.provider, "backblaze-b2");
      assert.equal(cfg.region, "eu-central-003");
    }
  );

  await withEnv(
    {
      ARCHIVE_S3_ENDPOINT: "https://abc123.r2.cloudflarestorage.com",
      ARCHIVE_S3_BUCKET: "noldg-r2",
      ARCHIVE_S3_ACCESS_KEY: "r2-key",
      ARCHIVE_S3_SECRET_KEY: "r2-secret",
    },
    async () => {
      assert.equal(isColdArchiveConfigured(), true);
      const cfg = getColdArchiveConfig();
      assert.equal(cfg.provider, "cloudflare-r2");
      assert.equal(cfg.region, "auto");
    }
  );

  await withEnv(
    {
      ARCHIVE_S3_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com",
      ARCHIVE_S3_BUCKET: "noldg-archive-bucket",
      ARCHIVE_S3_ACCESS_KEY: "b2-key",
      ARCHIVE_S3_SECRET_KEY: "b2-secret",
      VIDEO_COLD_ARCHIVE_ENABLED: "false",
    },
    async () => {
      assert.equal(isColdArchiveConfigured(), false);
    }
  );
});

test("buildLessonArchiveKey produces human-readable Arabic/English folder trees and blocks path traversal", () => {
  const key = buildLessonArchiveKey({
    teacherName: "أستاذ أحمد/محمد",
    teacherId: "507f1f77bcf86cd799439011",
    trackName: "2 ثانوي عام",
    subjectName: "رياضيات",
    courseId: "507f1f77bcf86cd799439022",
    lessonTitle: "../الحصة الأولى: النهايات?",
    lessonId: "507f1f77bcf86cd799439033",
    extension: "MP4",
    prefix: "noldg-archive",
  });

  assert.equal(
    key,
    "noldg-archive/أستاذ أحمد محمد (439011)/2 ثانوي عام - رياضيات (439022)/الحصة الأولى النهايات (439033).mp4"
  );
  assert.equal(key.includes(".."), false);
});

test("Bunny Collections API organizes course uploads and forwards collectionId into video slots", async () => {
  const calls = [];
  await withEnv(
    {
      BUNNY_STREAM_LIBRARY_ID: "424242",
      BUNNY_STREAM_API_KEY: "bunny-key-secret",
      BUNNY_STREAM_CDN_HOSTNAME: "vz-test.b-cdn.net",
      BUNNY_STREAM_TOKEN_KEY: "token-key-secret",
    },
    async () => {
      __setBunnyFetchForTest(async (url, options) => {
        calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : null });
        if (url.endsWith("/collections")) {
          return { ok: true, status: 200, json: async () => ({ guid: "col-guid-1" }) };
        }
        return { ok: true, status: 200, json: async () => ({ guid: "vid-guid-9" }) };
      });

      const colId = await createBunnyCollection({ name: "أستاذ أحمد - 2 ثانوي - رياضيات" });
      assert.equal(colId, "col-guid-1");

      const slot = await createBunnyVideoSlot({ title: "الحصة 1", collectionId: colId });
      assert.equal(slot.guid, "vid-guid-9");
      assert.equal(calls[1].body.collectionId, "col-guid-1");

      const origCourseFind = Course.findUnique;
      const origCourseUpdate = Course.update;
      let savedCollectionId = null;
      Course.findUnique = async () => ({
        id: "course-1",
        bunnyCollectionId: null,
        teacher: { name: "أستاذ أحمد" },
        track: { name: "2 ثانوي" },
        subject: { name: "رياضيات" },
      });
      Course.update = async ({ data }) => {
        savedCollectionId = data.bunnyCollectionId;
        return { id: "course-1", bunnyCollectionId: savedCollectionId };
      };
      try {
        assert.equal(
          buildCourseCollectionName({
            teacher: { name: "أستاذ أحمد" },
            track: { name: "2 ثانوي" },
            subject: { name: "رياضيات" },
          }),
          "أستاذ أحمد - 2 ثانوي - رياضيات"
        );
        const ensured = await ensureCourseBunnyCollection({ id: "course-1" });
        assert.equal(ensured, "col-guid-1");
        assert.equal(savedCollectionId, "col-guid-1");
        // Cached collectionId skips API calls
        const cached = await ensureCourseBunnyCollection({ id: "course-1", bunnyCollectionId: "col-existing" });
        assert.equal(cached, "col-existing");
      } finally {
        Course.findUnique = origCourseFind;
        Course.update = origCourseUpdate;
      }
    }
  );
});

test("cleanupExpiredLessonVideos archives to cold storage before deleting, and NEVER deletes if archiving fails", async () => {
  await withEnv(
    {
      BUNNY_STREAM_LIBRARY_ID: "424242",
      BUNNY_STREAM_API_KEY: "bunny-key-secret",
      BUNNY_STREAM_CDN_HOSTNAME: "vz-test.b-cdn.net",
      BUNNY_STREAM_TOKEN_KEY: "token-key-secret",
      BUNNY_STREAM_STORAGE_ZONE: "vz-storage",
      BUNNY_STREAM_STORAGE_KEY: "storage-key",
      ARCHIVE_S3_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com",
      ARCHIVE_S3_BUCKET: "noldg-archive",
      ARCHIVE_S3_ACCESS_KEY: "b2-key",
      ARCHIVE_S3_SECRET_KEY: "b2-secret",
    },
    async () => {
      const expiredLesson = {
        id: "507f1f77bcf86cd799439055",
        courseId: "507f1f77bcf86cd799439044",
        title: "الحصة الأولى",
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
        availableUntil: new Date("2026-01-02T00:00:00.000Z"),
        video: { provider: "bunny", libraryId: "424242", publicId: "bunny-vid-1", duration: 1800 },
        videoArchive: null,
        course: {
          id: "507f1f77bcf86cd799439044",
          teacherId: "507f1f77bcf86cd799439011",
          teacher: { name: "أستاذ أحمد" },
          track: { name: "2 ثانوي عام" },
          subject: { name: "رياضيات" },
        },
      };

      __setBunnyFetchForTest(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => "video/mp4" },
        body: Readable.from([Buffer.from("fake-mp4-binary")]),
      }));

      const origSettings = prisma.platformSettings;
      const origFindMany = Lesson.findMany;
      const origTx = prisma.$transaction;

      let archivedUploads = [];
      let txUpdates = [];
      let queuedCleanups = [];

      prisma.platformSettings = { findUnique: async () => ({ videoRetentionDays: 7 }) };
      Lesson.findMany = async () => [expiredLesson];
      prisma.$transaction = async (fn) =>
        fn({
          lesson: {
            updateMany: async (args) => {
              txUpdates.push(args);
              return { count: 1 };
            },
          },
          mediaCleanupTask: {
            create: async (args) => {
              queuedCleanups.push(args);
              return { id: "task-1" };
            },
          },
        });

      try {
        // 1. Fail-safe test: archive error MUST prevent video deletion!
        __setColdArchiveDriverForTest({
          upload: async () => {
            throw new Error("Backblaze B2 temporarily unavailable");
          },
        });
        await cleanupExpiredLessonVideos();
        assert.equal(txUpdates.length, 0);
        assert.equal(queuedCleanups.length, 0);

        // 2. Success test: archives with organized folder key, saves videoArchive, then queues Bunny deletion!
        __setColdArchiveDriverForTest({
          upload: async ({ key, contentType }) => {
            archivedUploads.push({ key, contentType });
            return {
              provider: "backblaze-b2",
              bucket: "noldg-archive",
              key,
              sizeBytes: 15,
              contentType,
              archivedAt: "2026-12-08T16:00:00.000Z",
              status: "archived",
            };
          },
        });
        await cleanupExpiredLessonVideos();
        assert.equal(archivedUploads.length, 1);
        assert.match(archivedUploads[0].key, /أستاذ أحمد.*2 ثانوي عام - رياضيات.*الحصة الأولى.*\.mp4$/);
        assert.equal(txUpdates.length, 1);
        assert.equal(txUpdates[0].data.videoArchive.status, "archived");
        assert.equal(txUpdates[0].data.videoArchive.sourcePublicId, "bunny-vid-1");
        assert.equal(queuedCleanups.length, 1);
        assert.equal(queuedCleanups[0].data.asset.publicId, "bunny-vid-1");
      } finally {
        prisma.platformSettings = origSettings;
        Lesson.findMany = origFindMany;
        prisma.$transaction = origTx;
      }
    }
  );
});

test("restoreLessonVideoArchive and downloadLessonVideoArchive handle server-to-server restore and signed downloads", async () => {
  await withEnv(
    {
      BUNNY_STREAM_LIBRARY_ID: "424242",
      BUNNY_STREAM_API_KEY: "bunny-key-secret",
      BUNNY_STREAM_CDN_HOSTNAME: "vz-test.b-cdn.net",
      BUNNY_STREAM_TOKEN_KEY: "token-key-secret",
      ARCHIVE_S3_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com",
      ARCHIVE_S3_BUCKET: "noldg-archive",
      ARCHIVE_S3_ACCESS_KEY: "b2-key",
      ARCHIVE_S3_SECRET_KEY: "b2-secret",
    },
    async () => {
      const bunnyCalls = [];
      __setBunnyFetchForTest(async (url, options) => {
        bunnyCalls.push({ url, body: options.body ? JSON.parse(options.body) : null });
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, id: "restored-bunny-guid-77" }),
        };
      });
      __setColdArchiveDriverForTest({
        signDownload: async ({ key, asAttachment }) => ({
          url: `https://b2.signed.test/${encodeURIComponent(key)}?dl=${asAttachment ? "1" : "0"}`,
          expiresAt: "2026-12-08T17:00:00.000Z",
        }),
      });

      const directFetch = await fetchBunnyVideoFromUrl({
        sourceUrl: "https://b2.signed.test/file.mp4",
        title: "Restored",
        collectionId: "col-9",
      });
      assert.equal(directFetch.publicId, "restored-bunny-guid-77");
      assert.match(bunnyCalls[0].url, /videos\/fetch\?collectionId=col-9$/);

      const origTeacherProfile = TeacherProfile.findFirst;
      const origCourseFindFirst = Course.findFirst;
      const origCourseFindUnique = Course.findUnique;
      const origLessonFindUnique = Lesson.findUnique;
      const origLessonUpdate = Lesson.update;
      const origProductAccess = prisma.productAccess;

      const archivedLesson = {
        id: "lesson-arch-1",
        courseId: "course-1",
        title: "الحصة المؤرشفة",
        attachments: [],
        chapters: [],
        video: null,
        videoArchive: {
          provider: "backblaze-b2",
          bucket: "noldg-archive",
          key: "noldg-archive/teacher/course/lesson.mp4",
          sizeBytes: 512000,
          duration: 1200,
          originalFormat: "mp4",
          archivedAt: "2026-12-01T10:00:00.000Z",
          status: "archived",
        },
      };

      TeacherProfile.findFirst = async () => ({ id: "tp-1", approvalStatus: "approved" });
      Course.findFirst = async () => ({ id: "course-1", teacherId: "teacher-1", bunnyCollectionId: "col-9" });
      Course.findUnique = async () => ({ id: "course-1", teacherId: "teacher-1", bunnyCollectionId: "col-9" });
      Lesson.findUnique = async () => archivedLesson;
      Lesson.update = async ({ data }) => ({ ...archivedLesson, ...data });
      prisma.productAccess = { findMany: async () => [] };

      try {
        // 1. Download signed archive link
        const dlRes = createMockRes();
        let dlErr = null;
        await downloadLessonVideoArchive(
          { authUser: { id: "teacher-1", role: "teacher" }, validatedParams: { lessonId: "lesson-arch-1" } },
          dlRes,
          (err) => { dlErr = err; }
        );
        assert.equal(dlErr, null);
        assert.equal(dlRes.statusCode, 200);
        assert.match(dlRes.body.data.url, /dl=1$/);
        assert.equal(dlRes.body.data.sizeBytes, 512000);

        // 2. Restore server-to-server into Bunny Stream
        const restoreRes = createMockRes();
        let restoreErr = null;
        await restoreLessonVideoArchive(
          { authUser: { id: "teacher-1", role: "teacher" }, validatedParams: { lessonId: "lesson-arch-1" } },
          restoreRes,
          (err) => { restoreErr = err; }
        );
        assert.equal(restoreErr, null);
        assert.equal(restoreRes.statusCode, 200);
        assert.equal(restoreRes.body.data.videoState, "processing");
        assert.equal(restoreRes.body.data.video.publicId, "restored-bunny-guid-77");
        assert.equal(restoreRes.body.data.videoArchive.status, "restoring");

        // 3. Guard: plain admin is rejected (only owning teacher or super_admin allowed)
        let forbiddenErr = null;
        await downloadLessonVideoArchive(
          { authUser: { id: "admin-1", role: "admin" }, validatedParams: { lessonId: "lesson-arch-1" } },
          createMockRes(),
          (err) => { forbiddenErr = err; }
        );
        assert.equal(forbiddenErr?.statusCode, 403);
        assert.equal(forbiddenErr?.code, "FORBIDDEN");

        // 4. Guard: super_admin cannot restore when an active video already exists
        Lesson.findUnique = async () => ({
          ...archivedLesson,
          video: { provider: "bunny", publicId: "already-live", status: "ready", duration: 1200 },
        });
        let conflictErr = null;
        await restoreLessonVideoArchive(
          { authUser: { id: "super-1", role: "super_admin" }, validatedParams: { lessonId: "lesson-arch-1" } },
          createMockRes(),
          (err) => { conflictErr = err; }
        );
        assert.equal(conflictErr?.statusCode, 409);
        assert.equal(conflictErr?.code, "VIDEO_ALREADY_ACTIVE");

        // 5. Regression: unarchived Prisma lesson with videoArchive: null must omit videoArchive from JSON response
        Lesson.findUnique = async () => ({
          ...archivedLesson,
          video: { provider: "bunny", publicId: "live-1", status: "ready", duration: 120 },
          videoArchive: null,
        });
        const teacherRes = createMockRes();
        let teacherErr = null;
        await getTeacherLessonById(
          { authUser: { id: "teacher-1", role: "teacher" }, validatedParams: { lessonId: "lesson-arch-1" } },
          teacherRes,
          (err) => { teacherErr = err; }
        );
        assert.equal(teacherErr, null);
        assert.equal(teacherRes.statusCode, 200);
        assert.equal(Object.prototype.hasOwnProperty.call(teacherRes.body.data, "videoArchive"), false);
      } finally {
        TeacherProfile.findFirst = origTeacherProfile;
        Course.findFirst = origCourseFindFirst;
        Course.findUnique = origCourseFindUnique;
        Lesson.findUnique = origLessonFindUnique;
        Lesson.update = origLessonUpdate;
        prisma.productAccess = origProductAccess;
      }
    }
  );
});
