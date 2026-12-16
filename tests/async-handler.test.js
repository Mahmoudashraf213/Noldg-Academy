import test from "node:test";
import assert from "node:assert/strict";
import { asyncHandler } from "../src/middleware/asyncHandler.js";

const runError = async (err) => {
  let captured;
  const handler = asyncHandler(async () => {
    throw err;
  });
  await handler({ baseUrl: "/api/teachers" }, {}, (nextErr) => {
    captured = nextErr;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return captured;
};

test("asyncHandler maps Prisma 7 adapter-pg P2002 phone constraint to PHONE_TAKEN", async () => {
  const err = await runError({
    code: "P2002",
    meta: { driverAdapterError: { cause: { constraint: { fields: ["phone"] } } } },
  });
  assert.equal(err.statusCode, 409);
  assert.equal(err.code, "PHONE_TAKEN");
});

test("asyncHandler maps non-phone P2002 and P2003 to distinct conflict codes", async () => {
  const dup = await runError({
    code: "P2002",
    meta: { target: ["trackId", "subjectId"] },
  });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.code, "DUPLICATE_RECORD");

  const fk = await runError({ code: "P2003" });
  assert.equal(fk.statusCode, 409);
  assert.equal(fk.code, "RELATED_RECORDS");
});
