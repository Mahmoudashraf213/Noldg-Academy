import test from "node:test";
import assert from "node:assert/strict";
import {
  getCompanionSubjectIds,
  isSingleSpecialtySelection,
} from "../src/modules/academic/academic-specialty.js";

test("allows one subject across multiple stages, systems, and grades", () => {
  const links = [
    { trackId: "t1", subjectId: "sub-ar", subject: { name: "اللغة العربية" } },
    { trackId: "t2", subjectId: "sub-ar", subject: { name: "اللغة العربية" } },
    { trackId: "t3", subjectId: "sub-ar", subject: { name: "اللغة العربية" } },
  ];
  assert.equal(isSingleSpecialtySelection(links), true);
});

test("allows smart specialty companions (Physics + Integrated Sciences + Science, Math + Statistics, History + Social Studies)", () => {
  assert.equal(
    isSingleSpecialtySelection([
      { trackId: "prep1", subjectId: "sub-sci", subject: { name: "العلوم" } },
      { trackId: "sec1", subjectId: "sub-int", subject: { name: "العلوم المتكاملة" } },
      { trackId: "sec3", subjectId: "sub-phy", subject: { name: "الفيزياء" } },
    ]),
    true,
  );

  assert.equal(
    isSingleSpecialtySelection([
      { trackId: "lang-prep3", subjectId: "sub-lsci", subject: { name: "Science" } },
      { trackId: "lang-sec1", subjectId: "sub-lint", subject: { name: "Integrated Sciences" } },
      { trackId: "lang-sec2", subjectId: "sub-lchem", subject: { name: "Chemistry" } },
    ]),
    true,
  );

  assert.equal(
    isSingleSpecialtySelection([
      { trackId: "sec2", subjectId: "sub-math", subject: { name: "الرياضيات" } },
      { trackId: "sec3", subjectId: "sub-stat", subject: { name: "الإحصاء" } },
    ]),
    true,
  );

  assert.equal(
    isSingleSpecialtySelection([
      { trackId: "prep3", subjectId: "sub-soc", subject: { name: "الدراسات الاجتماعية" } },
      { trackId: "sec2", subjectId: "sub-hist", subject: { name: "التاريخ" } },
    ]),
    true,
  );
});

test("rejects mixing incompatible specialties even through shared foundation subjects", () => {
  assert.equal(
    isSingleSpecialtySelection([
      { trackId: "sec2", subjectId: "sub-phy", subject: { name: "الفيزياء" } },
      { trackId: "sec2", subjectId: "sub-chem", subject: { name: "الكيمياء" } },
    ]),
    false,
  );

  assert.equal(
    isSingleSpecialtySelection([
      { trackId: "prep1", subjectId: "sub-sci", subject: { name: "العلوم" } },
      { trackId: "sec2", subjectId: "sub-phy", subject: { name: "الفيزياء" } },
      { trackId: "sec2", subjectId: "sub-bio", subject: { name: "الأحياء" } },
    ]),
    false,
  );

  assert.equal(
    isSingleSpecialtySelection([
      { trackId: "sec2", subjectId: "sub-math-ar", subject: { name: "الرياضيات" } },
      { trackId: "lang-sec2", subjectId: "sub-math-en", subject: { name: "Math" } },
    ]),
    false,
  );

  assert.equal(
    isSingleSpecialtySelection([
      { trackId: "sec2", subjectId: "sub-hist", subject: { name: "التاريخ" } },
      { trackId: "sec2", subjectId: "sub-geo", subject: { name: "الجغرافيا" } },
    ]),
    false,
  );
});

test("computes companionSubjectIds cleanly from active subject map and handles custom admin subjects", () => {
  const idByName = new Map([
    ["الفيزياء", "id-phy"],
    ["العلوم المتكاملة", "id-int"],
    ["العلوم", "id-sci"],
    ["اللغة الصينية", "id-zh"],
  ]);

  assert.deepEqual(getCompanionSubjectIds("الفيزياء", idByName), ["id-int", "id-sci"]);
  assert.deepEqual(getCompanionSubjectIds("العلوم المتكاملة", idByName), ["id-sci"]);
  assert.deepEqual(getCompanionSubjectIds("اللغة الصينية", idByName), []);
});
