import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db/index.js";
import { register, updateUserProfile } from "../src/modules/auth/auth.controller.js";
import { registerSchema, registrationOptionsSchema } from "../src/modules/auth/auth.validation.js";
import { getStudentProducts } from "../src/modules/product/product.controller.js";
import { getStudentProductsSchema } from "../src/modules/product/product.validation.js";

process.env.PASSWORD_RESET_SECRET = "unit-test-secret-".repeat(4);
process.env.RESEND_API_KEY = "test-key";
process.env.EMAIL_FROM = "test@example.com";

const response = () => ({ status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return body; } });
const next = (error) => { if (error) throw error; };
const trackId = "1234567890abcdef12345678";

test("student registration requires a track and accepts only preparatory or secondary choices", () => {
  const body = { name: "Student", email: "student@example.com", phone: "01012345678", password: "Before123!" };
  assert.ok(registerSchema.validate(body).error);
  assert.equal(registerSchema.validate({ ...body, trackId }).error, undefined);
  assert.ok(registerSchema.validate({ ...body, trackId: "invalid" }).error);
  assert.ok(registrationOptionsSchema.validate({ stage: "primary" }).error);
  assert.ok(registrationOptionsSchema.validate({ grade: 4 }).error);
  assert.ok(registrationOptionsSchema.validate({ system: "unknown" }).error);
  for (const stage of ["preparatory", "secondary"]) {
    for (const system of ["general", "languages", "al_azhar", "egyptian_baccalaureate", "american_diploma"]) {
      assert.equal(registrationOptionsSchema.validate({ stage, system, grade: 1 }).error, undefined);
    }
  }
});

test("registration saves the selected active track and rejects unavailable tracks", async () => {
  const originalUser = prisma.user.findFirst;
  const originalTrack = prisma.studyTrack.findFirst;
  const originalTransaction = prisma.$transaction;
  const request = { body: { name: "Student", email: "student@example.com", phone: "01012345678", password: "Before123!", trackId } };
  let selected = { id: trackId };
  try {
    prisma.user.findFirst = async () => null;
    prisma.studyTrack.findFirst = async ({ where }) => {
      assert.equal(where.id, trackId);
      assert.equal(where.isActive, true);
      return selected;
    };
    prisma.$transaction = async (callback) => callback({
      emailOtp: { upsert: async () => ({}) },
      user: {
        create: async ({ data }) => { assert.equal(data.trackId, trackId); return { id: "student", ...data }; },
        findMany: async () => [],
      },
    });
    const res = response();
    await register(request, res, next);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.data.trackId, trackId);
    assert.equal(res.body.data.password, undefined);
    selected = null;
    await assert.rejects(register(request, response(), next), (error) => error.statusCode === 404);
  } finally {
    prisma.user.findFirst = originalUser;
    prisma.studyTrack.findFirst = originalTrack;
    prisma.$transaction = originalTransaction;
  }
});

test("only students may set their academic track through profile updates", async () => {
  const originalFind = prisma.user.findUnique;
  try {
    prisma.user.findUnique = async () => ({ id: "admin", roles: "admin" });
    await assert.rejects(updateUserProfile({ authUser: { id: "admin" }, body: { trackId } }, response(), next), (error) => error.statusCode === 403);
  } finally { prisma.user.findUnique = originalFind; }
});

test("student product catalog requires a saved track and cannot override it with query parameters", async () => {
  const originalFindUser = prisma.user.findUnique;
  const originalProducts = prisma.product.findMany;
  const originalCount = prisma.product.count;
  let selected = null;
  try {
    prisma.user.findUnique = async () => selected;
    const request = { authUser: { id: "student" }, validatedQuery: { page: 1, limit: 20 } };
    await assert.rejects(getStudentProducts(request, response(), next), (error) => error.statusCode === 409);
    selected = { trackId };
    prisma.product.findMany = async ({ where }) => {
      assert.equal(where.course.is.trackId, trackId);
      assert.equal(where.isActive, true);
      assert.equal(where.course.is.track.is.isActive, true);
      assert.equal(where.course.is.teacher.is.teacherProfile.is.approvalStatus, "approved");
      return [];
    };
    prisma.product.count = async () => 0;
    const res = response();
    await getStudentProducts(request, res, next);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data, []);
    assert.equal(res.body.count, 0);
    for (const query of [{ trackId }, { stage: "secondary" }, { system: "general" }, { grade: 2 }]) {
      assert.ok(getStudentProductsSchema.validate(query).error);
    }
  } finally {
    prisma.user.findUnique = originalFindUser;
    prisma.product.findMany = originalProducts;
    prisma.product.count = originalCount;
  }
});
