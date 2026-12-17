import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "crypto";
import { prisma } from "../db/index.js";
import {
  __setBunnyFetchForTest,
  BUNNY_MAX_VIDEO_BYTES,
  BUNNY_TUS_CHUNK_BYTES,
  BUNNY_TUS_ENDPOINT,
  generateBunnyTusSignature,
  isBunnyVideoEnabled,
  signBunnyHlsUrl,
  signBunnyThumbnailUrl,
} from "../src/modules/lesson/bunny.provider.js";
import { createLessonUploadTicket, resolveLessonUpload } from "../src/modules/lesson/lesson-upload.utils.js";
import { createLessonSchema } from "../src/modules/lesson/lesson.validation.js";
import { handleBunnyWebhook, normalizeLessonChapters } from "../src/modules/lesson/lesson.controller.js";
import { deleteLessonAsset } from "../src/modules/lesson/lesson.utils.js";
import { createProtectedThumbnailUrl, createProtectedVideoSource } from "../src/modules/learning/video-delivery.utils.js";
import { refreshPlaybackSource } from "../src/modules/learning/learning.controller.js";

const ENV_KEYS = [
  "VIDEO_PROVIDER",
  "BUNNY_STREAM_LIBRARY_ID",
  "BUNNY_STREAM_API_KEY",
  "BUNNY_STREAM_CDN_HOSTNAME",
  "BUNNY_STREAM_TOKEN_KEY",
  "BUNNY_WEBHOOK_SECRET",
  "SECRET_KEY",
  "CLOUD_NAME",
  "API_KEY",
  "API_SECRET",
];

const saveEnv = () => Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const restoreEnv = (snap) => {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

test("Bunny provider auto-activates when all 4 keys are present and issues signed TUS upload tickets", async () => {
  const snap = saveEnv();
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.SECRET_KEY = "bunny-unit-test-secret-32-bytes!!";
    process.env.CLOUD_NAME = "demo";
    process.env.API_KEY = "k";
    process.env.API_SECRET = "s";

    // Disabled until all 4 Bunny keys exist
    assert.equal(isBunnyVideoEnabled(), false);
    const fallbackTicket = await createLessonUploadTicket({
      teacherId: "t1",
      courseId: "c1",
      kind: "video",
      name: "intro.mp4",
    });
    assert.equal(fallbackTicket.method, "form-post");

    // Set all 4 Bunny keys -> auto-activates without changing VIDEO_PROVIDER
    process.env.BUNNY_STREAM_LIBRARY_ID = "12345";
    process.env.BUNNY_STREAM_API_KEY = "bunny-api-secret";
    process.env.BUNNY_STREAM_CDN_HOSTNAME = "https://vz-test-123.b-cdn.net/";
    process.env.BUNNY_STREAM_TOKEN_KEY = "bunny-token-secret";
    assert.equal(isBunnyVideoEnabled(), true);

    // Explicit override to cloudinary disables Bunny
    process.env.VIDEO_PROVIDER = "cloudinary";
    assert.equal(isBunnyVideoEnabled(), false);
    delete process.env.VIDEO_PROVIDER;

    // Attachments ALWAYS stay on Cloudinary form-post even when Bunny is active
    const pdfTicket = await createLessonUploadTicket({
      teacherId: "t1",
      courseId: "c1",
      kind: "attachment",
      name: "sheet.pdf",
    });
    assert.equal(pdfTicket.method, "form-post");

    // Mock Bunny Create Video + GET Video API calls
    const guid = "550e8400-e29b-41d4-a716-446655440000";
    __setBunnyFetchForTest(async (url, init) => {
      if (init.method === "POST" && url.endsWith("/library/12345/videos")) {
        assert.equal(init.headers.AccessKey, "bunny-api-secret");
        return { ok: true, status: 200, async json() { return { guid }; } };
      }
      if (init.method === "GET" && url.endsWith(`/library/12345/videos/${guid}`)) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { guid, status: 3, length: 725.4, storageSize: 9800000, availableResolutions: "360p,480p,720p" };
          },
        };
      }
      throw new Error(`Unexpected fetch: ${init.method} ${url}`);
    });

    const tusTicket = await createLessonUploadTicket({
      teacherId: "t1",
      courseId: "c1",
      kind: "video",
      name: "lecture-1.mp4",
    });
    assert.equal(tusTicket.method, "tus");
    assert.equal(tusTicket.url, BUNNY_TUS_ENDPOINT);
    assert.equal(tusTicket.maxBytes, BUNNY_MAX_VIDEO_BYTES);
    assert.equal(tusTicket.chunkSizeBytes, BUNNY_TUS_CHUNK_BYTES);
    assert.equal(tusTicket.headers.LibraryId, "12345");
    assert.equal(tusTicket.headers.VideoId, guid);

    const expectedSig = createHash("sha256")
      .update(`12345bunny-api-secret${tusTicket.headers.AuthorizationExpire}${guid}`)
      .digest("hex");
    assert.equal(tusTicket.headers.AuthorizationSignature, expectedSig);
    assert.equal(
      generateBunnyTusSignature({
        libraryId: "12345",
        apiKey: "bunny-api-secret",
        expiresAtUnix: tusTicket.headers.AuthorizationExpire,
        videoGuid: guid,
      }),
      expectedSig
    );

    const resolved = await resolveLessonUpload(tusTicket.uploadToken, {
      teacherId: "t1",
      courseId: "c1",
      kind: "video",
    });
    assert.deepEqual(resolved, {
      provider: "bunny",
      libraryId: "12345",
      publicId: guid,
      format: "m3u8",
      status: "ready",
      duration: 725,
      bytes: 9800000,
      availableResolutions: ["360p", "480p", "720p"],
    });
  } finally {
    __setBunnyFetchForTest(null);
    restoreEnv(snap);
  }
});

test("signBunnyThumbnailUrl scopes token_path strictly to the thumbnail file and skips non-ready/expired/non-bunny videos", () => {
  const snap = saveEnv();
  try {
    process.env.BUNNY_STREAM_CDN_HOSTNAME = "vz-demo.b-cdn.net";
    process.env.BUNNY_STREAM_TOKEN_KEY = "super-token-key";
    const guid = "abcd-1234";
    const expiresAtUnix = 1800000000;
    const thumbUrl = signBunnyThumbnailUrl({ videoGuid: guid, expiresAtUnix });
    const hlsUrl = signBunnyHlsUrl({ videoGuid: guid, expiresAtUnix });
    assert.ok(thumbUrl.includes(`token_path=${encodeURIComponent(`/${guid}/thumbnail.jpg`)}`));
    assert.ok(thumbUrl.endsWith(`/${guid}/thumbnail.jpg`));
    assert.notEqual(thumbUrl.split("&")[0], hlsUrl.split("&")[0]);

    const future = new Date(Date.now() + 3600_000);
    const past = new Date(Date.now() - 60_000);
    assert.ok(
      createProtectedThumbnailUrl({ provider: "bunny", publicId: guid, status: "ready" }, future)?.endsWith(
        `/${guid}/thumbnail.jpg`
      )
    );
    assert.equal(createProtectedThumbnailUrl({ provider: "bunny", publicId: guid, status: "processing" }, future), undefined);
    assert.equal(createProtectedThumbnailUrl({ provider: "bunny", publicId: guid, status: "ready" }, past), undefined);
    assert.equal(createProtectedThumbnailUrl({ provider: "cloudinary", publicId: "c", status: "ready" }, future), undefined);
    assert.equal(createProtectedThumbnailUrl(null, future), undefined);
  } finally {
    restoreEnv(snap);
  }
});

test("signBunnyHlsUrl generates official HS256 directory token URLs and createProtectedVideoSource dispatches cleanly", () => {
  const snap = saveEnv();
  try {
    process.env.BUNNY_STREAM_CDN_HOSTNAME = "vz-demo.b-cdn.net";
    process.env.BUNNY_STREAM_TOKEN_KEY = "super-token-key";
    const guid = "abcd-1234";
    const expiresAtUnix = 1800000000;

    const url = signBunnyHlsUrl({ videoGuid: guid, expiresAtUnix });
    const expectedDigest = createHmac("sha256", "super-token-key")
      .update("/abcd-1234/")
      .update("1800000000")
      .update(Buffer.alloc(0))
      .update("token_path=/abcd-1234/")
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    assert.equal(
      url,
      `https://vz-demo.b-cdn.net/bcdn_token=HS256-${expectedDigest}&token_path=%2Fabcd-1234%2F&expires=1800000000/abcd-1234/playlist.m3u8`
    );

    const source = createProtectedVideoSource(
      { provider: "bunny", publicId: guid, duration: 600 },
      new Date(Date.now() + 3600000)
    );
    assert.equal(source.method, "hls");
    assert.match(source.url, /^https:\/\/vz-demo\.b-cdn\.net\/bcdn_token=HS256-/);
    assert.match(source.url, /\/abcd-1234\/playlist\.m3u8$/);
  } finally {
    restoreEnv(snap);
  }
});

test("Bunny webhook verifies HMAC signature, syncs lesson video status, and deleteLessonAsset deletes Bunny videos", async () => {
  const snap = saveEnv();
  const origFindFirst = prisma.lesson.findFirst;
  const origUpdate = prisma.lesson.update;
  try {
    process.env.BUNNY_STREAM_LIBRARY_ID = "999";
    process.env.BUNNY_STREAM_API_KEY = "webhook-api-key";
    process.env.BUNNY_WEBHOOK_SECRET = "shared-webhook-secret";

    const bodyObj = { VideoLibraryId: 999, VideoGuid: "vid-guid-1", Status: 3 };
    const rawBody = JSON.stringify(bodyObj);
    const validHmac = createHmac("sha256", "webhook-api-key").update(rawBody).digest("hex");

    // Unauthorized webhook rejected with 401
    let unauthorizedErr;
    await handleBunnyWebhook(
      { headers: { "x-bunnystream-signature": "bad" }, query: {}, body: bodyObj, rawBody },
      {},
      (err) => { unauthorizedErr = err; }
    );
    assert.equal(unauthorizedErr?.statusCode, 401);

    let updatedData = null;
    prisma.lesson.findFirst = async () => ({
      id: "lsn-bunny",
      video: { provider: "bunny", libraryId: "999", publicId: "vid-guid-1", status: "processing" },
    });
    prisma.lesson.update = async ({ data }) => {
      updatedData = data;
      return { id: "lsn-bunny", ...data };
    };
    let deleteCalledUrl = null;
    __setBunnyFetchForTest(async (url, init) => {
      if (init.method === "GET") {
        return {
          ok: true,
          status: 200,
          async json() {
            return { guid: "vid-guid-1", status: 3, length: 1800, availableResolutions: "360p,720p,1080p" };
          },
        };
      }
      if (init.method === "DELETE") {
        deleteCalledUrl = url;
        return { ok: true, status: 200 };
      }
      throw new Error(`Unexpected ${init.method}`);
    });

    const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return b; } };
    await handleBunnyWebhook(
      { headers: { "x-bunnystream-signature": validHmac }, query: {}, body: bodyObj, rawBody },
      res,
      (err) => { if (err) throw err; }
    );
    assert.equal(res.code, 200);
    assert.equal(res.body.matched, true);
    assert.equal(res.body.status, "ready");
    assert.equal(updatedData.video.duration, 1800);
    assert.deepEqual(updatedData.video.availableResolutions, ["360p", "720p", "1080p"]);

    await deleteLessonAsset({ provider: "bunny", libraryId: "999", publicId: "vid-guid-1" }, "video");
    assert.equal(deleteCalledUrl, "https://video.bunnycdn.com/library/999/videos/vid-guid-1");
  } finally {
    __setBunnyFetchForTest(null);
    prisma.lesson.findFirst = origFindFirst;
    prisma.lesson.update = origUpdate;
    restoreEnv(snap);
  }
});

test("lesson chapters validate, sort ascending, reject duplicates and out-of-range timestamps", () => {
  const valid = createLessonSchema.validate({
    title: "Physics Lesson 1",
    type: "recorded",
    chapters: [
      { title: "Exam Ideas", startSeconds: 900 },
      { title: "Introduction", startSeconds: 0 },
    ],
  });
  assert.equal(valid.error, undefined);

  const duplicate = createLessonSchema.validate({
    title: "Physics Lesson 1",
    type: "recorded",
    chapters: [
      { title: "Part A", startSeconds: 60 },
      { title: "Part B", startSeconds: 60 },
    ],
  });
  assert.ok(duplicate.error);

  const sorted = normalizeLessonChapters(
    [
      { title: "  Solved Examples ", startSeconds: 420 },
      { title: "Concept", startSeconds: 0 },
    ],
    600
  );
  assert.deepEqual(sorted, [
    { title: "Concept", startSeconds: 0 },
    { title: "Solved Examples", startSeconds: 420 },
  ]);

  assert.throws(
    () => normalizeLessonChapters([{ title: "Past End", startSeconds: 600 }], 600),
    (err) => err.statusCode === 400 && err.code === "CHAPTER_OUT_OF_RANGE"
  );
});

test("refreshPlaybackSource issues a fresh no-store signed HLS source for an active playback session", async () => {
  const snap = saveEnv();
  const origSessionFind = prisma.playbackSession.findFirst;
  const origLessonFind = prisma.lesson.findUnique;
  const origUserFind = prisma.user.findUnique;
  const origCourseFind = prisma.course.findUnique;

  try {
    process.env.BUNNY_STREAM_CDN_HOSTNAME = "vz-live.b-cdn.net";
    process.env.BUNNY_STREAM_TOKEN_KEY = "refresh-token-key";
    const now = new Date();
    prisma.playbackSession.findFirst = async () => ({
      id: "sess-refresh",
      studentId: "stu-1",
      lessonId: "lsn-1",
      videoPublicId: "bunny-guid-99",
      durationSeconds: 3600,
      authSessionVersion: 2,
      deviceId: "dev-1",
      status: "active",
      expiresAt: new Date(now.getTime() + 180000),
    });
    prisma.lesson.findUnique = async () => ({
      id: "lsn-1",
      courseId: "c-1",
      status: "published",
      isFree: true,
      availableFrom: new Date(now.getTime() - 60000),
      availableUntil: new Date(now.getTime() + 7200000),
      video: { provider: "bunny", publicId: "bunny-guid-99", duration: 3600, status: "ready" },
      prerequisiteLessonId: null,
    });
    prisma.user.findUnique = async () => ({ trackId: "tr-1" });
    prisma.course.findUnique = async () => ({ trackId: "tr-1" });

    const headers = {};
    const res = {
      setHeader(k, v) { headers[k] = v; },
      status(c) { this.code = c; return this; },
      json(b) { this.body = b; return b; },
    };
    await refreshPlaybackSource(
      {
        authUser: { id: "stu-1", sessionVersion: 2, activeDeviceId: "dev-1" },
        validatedParams: { sessionId: "sess-refresh" },
      },
      res
    );
    assert.equal(res.code, 200);
    assert.match(headers["Cache-Control"], /no-store/);
    assert.equal(res.body.sessionId, "sess-refresh");
    assert.equal(res.body.source.method, "hls");
    assert.match(res.body.source.url, /\/bunny-guid-99\/playlist\.m3u8$/);
  } finally {
    prisma.playbackSession.findFirst = origSessionFind;
    prisma.lesson.findUnique = origLessonFind;
    prisma.user.findUnique = origUserFind;
    prisma.course.findUnique = origCourseFind;
    restoreEnv(snap);
  }
});
