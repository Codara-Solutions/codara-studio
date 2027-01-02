// One NAME=value in the text of an env file. Pure, so the unit suite covers
// every quoting and replacement case.

/** Files that hold NAME=value lines and nothing that runs them. */
export function isEnvFileName(name: string): boolean {
  return /^(?:\.env(?:\..+)?|.+\.env|\.dev\.vars(?:\..+)?)$/i.test(name);
}

export const SECRET_MAX_CHARS = 16_384;

/** Why a value cannot be stored, or null. Never quotes the value. */
export function secretValueProblem(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return "Type a value first.";
  if (value.length > SECRET_MAX_CHARS) return "This value is too long for an env file.";
  if (/[\x00-\x08\x0a-\x1f\x7f\u2028\u2029]/.test(value)) return "Only a value on one line can be saved here.";
  return quoted(value) === null
    ? "Programs read this mix of quotes and symbols differently. Add this value to the file yourself."
    : null;
}

// dotenv, Python's dotenv, Docker and a shell disagree on escapes, so none is
// ever written: a value goes in bare, in single quotes, or in double quotes
// when it holds nothing a double-quoted string treats specially. Backticks
// would run a command in a shell. Python's dotenv reads \\ and a backslash
// before the closing quote as escapes, inside single quotes too.
function quoted(value: string): string | null {
  if (/^[\w./:@%+,=-]+$/.test(value)) return value;
  if (!value.includes("'") && !/\\\\|\\$/.test(value)) return `'${value}'`;
  if (!/["\\$`!]/.test(value)) return `"${value}"`;
  return null;
}

// As dotenv reads a file: a quoted value may span lines, so a line inside one
// is never taken for an assignment. A "#" starts a comment only
// after the "=" or a space.
// The bare form goes word by word, so a long run of spaces is read once.
const ASSIGNMENT =
  /^([ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*)((?=#)|'(?:\\'|[^'])*'(?=[ \t]*(?:#.*)?$)|"(?:\\"|[^"])*"(?=[ \t]*(?:#.*)?$)|`(?:\\`|[^`])*`(?=[ \t]*(?:#.*)?$)|[^ \t\r\n\u2028\u2029]*(?:[ \t]+[^ \t#\r\n\u2028\u2029][^ \t\r\n\u2028\u2029]*)*)/gm;

/**
 * The text with NAME set. Every line that sets NAME gets the value: readers
 * disagree on whether the first or the last one counts. A comment after it
 * stays, set off by a space: a shell reads `a#c` as one word.
 */
export function setEnvValue(text: string, name: string, value: string): string {
  const written = quoted(value);
  if (written === null) throw new Error("This value cannot be written to an env file.");
  let found = false;
  const next = text.replace(ASSIGNMENT, (line: string, before: string, key: string, old: string, at: number) => {
    if (key !== name) return line;
    found = true;
    // With no old value the space before the comment was not a separator.
    return (old ? before : before.trimEnd()) + written + (text[at + line.length] === "#" ? " " : "");
  });
  if (found) return next;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return `${text}${text && !text.endsWith("\n") ? eol : ""}${name}=${written}${eol}`;
}
