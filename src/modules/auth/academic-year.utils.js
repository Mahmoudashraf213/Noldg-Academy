// Egyptian academic year boundary helpers (September 1st 00:00 Africa/Cairo).
const CAIRO_TIME_ZONE = "Africa/Cairo";
const ACADEMIC_YEAR_START_MONTH = 9; // September

const getCairoDateParts = (date) => {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: CAIRO_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
};

// Resolve exact UTC instant for YYYY-09-01 00:00:00 in Africa/Cairo (handles Egypt DST safely).
const cairoMidnightToUtc = (year, month, day) => {
  const guessUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  const actualCairo = getCairoDateParts(new Date(guessUtcMs));
  const actualAsUtcMs = Date.UTC(
    actualCairo.year,
    actualCairo.month - 1,
    actualCairo.day,
    actualCairo.hour,
    actualCairo.minute,
    actualCairo.second
  );
  const offsetMs = actualAsUtcMs - guessUtcMs;
  return new Date(guessUtcMs - offsetMs);
};

export const getEgyptianAcademicYearWindow = (now = new Date()) => {
  const { year, month } = getCairoDateParts(now);
  const startYear = month >= ACADEMIC_YEAR_START_MONTH ? year : year - 1;
  const nextStartYear = startYear + 1;
  return {
    academicYear: `${startYear}-${nextStartYear}`,
    startUtc: cairoMidnightToUtc(startYear, ACADEMIC_YEAR_START_MONTH, 1),
    nextStartUtc: cairoMidnightToUtc(nextStartYear, ACADEMIC_YEAR_START_MONTH, 1),
  };
};

// Students may change their existing academic track at most once per Egyptian academic year (Sep 1 -> Aug 31).
export const evaluateStudentTrackChangeEligibility = (user, now = new Date()) => {
  if (!user?.trackId || !user?.trackChangedAt) {
    return { allowed: true, nextAllowedAt: null };
  }
  const changedAt = new Date(user.trackChangedAt);
  if (Number.isNaN(changedAt.getTime())) {
    return { allowed: true, nextAllowedAt: null };
  }
  const window = getEgyptianAcademicYearWindow(now);
  if (changedAt < window.startUtc) {
    return { allowed: true, nextAllowedAt: null };
  }
  return {
    allowed: false,
    nextAllowedAt: window.nextStartUtc.toISOString(),
  };
};
