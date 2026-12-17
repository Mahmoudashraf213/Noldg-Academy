import test from "node:test";
import assert from "node:assert/strict";
import { Lesson, prisma } from "../db/index.js";
import { getAdminArchives, runAdminArchiveJob } from "../src/modules/admin/archive.controller.js";
import { __setBunnyFetchForTest, downloadBunnyOriginalStream } from "../src/modules/lesson/bunny.provider.js";
import { resolveArchiveBatchLimit } from "../src/modules/lesson/lesson.utils.js";

const createMockRes = () => ({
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
});

const withEnv = async (overrides, fn) => {
  const prev = {};
  for (const [key, value] of Object.entries(overrides)) {
    prev[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

test("resolveArchiveBatchLimit defaults to 2 and clamps to 1..5", () => {
  assert.equal(resolveArchiveBatchLimit(undefined), 2);
  assert.equal(resolveArchiveBatchLimit("0"), 2);
  assert.equal(resolveArchiveBatchLimit("invalid"), 2);
  assert.equal(resolveArchiveBatchLimit(1), 1);
  assert.equal(resolveArchiveBatchLimit(99), 5);
});

test("downloadBunnyOriginalStream forwards Referer and optional x-noldg-archive-key header", async () => {
  const seenHeaders = [];
  __setBunnyFetchForTest(async (url, opts = {}) => {
    if (String(url).includes("/videos/")) {
      return { ok: true, status: 200, json: async () => ({ guid: "vid-1", status: 4, availableResolutions: "720p" }) };
    }
    seenHeaders.push(opts.headers || {});
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); } }),
      headers: new Headers({ "content-type": "video/mp4" }),
    };
  });
  try {
    await withEnv(
      {
        BUNNY_STREAM_LIBRARY_ID: "845580",
        BUNNY_STREAM_API_KEY: "api-key",
        BUNNY_STREAM_CDN_HOSTNAME: "vz-test.b-cdn.net",
        BUNNY_STREAM_TOKEN_KEY: "tok-key",
        BUNNY_ARCHIVE_HEADER_SECRET: "edge-secret-123",
        BUNNY_STREAM_STORAGE_ZONE: undefined,
        BUNNY_STREAM_STORAGE_KEY: undefined,
        CLIENT_ORIGIN: "https://noldg-academy-eg.pages.dev,https://localhost",
      },
      async () => {
        const result = await downloadBunnyOriginalStream("vid-1");
        assert.equal(result.extension, "mp4");
        assert.equal(seenHeaders[0]?.Referer, "https://noldg-academy-eg.pages.dev/");
        assert.equal(seenHeaders[0]?.["x-noldg-archive-key"], "edge-secret-123");
      }
    );
  } finally {
    __setBunnyFetchForTest(null);
  }
});

test("getAdminArchives returns summary, safe config (no secrets), teacher folders, and filters", async () => {
  const origFindMany = Lesson.findMany;
  const origCount = Lesson.count;
  const origSettings = prisma.platformSettings;
  let countCall = 0;

  Lesson.findMany = async () => [
    {
      id: "l-1",
      title: "الحصة الأولى - جبر",
      courseId: "c-1",
      availableUntil: new Date("2026-10-01T00:00:00Z"),
      video: null,
      videoArchive: {
        status: "archived",
        provider: "backblaze-b2",
        key: "noldg-archive/أحمد علي (t-0001)/الأول الثانوي - رياضيات (c-0001)/الحصة الأولى (l-0001).mp4",
        sizeBytes: 2000,
        archivedAt: "2026-11-02T10:00:00.000Z",
      },
      course: {
        id: "c-1",
        teacherId: "t-1",
        teacher: { name: "أحمد علي" },
        track: { name: "الأول الثانوي" },
        subject: { name: "رياضيات" },
      },
    },
    {
      id: "l-2",
      title: "الفيزياء الحديثة",
      courseId: "c-2",
      availableUntil: new Date("2026-10-10T00:00:00Z"),
      video: { provider: "bunny", publicId: "b-2", status: "processing" },
      videoArchive: {
        status: "restoring",
        provider: "backblaze-b2",
        key: "noldg-archive/منى حسن (t-0002)/الثالث الثانوي - فيزياء (c-0002)/الفيزياء (l-0002).mp4",
        sizeBytes: 5000,
        archivedAt: "2026-11-10T10:00:00.000Z",
      },
      course: {
        id: "c-2",
        teacherId: "t-2",
        teacher: { name: "منى حسن" },
        track: { name: "الثالث الثانوي" },
        subject: { name: "فيزياء" },
      },
    },
  ];
  Lesson.count = async () => {
    countCall += 1;
    return countCall === 1 ? 3 : 4;
  };
  prisma.platformSettings = { findUnique: async () => ({ videoRetentionDays: 14 }) };

  try {
    await withEnv(
      {
        ARCHIVE_S3_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com",
        ARCHIVE_S3_BUCKET: "noldg-video-archive",
        ARCHIVE_S3_ACCESS_KEY: "super-secret-id",
        ARCHIVE_S3_SECRET_KEY: "super-secret-key",
        VIDEO_COLD_ARCHIVE_ENABLED: undefined,
      },
      async () => {
        const res = createMockRes();
        await getAdminArchives({ validatedQuery: { status: "all", search: "جبر", page: 1, limit: 10 } }, res);
        assert.equal(res.statusCode, 200);
        const { config, summary, teachers, items, pagination } = res.body.data;
        assert.equal(config.enabled, true);
        assert.equal(config.provider, "backblaze-b2");
        assert.equal(config.videoRetentionDays, 14);
        assert.equal("accessKeyId" in config, false);
        assert.equal("secretAccessKey" in config, false);
        assert.equal(summary.archivedCount, 1);
        assert.equal(summary.restoringCount, 1);
        assert.equal(summary.totalSizeBytes, 7000);
        assert.equal(summary.pendingArchiveCount, 3);
        assert.equal(summary.expiringSoonCount, 4);
        assert.equal(teachers.length, 2);
        assert.equal(items.length, 1);
        assert.equal(items[0].lessonId, "l-1");
        assert.equal(pagination.total, 1);
      }
    );
  } finally {
    Lesson.findMany = origFindMany;
    Lesson.count = origCount;
    prisma.platformSettings = origSettings;
  }
});

test("runAdminArchiveJob rejects with 503 when cold archive is unconfigured", async () => {
  await withEnv(
    {
      ARCHIVE_S3_ENDPOINT: undefined,
      ARCHIVE_S3_BUCKET: undefined,
      ARCHIVE_S3_ACCESS_KEY: undefined,
      ARCHIVE_S3_SECRET_KEY: undefined,
    },
    async () => {
      let err = null;
      await runAdminArchiveJob({}, createMockRes(), (e) => { err = e; });
      assert.equal(err?.statusCode, 503);
      assert.equal(err?.code, "ARCHIVE_PROVIDER_UNCONFIGURED");
    }
  );
});
