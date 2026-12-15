// Centralized smart single-specialty rules shared by catalog responses and teacher offering validation.
// A teacher specializes in ONE primary subject while secondary specialists may also teach the
// direct earlier-stage / companion subject that naturally belongs to their exact discipline.
const FOUNDATION_COMPANIONS = new Map([
  ["الفيزياء", ["العلوم المتكاملة", "العلوم"]],
  ["الكيمياء", ["العلوم المتكاملة", "العلوم"]],
  ["الأحياء", ["العلوم المتكاملة", "العلوم"]],
  ["العلوم المتكاملة", ["العلوم"]],
  ["Physics", ["Integrated Sciences", "Science"]],
  ["Chemistry", ["Integrated Sciences", "Science"]],
  ["Biology", ["Integrated Sciences", "Science"]],
  ["Integrated Sciences", ["Science"]],
  ["الرياضيات", ["الإحصاء"]],
  ["Math", ["Statistics"]],
  ["التاريخ", ["الدراسات الاجتماعية"]],
  ["الجغرافيا", ["الدراسات الاجتماعية"]],
]);

const normalizeSubjectName = (name) => String(name || "").trim();

/**
 * Returns the IDs of active companion subjects permitted alongside a primary subject.
 * @param {string} subjectName Primary subject display name.
 * @param {Map<string, string>} subjectIdByName Active subject name-to-id lookup map.
 * @returns {string[]} Companion subject IDs (excluding the primary subject itself).
 */
export const getCompanionSubjectIds = (subjectName, subjectIdByName) => {
  const normalized = normalizeSubjectName(subjectName);
  const companionNames = FOUNDATION_COMPANIONS.get(normalized);
  if (!companionNames?.length) return [];

  const primaryId = subjectIdByName.get(normalized);
  const ids = [];
  for (const companionName of companionNames) {
    const companionId = subjectIdByName.get(companionName);
    if (companionId && companionId !== primaryId && !ids.includes(companionId)) {
      ids.push(companionId);
    }
  }
  return ids;
};

/**
 * Validates that every selected teacher offering belongs to one single specialty.
 * A set of subject selections is valid iff there is a single primary subject in the selection
 * whose allowed family (itself + its declared foundation companions) covers all selected subjects.
 * @param {Array<{ subjectId: string, subject?: { name?: string } }>} links Active track-subject links.
 * @returns {boolean} True when all offerings fit within one specialty.
 */
export const isSingleSpecialtySelection = (links) => {
  const uniqueById = new Map();
  for (const link of links) {
    if (!uniqueById.has(link.subjectId)) {
      uniqueById.set(link.subjectId, normalizeSubjectName(link.subject?.name));
    }
  }

  if (uniqueById.size <= 1) return true;

  const selectedNames = [...uniqueById.values()];
  if (selectedNames.some((name) => !name)) return false;

  return selectedNames.some((anchorName) => {
    const allowed = new Set([anchorName, ...(FOUNDATION_COMPANIONS.get(anchorName) ?? [])]);
    return selectedNames.every((name) => allowed.has(name));
  });
};
