// Keeps every built JavaScript file pure ASCII (electron.vite.config.ts).
//
// V8 keeps a script's source at one byte per character only while every
// character fits in one byte: a single curly quote or emoji makes it keep the
// whole file at two bytes per character. esbuild's `charset: "ascii"` escapes strings,
// template literals and identifiers, but prints regular expression literals
// as written, so the characters left inside them are escaped here, after
// minification.
//
// One thing does change: what a regular expression matches stays the same,
// but its `.source` (and `String(re)`) now holds the escape, so `/é/.source`
// is `é`. An astral character in a `u` or `v` expression becomes
// `\u{1f600}`, which only means that character in Unicode mode. So never
// build `new RegExp(other.source)` without carrying `other.flags` over when
// `other` may hold non-ASCII text.

import { tokenizer, tokTypes } from "acorn";
// Comes with electron-vite (and Vite's own plugins use it for the same job).
import MagicString from "magic-string";
import type { Plugin } from "vite";

function isAscii(code: string): boolean {
  for (let i = 0; i < code.length; i += 1) if (code.charCodeAt(i) > 0x7f) return false;
  return true;
}

/**
 * The same regular expression literal (`/source/flags`), with every non-ASCII
 * UTF-16 code unit written as an escape that matches the same text.
 */
export function escapeRegexpLiteralToAscii(raw: string, flags: string): string {
  const unicodeMode = flags.includes("u") || flags.includes("v");
  let out = "";
  let changed = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x7f) {
      out += raw[i];
      continue;
    }
    changed = true;
    // `\é` outside Unicode mode is an identity escape for `é`: the escape
    // replaces it whole, so its backslash goes (an even run is literal `\`s).
    let slashes = 0;
    for (let j = i - 1; j >= 0 && raw.charCodeAt(j) === 0x5c; j -= 1) slashes += 1;
    if (slashes % 2 === 1) out = out.slice(0, -1);
    if (unicodeMode && code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // One code point, so a class or range keeps it as one character.
        const cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        out += `\\u{${cp.toString(16)}}`;
        i += 1;
        continue;
      }
    }
    out += `\\u${code.toString(16).padStart(4, "0")}`;
  }
  return changed ? out : raw;
}

/**
 * The chunk with its regular expression literals escaped, as an edit that can
 * give its source map, or null when nothing changes. A chunk acorn cannot read
 * fails the build with the chunk's name.
 */
export function escapeRegexpsToAscii(
  code: string,
  sourceType: "module" | "script",
  fileName: string,
): MagicString | null {
  if (isAscii(code)) return null;
  const edit = new MagicString(code);
  let changed = false;
  try {
    for (const token of tokenizer(code, { ecmaVersion: "latest", sourceType })) {
      if (token.type !== tokTypes.regexp) continue;
      const raw = code.slice(token.start, token.end);
      const flags = (token as { value?: { flags?: string } }).value?.flags ?? "";
      const escaped = escapeRegexpLiteralToAscii(raw, flags);
      if (escaped === raw) continue;
      edit.overwrite(token.start, token.end, escaped);
      changed = true;
    }
  } catch (err) {
    throw new Error(`ascii-regexp: cannot read ${fileName}: ${(err as Error).message}`, { cause: err });
  }
  return changed ? edit : null;
}

/** For a file built outside rollup (the thread workers): the escaped text. */
export function escapeScriptRegexpsToAscii(code: string, fileName: string): string {
  return escapeRegexpsToAscii(code, "script", fileName)?.toString() ?? code;
}

/**
 * Runs after every other `renderChunk` (minification included), and hands
 * rollup a map of its edit so source maps keep pointing at the right column.
 */
export function asciiRegexpPlugin(sourceType: "module" | "script"): Plugin {
  return {
    name: "codara-ascii-regexp",
    apply: "build",
    renderChunk: {
      order: "post",
      handler(code, chunk, outputOptions) {
        const edit = escapeRegexpsToAscii(code, sourceType, chunk.fileName);
        if (!edit) return null;
        return {
          code: edit.toString(),
          map: outputOptions.sourcemap ? edit.generateMap({ hires: true, source: chunk.fileName }) : null,
        };
      },
    },
  };
}
