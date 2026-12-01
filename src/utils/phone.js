const arabicIndicMap = {
  "\u0660": "0", "\u0661": "1", "\u0662": "2", "\u0663": "3", "\u0664": "4",
  "\u0665": "5", "\u0666": "6", "\u0667": "7", "\u0668": "8", "\u0669": "9",
  "\u06F0": "0", "\u06F1": "1", "\u06F2": "2", "\u06F3": "3", "\u06F4": "4",
  "\u06F5": "5", "\u06F6": "6", "\u06F7": "7", "\u06F8": "8", "\u06F9": "9",
};

// Convert Arabic-Indic digits and strip whitespace/formatting into a single canonical phone form.
export const normalizePhone = (value) => {
  if (typeof value !== "string") return "";
  const ascii = value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => arabicIndicMap[digit] || digit);
  const compact = ascii.trim().replace(/[\s().-]+/g, "");
  if (!compact) return "";

  const defaultCountry = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || "20";
  if (defaultCountry === "20") {
    const egyptMatch = compact.match(/^(?:\+20|0020|20)(1[0125]\d{8})$/);
    if (egyptMatch) return `0${egyptMatch[1]}`;
    const localEgyptMatch = compact.match(/^(01[0125]\d{8})$/);
    if (localEgyptMatch) return localEgyptMatch[1];
  }

  if (compact.startsWith("00") && /^00[1-9]\d{7,14}$/.test(compact)) {
    return `+${compact.slice(2)}`;
  }
  return compact;
};

// Validate that a normalized phone number contains a realistic phone digit sequence.
export const isValidPhone = (value) => {
  const normalized = normalizePhone(value);
  return /^(?:\+[1-9]\d{7,14}|0\d{7,14}|[1-9]\d{7,14})$/.test(normalized);
};
