import test from "node:test";
import assert from "node:assert/strict";
import { createStudyTrack } from "../src/modules/academic/academic.controller.js";

test("American diploma and Egyptian baccalaureate require secondary stage", async () => {
  for (const system of ["american_diploma", "egyptian_baccalaureate"]) {
    const req = { body: { system, stage: "preparatory", grade: 1, name: "Track" } };
    await assert.rejects(createStudyTrack(req, {}, (error) => { if (error) throw error; }), (error) => error.statusCode === 400);
  }
});
