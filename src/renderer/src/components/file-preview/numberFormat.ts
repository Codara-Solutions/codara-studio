// Excel number formats, for display only. A code this cannot follow
// (fractions, conditions) falls back to the plain number, never to an error.

const BUILT_IN: Record<number, string> = {
  1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00", 14: "locale-date", 15: "d-mmm-yy",
  16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "locale-date h:mm",
  37: "#,##0;(#,##0)", 38: "#,##0;(#,##0)", 39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;(#,##0.00)",
  41: '#,##0;(#,##0);"-"', 42: '$#,##0;($#,##0);"-"', 43: '#,##0.00;(#,##0.00);"-"', 44: '$#,##0.00;($#,##0.00);"-"',
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0", 48: "0.0E+0", 49: "@",
};

export function formatCode(id: number, custom: Map<number, string>): string {
  return custom.get(id) ?? BUILT_IN[id] ?? "General";
}

/** The code without its quoted, escaped and bracketed text; elapsed time ([h]) stays. */
const bare = (code: string) => code.replace(/"[^"]*"|\\.|_.|\*.|\[(?!(?:h+|m+|s+)\])[^\]]*\]/gi, "");

export function isDateCode(code: string): boolean {
  return code.startsWith("locale-date") || /[ymdhs]/i.test(bare(code));
}

export function dateFromSerial(serial: number, date1904: boolean): Date {
  // Excel counts a 29 February 1900 that never was, so earlier days are one off.
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 60 ? 31 : 30);
  return new Date(epoch + Math.round(serial * 86_400_000));
}

export function serialFromDate(year: number, month: number, day: number, date1904: boolean): number | null {
  const at = new Date(Date.UTC(year, month - 1, day));
  if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day || year < 1901 || year > 9999) return null;
  return (at.getTime() - Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 30)) / 86_400_000;
}

export function plainNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(11)));
}

const TOKENS = /"([^"]*)"|\\(.)|_(.)|\*.|\[([^\]]*)\]|(am\/pm|a\/p)|(y+|m+|d+|h+|s+(?:\.0+)?)|(E[+-]0+)|([0#?])|([.,%])|([\s\S])/gi;

function formatDate(value: number, code: string, date1904: boolean): string {
  if (value < 0) return plainNumber(value);
  // Fractions of a second round away unless shown, so 9:59:59.9999 reads 10:00.
  const at = dateFromSerial(/s\.0/i.test(code) ? value : Math.round(value * 86_400) / 86_400, date1904);
  const pad = (part: number, length: number) => String(part).padStart(length, "0");
  const twelve = /am\/pm|a\/p/i.test(bare(code));
  const named = (options: Intl.DateTimeFormatOptions) => at.toLocaleDateString(undefined, { ...options, timeZone: "UTC" });
  const tokens = [...code.replace("locale-date", "\u0001").matchAll(TOKENS)];
  let clock = false;
  return tokens.map((token, index) => {
    const [all, quoted, escaped, , bracket, half, part] = token;
    if (all === "\u0001") return named({});
    if (quoted !== undefined || escaped !== undefined) return quoted ?? escaped;
    if (bracket !== undefined) {
      const unit = bracket.toLowerCase();
      if (!/^(h+|m+|s+)$/.test(unit)) return bracket.startsWith("$") ? bracket.slice(1).split("-")[0] : "";
      clock = true;
      return pad(Math.floor(value * { h: 24, m: 1440, s: 86_400 }[unit[0] as "h" | "m" | "s"] + 1e-6), unit.length);
    }
    if (half) return at.getUTCHours() < 12 ? "AM" : "PM";
    if (!part) return token[3] !== undefined ? " " : all.startsWith("*") ? "" : all;
    const unit = part[0].toLowerCase();
    if (unit === "h") {
      clock = true;
      return pad(twelve ? at.getUTCHours() % 12 || 12 : at.getUTCHours(), Math.min(part.length, 2));
    }
    if (unit === "s") {
      const [whole, decimals = ""] = part.split(".");
      return pad(at.getUTCSeconds(), Math.min(whole.length, 2)) + (decimals && `.${pad(at.getUTCMilliseconds(), 3).slice(0, decimals.length)}`);
    }
    if (unit === "m") {
      // m is minutes right after hours or right before seconds, else the month.
      const after = tokens.slice(index + 1).find((next) => next[6])?.[6][0].toLowerCase();
      if (part.length < 3 && (clock || after === "s")) {
        clock = false;
        return pad(at.getUTCMinutes(), part.length);
      }
      if (part.length < 3) return pad(at.getUTCMonth() + 1, part.length);
      return part.length === 5 ? named({ month: "long" })[0] : named({ month: part.length === 3 ? "short" : "long" });
    }
    if (unit === "d") return part.length < 3 ? pad(at.getUTCDate(), part.length) : named({ weekday: part.length === 3 ? "short" : "long" });
    return part.length < 3 ? pad(at.getUTCFullYear() % 100, 2) : String(at.getUTCFullYear());
  }).join("");
}

export function formatNumber(value: number, code: string, date1904 = false): string {
  if (!code || /^general$/i.test(code) || code === "@") return plainNumber(value);
  const sections = code.match(/(?:"[^"]*"|\\.|\[[^\]]*\]|[^;])+|(?<=;)(?=;|$)/g) ?? [code];
  const section = sections[value < 0 && sections.length > 1 ? 1 : value === 0 && sections.length > 2 ? 2 : 0];
  if (isDateCode(section)) return formatDate(value, section, date1904);
  const shape = bare(section);
  if (/\/|\[|general/i.test(shape)) {
    return /general/i.test(shape) ? section.replace(/general/i, plainNumber(Math.abs(value))).replace(/"/g, "") : plainNumber(value);
  }
  const tokens = [...section.matchAll(TOKENS)];
  const [whole = "", decimals = ""] = shape.replace(/E.*/i, "").split(".");
  const count = (text: string) => (text.match(/[0#?]/g) ?? []).length;
  const grouped = /[0#?],+[0#?]/.test(whole);
  const scale = /[0#?.](,+)[^0#?,.]*$/.exec(shape)?.[1].length ?? 0;
  let amount = Math.abs(value) * 100 ** (shape.match(/%/g) ?? []).length / 1000 ** scale;
  let power = 0;
  const exponent = tokens.find((token) => token[7])?.[7];
  if (exponent && amount) {
    power = Math.floor(Math.log10(amount));
    amount /= 10 ** power;
  }
  if (amount >= 1e21) return plainNumber(value);
  // Rounded on its decimal digits, as Excel does: 1.005 shows as 1.01, not 1.00.
  const spots = Math.min(count(decimals), 20);
  const exact = Math.round(Number(`${Number(amount.toPrecision(15))}e${spots}`)) / 10 ** spots;
  let [digits, fraction = ""] = (Number.isFinite(exact) ? exact : amount).toFixed(spots).split(".");
  const kept = decimals.replace(/[^0#?]/g, "");
  while (fraction && kept[fraction.length - 1] === "#" && fraction.endsWith("0")) fraction = fraction.slice(0, -1);
  const zeros = (whole.match(/0/g) ?? []).length;
  digits = digits === "0" ? "0".repeat(zeros) : digits.padStart(zeros, "0");
  let places = count(whole);
  let point = false;
  let used = 0;
  const body = tokens.map(([all, quoted, escaped, padding, bracket, , , exp, place, mark]) => {
    if (quoted !== undefined || escaped !== undefined) return quoted ?? escaped;
    if (padding !== undefined) return " ";
    if (bracket !== undefined) return bracket.startsWith("$") ? bracket.slice(1).split("-")[0] : "";
    if (exp) return `E${power < 0 ? "-" : exp[1] === "+" ? "+" : ""}${String(Math.abs(power)).padStart(exp.length - 2, "0")}`;
    if (mark === ",") return "";
    if (mark === ".") { point = true; return fraction ? "." : ""; }
    if (place && point) return fraction[used++] ?? "";
    if (place) {
      // The first place takes every digit the others have no room for.
      const rest = --places;
      const room = Math.max(0, digits.length - rest);
      const taken = grouped ? (used === 0 && (used = 1) ? digits.replace(/\B(?=(\d{3})+$)/g, ",") : "") : digits.slice(0, room);
      if (!grouped) digits = digits.slice(room);
      if (rest === 0) used = 0;
      return taken;
    }
    return all.startsWith("*") ? "" : all;
  }).join("");
  const negative = value < 0 && sections.length === 1 && /[1-9]/.test(body);
  return (negative ? "-" : "") + body.trim();
}

/**
 * The number a person means by this text: "1,200", "$4.50", "12%", "(300)".
 * Leading zeros and more digits than a sheet keeps mean an ID, not an amount.
 */
export function readNumber(text: string, decimalComma = false): { value: number; percent: boolean } | null {
  let plain = text.trim();
  if (!plain || plain.length > 40) return null;
  if (decimalComma && /^[^,]*,\d+\D*$/.test(plain)) plain = plain.replace(/\./g, "").replace(",", ".");
  const match = /^(\()?([+-]?)[$€£¥]?\s?([+-]?)((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(e[+-]?\d+)?\s?([%€£¥]?)(\))?$/i.exec(plain);
  if (!match || !!match[1] !== !!match[7] || (match[2] && match[3])) return null;
  const digits = match[4].replace(/,/g, "");
  if (/^0\d/.test(digits) || digits.replace(/\D/g, "").replace(/^0+/, "").length > 15) return null;
  const value = Number(digits + (match[5] ?? "")) * (match[1] || match[2] === "-" || match[3] === "-" ? -1 : 1);
  if (!Number.isFinite(value)) return null;
  const percent = match[6] === "%";
  return { value: percent ? Number((value / 100).toPrecision(15)) : value, percent };
}
