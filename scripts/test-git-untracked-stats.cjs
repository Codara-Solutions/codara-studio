"use strict";

// Line counts of untracked files (statUntrackedPaths in src/main/git-ops.ts)
// match the whole-file read they replaced, on real files in a temp folder:
// 1. Fixed cases: empty, CRLF, no final newline, 64 KiB chunk edges, a NUL in
//    a later chunk, over the 4 MiB cap, missing, a folder, an unreadable
//    file, symbolic links to a file, to a folder and to nothing.
// 2. A seeded fuzz of files of random length and content across chunk edges.
// 3. More files than readers, in order.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = fs.promises;
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const CHUNK = 64 * 1024;

const GIT_EXEC_STUB = `
  export const NETWORK_TIMEOUT_MS = 90000;
  export function errorText(err) { return String(err?.message || err); }
  export function isNotARepo() { return false; }
  export const readGitText = (cwd, args) => runGit(cwd, args).then((r) => r.stdout.trim(), () => "");
  export async function runGit() { return { stdout: "", stderr: "" }; }
`;

async function loadGitOps() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-untracked-"));
  const outfile = path.join(tmp, "git-ops.cjs");
  try {
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src/main/git-ops.ts")],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      alias: { "@shared": path.join(ROOT, "src/shared") },
      plugins: [
        {
          name: "stub-git-exec",
          setup(build) {
            build.onResolve({ filter: /^\.\/git-exec$/ }, () => ({ path: "stub:git-exec", namespace: "stub" }));
            build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: GIT_EXEC_STUB, loader: "js" }));
          },
        },
      ],
      logLevel: "silent",
    });
    return require(outfile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The statUntracked that main had before chunked reads: stat, read the whole
// file, count bytes one by one.
async function legacyStat(cwd, relPath) {
  try {
    const abs = path.join(cwd, relPath);
    const size = (await fsp.stat(abs)).size;
    if (size > 4 * 1024 * 1024) return { additions: 0, deletions: 0, binary: true };
    const buffer = await fsp.readFile(abs);
    if (buffer.includes(0)) return { additions: 0, deletions: 0, binary: true };
    if (buffer.length === 0) return { additions: 0, deletions: 0, binary: false };
    let lines = 0;
    for (const byte of buffer) if (byte === 10) lines++;
    if (buffer[buffer.length - 1] !== 10) lines++;
    return { additions: lines, deletions: 0, binary: false };
  } catch {
    return { additions: 0, deletions: 0, binary: true };
  }
}

function legacyStatAll(cwd, relPaths) {
  return Promise.all(relPaths.map((relPath) => legacyStat(cwd, relPath)));
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function filled(length, byte) {
  return Buffer.alloc(length, byte);
}

function writeFixedCases(dir) {
  const files = new Map();
  files.set("empty.txt", Buffer.alloc(0));
  files.set("one-newline.txt", Buffer.from("\n"));
  files.set("no-final-newline.txt", Buffer.from("one\ntwo"));
  files.set("crlf.txt", Buffer.from("one\r\ntwo\r\nthree\r\n"));
  files.set("crlf-no-final.txt", Buffer.from("one\r\ntwo"));
  files.set("lone-cr.txt", Buffer.from("one\rtwo\r"));
  files.set("utf8.txt", Buffer.from("café\n☃\n\u{1F600}"));
  files.set("nul-first-byte.bin", Buffer.from([0, 10, 10]));
  const exact = filled(CHUNK, 0x61);
  exact[100] = 10;
  exact[CHUNK - 1] = 10;
  files.set("exact-chunk-lf.txt", exact);
  const exactNoLf = filled(CHUNK, 0x61);
  exactNoLf[CHUNK - 2] = 10;
  files.set("exact-chunk-no-lf.txt", exactNoLf);
  const overByOne = filled(CHUNK + 1, 0x62);
  overByOne[CHUNK - 1] = 10;
  files.set("chunk-plus-one.txt", overByOne);
  const lfFirstOfSecond = filled(CHUNK * 2, 0x62);
  lfFirstOfSecond[CHUNK] = 10;
  files.set("lf-first-byte-second-chunk.txt", lfFirstOfSecond);
  const lateNul = filled(CHUNK * 2 + 9000, 0x63);
  lateNul[10] = 10;
  lateNul[CHUNK * 2 + 4000] = 0;
  files.set("nul-in-third-chunk.bin", lateNul);
  const lastByteNul = filled(CHUNK + 50, 0x63);
  lastByteNul[CHUNK + 49] = 0;
  files.set("nul-last-byte.bin", lastByteNul);
  files.set("at-cap.txt", filled(4 * 1024 * 1024, 0x0a));
  files.set("over-cap.txt", filled(4 * 1024 * 1024 + 1, 0x64));
  for (const [name, content] of files) fs.writeFileSync(path.join(dir, name), content);

  fs.mkdirSync(path.join(dir, "a-folder"));
  fs.writeFileSync(path.join(dir, "a-folder", "inside.txt"), "x\n");
  fs.symlinkSync("no-final-newline.txt", path.join(dir, "link-to-file"));
  fs.symlinkSync("a-folder", path.join(dir, "link-to-folder"));
  fs.symlinkSync("nowhere.txt", path.join(dir, "dangling-link"));
  fs.writeFileSync(path.join(dir, "unreadable.txt"), "secret\n");
  fs.chmodSync(path.join(dir, "unreadable.txt"), 0o000);

  return [...files.keys(), "a-folder", "link-to-file", "link-to-folder", "dangling-link", "unreadable.txt", "missing.txt"];
}

function writeFuzzCases(dir, count, seed) {
  const rng = mulberry32(seed);
  const names = [];
  for (let i = 0; i < count; i += 1) {
    // Half the files sit within a few bytes of a chunk edge.
    const length =
      rng() < 0.5
        ? Math.max(0, CHUNK * (1 + Math.floor(rng() * 3)) + Math.floor(rng() * 9) - 4)
        : Math.floor(rng() * 3 * CHUNK);
    const buf = Buffer.allocUnsafe(length);
    const newlineRate = rng() < 0.2 ? 0.5 : 0.02;
    for (let j = 0; j < length; j += 1) {
      const r = rng();
      if (r < newlineRate) buf[j] = 10;
      else if (r < newlineRate + 0.01) buf[j] = 13;
      else buf[j] = 1 + Math.floor(rng() * 254);
    }
    if (length > 0 && rng() < 0.15) buf[Math.floor(rng() * length)] = 0;
    if (length > 0 && rng() < 0.3) buf[length - 1] = 10;
    const name = `fuzz-${String(i).padStart(4, "0")}.txt`;
    fs.writeFileSync(path.join(dir, name), buf);
    names.push(name);
  }
  return names;
}

async function main() {
  const { statUntrackedPaths } = await loadGitOps();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-untracked-stat-"));
  try {
    assert.deepEqual(await statUntrackedPaths(tmpDir, []), []);

    const fixed = writeFixedCases(tmpDir);
    const expected = await legacyStatAll(tmpDir, fixed);
    const actual = await statUntrackedPaths(tmpDir, fixed);
    for (let i = 0; i < fixed.length; i += 1) {
      assert.deepEqual(actual[i], expected[i], `${fixed[i]}: same stat as the whole-file read`);
    }
    // Spot checks that the reference itself reads these as intended.
    const byName = Object.fromEntries(fixed.map((name, i) => [name, actual[i]]));
    assert.equal(byName["crlf.txt"].additions, 3);
    assert.equal(byName["no-final-newline.txt"].additions, 2);
    assert.equal(byName["link-to-file"].additions, 2, "a link to a file counts the file");
    assert.equal(byName["nul-in-third-chunk.bin"].binary, true);
    assert.equal(byName["at-cap.txt"].additions, 4 * 1024 * 1024);
    assert.equal(byName["over-cap.txt"].binary, true);
    assert.equal(byName["a-folder"].binary, true);
    assert.equal(byName["link-to-folder"].binary, true);
    assert.equal(byName["missing.txt"].binary, true);
    if (process.getuid?.() !== 0) assert.equal(byName["unreadable.txt"].binary, true);

    const fuzzDir = path.join(tmpDir, "fuzz");
    fs.mkdirSync(fuzzDir);
    const fuzz = writeFuzzCases(fuzzDir, 240, 0x51a7f00d);
    const fuzzExpected = await legacyStatAll(fuzzDir, fuzz);
    const fuzzActual = await statUntrackedPaths(fuzzDir, fuzz);
    for (let i = 0; i < fuzz.length; i += 1) {
      assert.deepEqual(fuzzActual[i], fuzzExpected[i], `${fuzz[i]}: same stat as the whole-file read`);
    }

    // Results come back in input order even when readers finish out of order.
    const mixed = [...fuzz.slice(0, 40), ...fixed, ...fuzz.slice(40, 80)].map((name) =>
      fixed.includes(name) ? name : path.join("fuzz", name),
    );
    assert.deepEqual(await statUntrackedPaths(tmpDir, mixed), await legacyStatAll(tmpDir, mixed));

    console.log(`PASS: untracked stat matches the whole-file read (${fixed.length} fixed cases, ${fuzz.length} fuzzed files)`);
  } finally {
    try {
      fs.chmodSync(path.join(tmpDir, "unreadable.txt"), 0o600);
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
