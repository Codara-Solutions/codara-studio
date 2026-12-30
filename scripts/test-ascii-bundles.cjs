#!/usr/bin/env node
"use strict";
// test-runner: built

// Built JavaScript stays pure ASCII (scripts/build/ascii-regexp.ts and the
// `charset: "ascii"` options in electron.vite.config.ts), so V8 keeps each
// bundle's source at one byte per character instead of two.
//
//   node scripts/test-ascii-bundles.cjs
//
// 1. Escaping a regular expression literal keeps its meaning: every case runs
//    the original and the escaped literal on the same inputs and compares the
//    matches, groups included.
// 2. A chunk acorn cannot read fails with the chunk's name.
// 3. The escape's source map points each token at its place before the escape.
// 4. When the app is built (CI builds first), every .js under out/main (the
//    thread workers included), out/preload and out/renderer is pure ASCII.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SourceMap } = require("node:module");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-ascii-bundles-"));
  const outfile = path.join(temp, "ascii-regexp.cjs");
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, "scripts", "build", "ascii-regexp.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  const mod = require(outfile);
  fs.rmSync(temp, { recursive: true, force: true });
  return mod;
}

const isAscii = (text) => /^[\x00-\x7f]*$/.test(text);

// [source, flags, inputs]: the source as it would sit between the slashes.
const CASES = [
  ["café", "", ["café", "cafe", "CAFÉ"]],
  ["café", "u", ["café", "cafe"]],
  ["café", "v", ["café", "cafe"]],
  ["É", "i", ["é", "É", "e"]],
  ["É", "iu", ["é", "É", "e"]],
  ["[à-ÿ]+", "", ["àéÿ", "ß", "z", "Ā"]],
  ["[à-ÿ]+", "iu", ["ÀÉŸ", "àÿ", "Ā"]],
  // An astral character in Unicode mode is one character: a class, a range
  // and a quantifier all apply to the whole of it.
  ["[😀-😂]", "u", ["😀", "😁", "😂", "😃", "\ud83d", "\ude00"]],
  ["[😀-😂]", "v", ["😁", "😃"]],
  ["😀+", "u", ["😀😀😀", "😀\ude00"]],
  ["^.$", "u", ["😀", "é", "ab"]],
  // Outside Unicode mode it is two code units, and stays two.
  ["[😀]", "", ["😀", "\ud83d", "\ude00", "x"]],
  ["😀+", "", ["😀😀", "😀\ude00\ude00"]],
  ["^.$", "", ["😀", "é"]],
  ["\ud83d", "u", ["\ud83d", "😀"]],
  // Named groups with accented and astral names.
  ["(?<café>\\w+)-(?<naïve>é)\\k<café>", "", ["ab-éab", "ab-éac"]],
  ["(?<café>\\w+)-(?<naïve>é)\\k<café>", "u", ["ab-éab", "ab-éac"]],
  ["(?<𝒜>a)\\k<𝒜>", "", ["aa", "ab"]],
  ["(?<𝒜>a)\\k<𝒜>", "u", ["aa", "ab"]],
  // \c, \x and \u next to an escaped character: none may swallow the escape.
  ["\\cé", "", ["\\cé", "é", "\x05"]],
  ["\\cJé", "", ["\né", "é"]],
  ["[\\cé]", "", ["\\", "c", "é", "\x05"]],
  ["\\xé", "", ["xé", "é"]],
  ["\\xe9é", "u", ["éé", "é"]],
  ["\\ué", "", ["ué", "é"]],
  ["\\u00e9|ü", "u", ["é", "ü", "u"]],
  ["\\u{e9}é", "u", ["éé"]],
  ["\\u{1F600}😀", "u", ["😀😀"]],
  // Identity escapes and literal backslashes.
  ["\\é", "", ["é", "\\é"]],
  ["\\\\é", "", ["\\é", "é"]],
  ["\\\\\\é", "", ["\\é", "\\\\é"]],
  ["[\\é-\\ü]", "", ["é", "ð", "ü", "ý"]],
  ["\\😀", "", ["😀"]],
  // Sets, strings and properties in v mode.
  ["[\\p{L}--[é]]", "v", ["e", "é"]],
  ["[\\q{é|ab}]", "v", ["é", "ab", "a"]],
  ["\\p{Script=Greek}+", "u", ["αβγ", "abc"]],
  ["[^é]", "", ["é", "e"]],
  ["„(.+?)“", "g", ["„one“ and „two“"]],
];

function outcome(re, input) {
  re.lastIndex = 0;
  const all = [];
  for (let i = 0; i < 5; i += 1) {
    const m = re.exec(input);
    if (!m) break;
    all.push({ match: [...m], index: m.index, groups: m.groups ? { ...m.groups } : undefined });
    if (!re.global || m[0] === "") break;
  }
  return all;
}

function testMeaning(mod) {
  for (const [source, flags, inputs] of CASES) {
    const literal = `/${source}/${flags}`;
    const label = JSON.stringify(literal);
    const original = new Function(`return ${literal};`)();
    const escaped = mod.escapeRegexpLiteralToAscii(literal, flags);
    assert.ok(isAscii(escaped), `${label} escapes to ASCII, got ${escaped}`);
    let rebuilt;
    try {
      rebuilt = new Function(`return ${escaped};`)();
    } catch (err) {
      throw new Error(`${label} escaped to ${escaped}, which does not compile: ${err.message}`);
    }
    assert.equal(rebuilt.flags, original.flags, `${label} keeps its flags`);
    for (const input of inputs) {
      assert.deepEqual(outcome(rebuilt, input), outcome(original, input), `${label} -> ${escaped} on ${JSON.stringify(input)}`);
    }
    // The same through the chunk path, with acorn finding the literal.
    const chunk = `const pick=(s)=>${literal}.exec(s);module.exports=pick;`;
    const edit = mod.escapeRegexpsToAscii(chunk, "script", "case.js");
    assert.equal(edit?.toString() ?? chunk, `const pick=(s)=>${escaped}.exec(s);module.exports=pick;`, `${label} in a chunk`);
  }
  assert.equal(mod.escapeRegexpLiteralToAscii("/a+b/g", "g"), "/a+b/g", "an ASCII literal is left alone");
  assert.equal(mod.escapeRegexpsToAscii("const a = /x/;", "script", "plain.js"), null, "an ASCII chunk is left alone");
  assert.equal(
    mod.escapeRegexpsToAscii('const a = "é" + /x/.source;', "script", "string-only.js"),
    null,
    "nothing outside regular expressions is touched",
  );
  console.log(`PASS escaping keeps the meaning of ${CASES.length} regular expressions`);
}

function testUnreadableChunk(mod) {
  assert.throws(
    () => mod.escapeRegexpsToAscii("const s = 'é;\nconst t = 1;", "script", "chunks/broken-abc123.js"),
    (err) => /chunks\/broken-abc123\.js/.test(err.message) && err.cause instanceof Error,
    "the error names the chunk",
  );
  console.log("PASS a chunk acorn cannot read fails with its name");
}

function testSourceMap(mod) {
  const input = [
    'const a=/é+/u.test(x),b=after1(a);function f(){return /[😀-😂]/u.exec(y)||after2()}',
    'g(/ü|ö/i,after3);const z="é";after4(z)',
  ].join("\n");
  const plugin = mod.asciiRegexpPlugin("script");
  const handler = plugin.renderChunk.handler;
  const off = handler.call({}, input, { fileName: "index.js" }, { sourcemap: false });
  assert.equal(off.map, null, "no map is made when source maps are off");
  const on = handler.call({}, input, { fileName: "index.js" }, { sourcemap: true });
  assert.equal(on.code, off.code);
  assert.ok(isAscii(on.code.replace('"é"', "")), "only the string literal is left for esbuild's charset");
  const map = new SourceMap(JSON.parse(JSON.stringify(on.map)));
  const position = (text, needle) => {
    const lines = text.split("\n");
    for (let line = 0; line < lines.length; line += 1) {
      const column = lines[line].indexOf(needle);
      if (column >= 0) return { line, column };
    }
    throw new Error(`${needle} not found`);
  };
  for (const needle of ["after1", "after2", "after3", "after4", "function f", "g("]) {
    const generated = position(on.code, needle);
    const original = position(input, needle);
    const entry = map.findEntry(generated.line, generated.column);
    assert.deepEqual(
      { line: entry.originalLine, column: entry.originalColumn },
      original,
      `${needle} maps back to its place before the escape`,
    );
  }
  console.log("PASS the escape's source map points each token at its place before the escape");
}

function firstNonAscii(file) {
  const buf = fs.readFileSync(file);
  for (let i = 0; i < buf.length; i += 1) if (buf[i] > 0x7f) return i;
  return -1;
}

function jsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => path.join(dir, f));
}

function testBuiltOutput() {
  const out = path.join(ROOT, "out");
  if (!fs.existsSync(path.join(out, "main", "index.js"))) {
    console.log("SKIP built output: run npm run build first (CI does)");
    return;
  }
  const config = fs.readFileSync(path.join(ROOT, "electron.vite.config.ts"), "utf8");
  const workers = [...config.matchAll(/outfile: "([^"]+\.js)"/g)].map((m) => m[1]);
  assert.ok(workers.length >= 4, "the thread workers are listed in the config");
  for (const worker of workers) {
    assert.ok(fs.existsSync(path.join(out, "main", worker)), `out/main/${worker} is built`);
  }
  const files = [...jsFiles(path.join(out, "main")), ...jsFiles(path.join(out, "preload")), ...jsFiles(path.join(out, "renderer"))];
  const bad = files
    .map((file) => ({ file: path.relative(ROOT, file), at: firstNonAscii(file) }))
    .filter(({ at }) => at >= 0);
  assert.deepEqual(bad, [], "every built .js file is pure ASCII");
  console.log(`PASS ${files.length} built .js files are pure ASCII, the ${workers.length} thread workers included`);
}

const mod = load();
testMeaning(mod);
testUnreadableChunk(mod);
testSourceMap(mod);
testBuiltOutput();
