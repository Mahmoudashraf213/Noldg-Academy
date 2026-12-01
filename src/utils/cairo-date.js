import { AppError } from "./appError.js";

const CAIRO_TIME_ZONE = "Africa/Cairo";
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const cairoDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: CAIRO_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const cairoOffsetFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: CAIRO_TIME_ZONE,
  timeZoneName: "shortOffset",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const parseOffsetMinutes = (utcDate) => {
  const parts = cairoOffsetFormatter.formatToParts(utcDate);
  const tz = parts.find((part) => part.type === "timeZoneName")?.value || "GMT+2";
  const match = tz.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);
  if (!match) return 120;
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3] || 0);
  return sign * (hours * 60 + minutes);
};

export const toCairoDateString = (date = new Date()) => cairoDateFormatter.format(date);

export const addDaysToDateString = (dateStr, deltaDays) => {
  const match = DATE_RE.exec(dateStr);
  if (!match) throw new AppError("Invalid date format (expected YYYY-MM-DD)", 400, "VALIDATION_ERROR");
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};

// Return exact UTC Date corresponding to 00:00:00.000 Africa/Cairo on YYYY-MM-DD.
export const cairoMidnightToUtc = (dateStr) => {
  const match = DATE_RE.exec(dateStr);
  if (!match) throw new AppError("Invalid date format (expected YYYY-MM-DD)", 400, "VALIDATION_ERROR");
  const baseUtcMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
  let candidateMs = baseUtcMs - parseOffsetMinutes(new Date(baseUtcMs)) * 60000;
  const refinedOffset = parseOffsetMinutes(new Date(candidateMs));
  candidateMs = baseUtcMs - refinedOffset * 60000;
  return new Date(candidateMs);
};

export const cairoDateBounds = (dateStr) => ({
  startUtc: cairoMidnightToUtc(dateStr),
  endUtc: cairoMidnightToUtc(addDaysToDateString(dateStr, 1)),
});

export const resolveCairoDateRange = ({ from, to, defaultDays = 30, now = new Date() } = {}) => {
  const toStr = to || toCairoDateString(now);
  const fromStr = from || addDaysToDateString(toStr, -(defaultDays - 1));
  if (!DATE_RE.test(fromStr) || !DATE_RE.test(toStr) || fromStr > toStr) {
    throw new AppError("Invalid date range: 'from' must be on or before 'to'", 400, "VALIDATION_ERROR");
  }
  const startUtc = cairoMidnightToUtc(fromStr);
  const endUtc = cairoMidnightToUtc(addDaysToDateString(toStr, 1));
  return { from: fromStr, to: toStr, startUtc, endUtc };
};

export const listCairoDates = (fromStr, toStr) => {
  const dates = [];
  let cursor = fromStr;
  for (let guard = 0; guard < 1096 && cursor <= toStr; guard++) {
    dates.push(cursor);
    cursor = addDaysToDateString(cursor, 1);
  }
  return dates;
};

export const resolvePeriodStartUtc = (period = "7d", now = new Date()) => {
  const today = toCairoDateString(now);
  if (period === "today") return cairoMidnightToUtc(today);
  if (period === "30d") return cairoMidnightToUtc(addDaysToDateString(today, -29));
  return cairoMidnightToUtc(addDaysToDateString(today, -6));
};

export const isCairoDateString = (value) => typeof value === "string" && DATE_RE.test(value);
