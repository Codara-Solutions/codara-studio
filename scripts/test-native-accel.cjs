// Unit, parity, and performance test suite for the Rust N-API v8 accelerator
// (native/codara-accel) and its TypeScript loader (src/main/native-accel.ts).
//
//   node scripts/test-native-accel.cjs
//
// Tests loader fallback behavior unconditionally, and exercises every native
// method against JS reference behaviors and @xterm/headless parity when the
// compiled .node binary is present (skipping native checks gracefully if absent).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const esbuild = require("esbuild");
const { Terminal } = require("@xterm/headless");

const ROOT = path.resolve(__dirname, "..");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` (${detail})` : ""}`);
  } else {
    console.log(`PASS ${name}${detail ? ` (${detail})` : ""}`);
  }
}

// ── Reference JS parseStatus (exact mirror of src/main/git-ops.ts) ───────────

function jsMapStatusCode(code) {
  switch (code) {
    case "A": return "added";
    case "D": return "deleted";
    case "R":
    case "C": return "renamed";
    case "T": return "typechange";
    case "U": return "conflicted";
    case "M":
    default: return "modified";
  }
}

function jsParseStatus(stdout) {
  const BRANCH_OID = "# branch.oid ";
  const BRANCH_HEAD = "# branch.head ";
  const BRANCH_UPSTREAM = "# branch.upstream ";
  const BRANCH_AB = "# branch.ab ";
  const records = stdout.split("\0");
  const staged = [];
  const unstaged = [];
  let oid;
  let head;
  let upstream;
  let ahead = 0;
  let behind = 0;
  let hasConflicts = false;

  const addEntry = (xy, p, oldPath) => {
    const x = xy[0];
    const y = xy[1];
    if (x && x !== ".") {
      const e = { path: p, status: jsMapStatusCode(x), staged: true, untracked: false };
      if (oldPath) e.oldPath = oldPath;
      staged.push(e);
    }
    if (y && y !== ".") {
      const e = { path: p, status: jsMapStatusCode(y), staged: false, untracked: false };
      if (oldPath) e.oldPath = oldPath;
      unstaged.push(e);
    }
  };

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const type = record[0];
    if (type === "#") {
      if (record.startsWith(BRANCH_OID)) oid = record.slice(BRANCH_OID.length).trim();
      else if (record.startsWith(BRANCH_HEAD)) head = record.slice(BRANCH_HEAD.length).trim();
      else if (record.startsWith(BRANCH_UPSTREAM)) upstream = record.slice(BRANCH_UPSTREAM.length).trim();
      else if (record.startsWith(BRANCH_AB)) {
        const m = record.slice(BRANCH_AB.length).match(/\+(-?\d+)\s+-(-?\d+)/);
        if (m) {
          ahead = Math.abs(Number(m[1]));
          behind = Math.abs(Number(m[2]));
        }
      }
      continue;
    }
    if (type === "1") {
      const m = record.match(/^1 (\S\S) \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      if (m) addEntry(m[1], m[2], undefined);
      continue;
    }
    if (type === "2") {
      const m = record.match(/^2 (\S\S) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      const origPath = records[i + 1];
      i += 1;
      if (m) addEntry(m[1], m[2], origPath || undefined);
      continue;
    }
    if (type === "u") {
      const m = record.match(/^u \S\S \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      if (m) {
        unstaged.push({ path: m[1], status: "conflicted", staged: false, untracked: false });
        hasConflicts = true;
      }
      continue;
    }
    if (type === "?") {
      const p = record.slice(2);
      if (p) unstaged.push({ path: p, status: "untracked", staged: false, untracked: true });
      continue;
    }
  }

  let branch;
  let detached = false;
  if (head && head !== "(detached)") {
    branch = head;
  } else if (oid && oid !== "(initial)") {
    branch = oid.slice(0, 7);
    detached = true;
  }

  const cmpCi = (a, b) => {
    const la = a.path.toLowerCase();
    const lb = b.path.toLowerCase();
    if (la < lb) return -1;
    if (la > lb) return 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  };
  staged.sort(cmpCi);
  unstaged.sort(cmpCi);

  const out = { detached, ahead, behind, staged, unstaged, hasConflicts };
  if (branch !== undefined) out.branch = branch;
  if (upstream) out.upstream = upstream;
  return out;
}

// ── Helper to drive @xterm/headless and extract screen snapshot ──────────────

async function runXterm(chunks, cols, rows, scrollback) {
  const term = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  for (const chunk of chunks) {
    if (chunk.length > 0) term.write(chunk);
  }
  await new Promise((resolve) => term.write("", resolve));
  return term;
}

function readXtermViewport(term) {
  const buf = term.buffer.active;
  const lines = [];
  for (let r = 0; r < term.rows; r++) {
    const line = buf.getLine(buf.baseY + r);
    lines.push(line ? line.translateToString(true) : "");
  }
  return {
    type: buf.type,
    cursorX: buf.cursorX,
    cursorY: buf.cursorY,
    baseY: buf.baseY,
    lines,
  };
}

function readXtermLineCells(term, absRow) {
  const buf = term.buffer.active;
  const line = buf.getLine(absRow);
  if (!line) return [];
  const cell = buf.getNullCell();
  const out = [];
  for (let x = 0; x < term.cols; x++) {
    line.getCell(x, cell);
    if (cell.getWidth() === 0) continue;
    out.push({
      ch: cell.getChars() || " ",
      fgMode: cell.isFgRGB() ? "rgb" : cell.isFgPalette() ? "pal" : "def",
      fg: cell.isFgDefault() ? 0 : cell.getFgColor(),
      bgMode: cell.isBgRGB() ? "rgb" : cell.isBgPalette() ? "pal" : "def",
      bg: cell.isBgDefault() ? 0 : cell.getBgColor(),
      bold: cell.isBold(),
      italic: cell.isItalic(),
      underline: cell.isUnderline(),
      inverse: cell.isInverse(),
    });
  }
  while (
    out.length > 0 &&
    out[out.length - 1].ch === " " &&
    out[out.length - 1].bgMode === "def" &&
    !out[out.length - 1].inverse
  ) {
    out.pop();
  }
  return out;
}

// ── Bundle src/main/native-accel.ts to test the real TS loader ───────────────

async function loadNativeAccelModule(tmpDir) {
  const outfile = path.join(tmpDir, "native-accel.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "main", "native-accel.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    plugins: [
      {
        name: "stub-electron",
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({
            path: "electron",
            namespace: "stub-electron",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub-electron" }, () => ({
            contents: `module.exports = { app: { isPackaged: false, getAppPath: () => ${JSON.stringify(ROOT)} } };`,
            loader: "js",
          }));
        },
      },
    ],
  });
  return require(outfile);
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-native-accel-"));
  const prevEnvAccel = process.env.CODARA_ACCEL;
  const prevEnvPath = process.env.CODARA_ACCEL_PATH;

  try {
    const loader = await loadNativeAccelModule(tmpDir);

    // 1. Loader fallback when CODARA_ACCEL=0
    process.env.CODARA_ACCEL = "0";
    loader.resetNativeAccelCacheForTests();
    check("loader returns null when CODARA_ACCEL=0", loader.getNativeAccel() === null);

    // 2. Loader checks for native binary
    delete process.env.CODARA_ACCEL;
    delete process.env.CODARA_ACCEL_PATH;
    loader.resetNativeAccelCacheForTests();
    const accel = loader.getNativeAccel();
    const accelPath = loader.getNativeAccelPath();

    if (!accel) {
      console.log(
        `SKIP native addon not built for ${process.platform}-${process.arch} (run npm run build:native to build)`,
      );
      return;
    }

    check("native addon loaded from resources/native", Boolean(accelPath && accelPath.endsWith(".node")), accelPath);
    check("native addon version === 1", accel.version === 1);

    const expectedMethods = [
      "parsePorcelainV2Fast",
      "countUntrackedLinesFast",
      "sortPathsCaseInsensitiveFast",
      "listProcessesFast",
      "listTtyProcessesFast",
      "repairJsonlTailFast",
      "stripAnsiFast",
      "vtCreate",
      "vtIngest",
      "vtResize",
      "vtSetDetached",
      "vtTakeDetachedReplay",
      "vtRenderPlainScreen",
      "vtReadTail",
      "vtClearTail",
      "vtDetachedBytes",
      "vtTailBytes",
      "vtMemoryBytes",
      "vtDispose",
    ];
    check(
      "all 19 NativeAccel methods exported",
      expectedMethods.every((m) => typeof accel[m] === "function"),
    );

    // ── 3. parsePorcelainV2Fast parity + 100k stress test ────────────────────
    {
      const fixture = [
        "# branch.oid 0123456789abcdef0123456789abcdef01234567",
        "# branch.head feat/perf-boost",
        "# branch.upstream origin/feat/perf-boost",
        "# branch.ab +5 -2",
        "1 MM N... 100644 100644 100644 abcdef1 abcdef2 src/Zeta.ts",
        "1 A. N... 000000 100644 100644 0000000 abcdef2 src/alpha.ts",
        "1 .D N... 100644 100644 000000 abcdef1 0000000 docs/My File (1).md",
        "1 T. N... 100644 120000 120000 abcdef1 abcdef2 link/symlink.txt",
        "2 R. N... 100644 100644 100644 abcdef1 abcdef2 R100 src/new name.ts",
        "src/old name.ts",
        "2 C. N... 100644 100644 100644 abcdef1 abcdef2 C095 src/copied.ts",
        "src/origin.ts",
        "u UU N... 100644 100644 100644 100644 abcdef1 abcdef2 abcdef3 src/conflict.ts",
        "? untracked/file one.txt",
        "? café/résumé.txt",
        "! ignored/should-not-appear.log",
        "",
      ].join("\0");

      const expected = jsParseStatus(fixture);
      const actual = accel.parsePorcelainV2Fast(Buffer.from(fixture, "utf8"));
      let exactParity = true;
      let diffMsg = "";
      try {
        assert.deepStrictEqual(actual, expected);
      } catch (err) {
        exactParity = false;
        diffMsg = err.message;
      }
      check("parsePorcelainV2Fast exact parity with git-ops parseStatus", exactParity, diffMsg);

      // Detached HEAD and unborn repo checks
      const detachedBuf = Buffer.from(
        "# branch.oid deadbeef1234567890abcdef1234567890abcdef\0# branch.head (detached)\0",
      );
      const detRes = accel.parsePorcelainV2Fast(detachedBuf);
      check(
        "parsePorcelainV2Fast detached HEAD short OID",
        detRes.branch === "deadbee" && detRes.detached === true && detRes.upstream === undefined,
      );

      const initialBuf = Buffer.from("# branch.oid (initial)\0# branch.head (detached)\0");
      const initRes = accel.parsePorcelainV2Fast(initialBuf);
      check(
        "parsePorcelainV2Fast unborn repo leaves branch undefined",
        initRes.branch === undefined && initRes.detached === false,
      );

      // 100,000-entry stress & performance test
      const N = 100_000;
      const parts = [
        "# branch.oid 0123456789abcdef0123456789abcdef01234567\0",
        "# branch.head main\0",
        "# branch.upstream origin/main\0",
        "# branch.ab +12 -3\0",
      ];
      for (let i = 0; i < N; i++) {
        const bucket = (N - 1 - i).toString().padStart(6, "0");
        const casePrefix = i % 2 === 0 ? "Pkg" : "pkg";
        if (i % 10 === 0) {
          parts.push(`1 M. N... 100644 100644 100644 aaaaaaa bbbbbbb ${casePrefix}/dir_${i % 100}/file_${bucket}.ts\0`);
        } else if (i % 10 === 1) {
          parts.push(`1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb ${casePrefix}/dir_${i % 100}/file_${bucket}.ts\0`);
        } else {
          parts.push(`? ${casePrefix}/untracked_${i % 100}/file_${bucket}.ts\0`);
        }
      }
      const bigBuf = Buffer.from(parts.join(""), "utf8");
      const t0 = performance.now();
      const bigRes = accel.parsePorcelainV2Fast(bigBuf);
      const elapsed = performance.now() - t0;

      let sortedOk = true;
      for (let i = 1; i < bigRes.unstaged.length; i++) {
        const a = bigRes.unstaged[i - 1].path.toLowerCase();
        const b = bigRes.unstaged[i].path.toLowerCase();
        if (a > b) {
          sortedOk = false;
          break;
        }
      }
      check(
        "parsePorcelainV2Fast 100k entries parsed & sorted",
        bigRes.staged.length === 10_000 &&
          bigRes.unstaged.length === 90_000 &&
          bigRes.ahead === 12 &&
          bigRes.behind === 3 &&
          sortedOk,
        `${elapsed.toFixed(2)} ms (${(bigBuf.length / (1024 * 1024)).toFixed(2)} MB)`,
      );

      // parsePorcelainV2LimitedFast bounds huge untracked trees by folder
      const limParts = [
        "# branch.oid 0123456789abcdef0123456789abcdef01234567\0",
        "# branch.head main\0",
        "1 M. N... 100644 100644 100644 aaaaaaa bbbbbbb Makefile\0",
      ];
      for (let i = 0; i < 5_000; i++) limParts.push(`? data/shard-${i % 10}/item-${i}.bin\0`);
      for (let i = 0; i < 40; i++) limParts.push(`? src/file-${i}.ts\0`);
      const limBuf = Buffer.from(limParts.join(""), "utf8");
      const limRes = accel.parsePorcelainV2LimitedFast(limBuf, 1_000);
      check(
        "parsePorcelainV2LimitedFast bounds untracked folder tree",
        limRes.staged.length === 1 &&
          Object.prototype.hasOwnProperty.call(limRes.staged[0], "oldPath") &&
          limRes.unstaged.length === 40 &&
          limRes.untrackedNotListed &&
          limRes.untrackedNotListed.count === 5_000 &&
          limRes.untrackedNotListed.folders.length === 1 &&
          limRes.untrackedNotListed.folders[0].path === "data/" &&
          limRes.untrackedNotListed.folders[0].count === 5_000,
      );
    }

    // ── 4. sortPathsCaseInsensitiveFast ──────────────────────────────────────
    {
      const input = ["z/beta.ts", "A/file.ts", "b/file.ts", "a/Alpha.ts", "Z/alpha.ts", "café.ts", "Apple.ts"];
      const sorted = accel.sortPathsCaseInsensitiveFast(input);
      const expected = ["a/Alpha.ts", "A/file.ts", "Apple.ts", "b/file.ts", "café.ts", "Z/alpha.ts", "z/beta.ts"];
      check(
        "sortPathsCaseInsensitiveFast ordering",
        JSON.stringify(sorted) === JSON.stringify(expected),
        JSON.stringify(sorted),
      );
      check(
        "sortPathsCaseInsensitiveFast empty array",
        accel.sortPathsCaseInsensitiveFast([]).length === 0,
      );
    }

    // ── 5. countUntrackedLinesFast parity + 2,500x16KB benchmark ─────────────
    {
      const untrackedDir = path.join(tmpDir, "untracked-unit");
      fs.mkdirSync(path.join(untrackedDir, "sub"), { recursive: true });
      fs.writeFileSync(path.join(untrackedDir, "empty.txt"), "");
      fs.writeFileSync(path.join(untrackedDir, "one-no-nl.txt"), "hello world");
      fs.writeFileSync(path.join(untrackedDir, "three-nl.txt"), "a\nb\nc\n");
      fs.writeFileSync(path.join(untrackedDir, "three-no-nl.txt"), "a\nb\nc");
      fs.writeFileSync(path.join(untrackedDir, "binary.bin"), Buffer.from([0x41, 0x00, 0x42, 0x0a]));
      fs.writeFileSync(path.join(untrackedDir, "too-big.txt"), "x\n".repeat(1000));

      const rels = [
        "empty.txt",
        "one-no-nl.txt",
        "three-nl.txt",
        "three-no-nl.txt",
        "binary.bin",
        "too-big.txt",
        "sub",
        "missing.txt",
      ];
      const stats = accel.countUntrackedLinesFast(untrackedDir, rels, 1024, 100, 1024 * 1024);
      check(
        "countUntrackedLinesFast exact edge cases",
        stats.length === 8 &&
          stats[0].insertions === 0 && stats[0].binary === false &&
          stats[1].insertions === 1 && stats[1].binary === false &&
          stats[2].insertions === 3 && stats[2].binary === false &&
          stats[3].insertions === 3 && stats[3].binary === false &&
          stats[4].insertions === 0 && stats[4].binary === true &&
          stats[5].insertions === 0 && stats[5].binary === true && stats[5].skipped === true &&
          stats[6].insertions === 0 && stats[6].binary === true &&
          stats[7].insertions === 0 && stats[7].binary === true,
      );

      // maxFiles and maxTotalBytes caps
      const cappedFiles = accel.countUntrackedLinesFast(untrackedDir, rels, 1024, 2, 1024 * 1024);
      check("countUntrackedLinesFast enforces maxFiles", cappedFiles.length === 2);

      const budgetStats = accel.countUntrackedLinesFast(
        untrackedDir,
        ["three-nl.txt", "three-no-nl.txt", "one-no-nl.txt"],
        1024,
        10,
        8,
      );
      check(
        "countUntrackedLinesFast enforces maxTotalBytes budget",
        budgetStats.some((s) => s.skipped === true) && budgetStats.some((s) => !s.skipped && s.insertions > 0),
      );

      // 2,500 files x 16 KB benchmark
      const benchDir = path.join(tmpDir, "untracked-bench");
      fs.mkdirSync(benchDir, { recursive: true });
      const fileCount = 2500;
      // 256 lines x 64 bytes = 16,384 bytes per file
      const payload = Buffer.from(`${"a".repeat(63)}\n`.repeat(256), "utf8");
      const benchPaths = [];
      for (let i = 0; i < fileCount; i++) {
        const name = `f_${i}.txt`;
        benchPaths.push(name);
        fs.writeFileSync(path.join(benchDir, name), payload);
      }
      const rssBefore = process.memoryUsage().rss;
      const t0 = performance.now();
      const benchRes = accel.countUntrackedLinesFast(
        benchDir,
        benchPaths,
        4 * 1024 * 1024,
        fileCount,
        64 * 1024 * 1024,
      );
      const elapsed = performance.now() - t0;
      const rssDeltaMb = (process.memoryUsage().rss - rssBefore) / (1024 * 1024);
      const allExact =
        benchRes.length === fileCount &&
        benchRes.every((r, idx) => r.path === benchPaths[idx] && r.insertions === 256 && !r.binary && !r.skipped);
      check(
        "countUntrackedLinesFast 2,500 x 16 KB files exact",
        allExact,
        `${elapsed.toFixed(2)} ms, RSS delta ${rssDeltaMb.toFixed(2)} MB`,
      );
      fs.rmSync(benchDir, { recursive: true, force: true });
    }

    // ── 6. listProcessesFast & listTtyProcessesFast ──────────────────────────
    {
      const t0 = performance.now();
      const procsBare = accel.listProcessesFast(false);
      const elapsedBare = performance.now() - t0;

      const t1 = performance.now();
      const procsFull = accel.listProcessesFast(true);
      const elapsedFull = performance.now() - t1;

      const selfBare = Array.isArray(procsBare) ? procsBare.find((p) => p.pid === process.pid) : null;
      const selfFull = Array.isArray(procsFull) ? procsFull.find((p) => p.pid === process.pid) : null;

      check(
        "listProcessesFast(false) finds current process",
        Boolean(
          selfBare &&
            selfBare.ppid === process.ppid &&
            selfBare.command.length > 0 &&
            selfBare.args === "" &&
            (process.platform === "win32" || selfBare.startTicks > 0),
        ),
        `${procsBare ? procsBare.length : 0} procs in ${elapsedBare.toFixed(2)} ms`,
      );
      check(
        "listProcessesFast(true) includes cmdline args",
        Boolean(
          selfFull &&
            selfFull.ppid === process.ppid &&
            selfFull.args.includes("test-native-accel"),
        ),
        `${procsFull ? procsFull.length : 0} procs in ${elapsedFull.toFixed(2)} ms`,
      );

      if (process.platform === "linux" || process.platform === "darwin") {
        const missingTty = accel.listTtyProcessesFast(
          process.platform === "linux" ? "pts/999999" : "ttys999999",
        );
        check("listTtyProcessesFast missing tty returns empty array", Array.isArray(missingTty) && missingTty.length === 0);
        check("listTtyProcessesFast rejects path traversal", accel.listTtyProcessesFast("../etc/passwd") === null);

        // Find any active TTY device on the system to verify real device matching + startTicks.
        let activeTty = null;
        if (process.platform === "linux") {
          try {
            const ptsEntries = fs.readdirSync("/dev/pts").filter((n) => /^\d+$/.test(n));
            for (const n of ptsEntries) {
              const list = accel.listTtyProcessesFast(`pts/${n}`);
              if (Array.isArray(list) && list.length > 0) {
                activeTty = { tty: `pts/${n}`, list };
                break;
              }
            }
          } catch {
            // /dev/pts may be inaccessible in minimal sandboxes.
          }
        } else {
          try {
            const ttyEntries = fs.readdirSync("/dev").filter((n) => /^ttys\d+$/.test(n));
            for (const n of ttyEntries) {
              const list = accel.listTtyProcessesFast(n);
              if (Array.isArray(list) && list.length > 0) {
                activeTty = { tty: n, list };
                break;
              }
            }
          } catch {
            // /dev may be restricted.
          }
        }
        if (activeTty) {
          const tTty = performance.now();
          const byFullPath = accel.listTtyProcessesFast(`/dev/${activeTty.tty}`);
          const ttyMs = performance.now() - tTty;
          const validShape =
            Array.isArray(byFullPath) &&
            byFullPath.length > 0 &&
            byFullPath.every(
              (p) =>
                Number.isInteger(p.pid) &&
                p.pid > 0 &&
                Number.isInteger(p.ppid) &&
                Number.isInteger(p.pgid) &&
                typeof p.stat === "string" &&
                p.stat.length >= 1 &&
                Number.isSafeInteger(p.startTicks) &&
                p.startTicks >= 0,
            );
          check(
            "listTtyProcessesFast matches real POSIX TTY with startTicks",
            validShape,
            `${activeTty.tty}: ${byFullPath ? byFullPath.length : 0} procs in ${ttyMs.toFixed(2)} ms`,
          );
        } else {
          console.log("SKIP no active TTY processes visible in sandbox");
        }
        if (process.platform === "darwin") {
          const procs = accel.listProcessesFast(false);
          const self = procs && procs.find((p) => p.pid === process.pid);
          check(
            "macOS listProcessesFast reports Unix epoch seconds and pgid/sid",
            Boolean(
              self &&
                self.startTicks >= 1_000_000_000 &&
                self.startTicks < 5_000_000_000 &&
                self.processGroupId > 0 &&
                self.sessionId > 0,
            ),
            self ? JSON.stringify(self) : "missing self",
          );
        }
      } else {
        check(
          "listTtyProcessesFast returns null on unsupported OS",
          accel.listTtyProcessesFast("ttys000") === null,
        );
      }
    }

    // ── 7. repairJsonlTailFast parity + 50 MB benchmark ──────────────────────
    {
      const jsonlDir = path.join(tmpDir, "jsonl");
      fs.mkdirSync(jsonlDir, { recursive: true });
      const mkLine = (i) => JSON.stringify({ type: "assistant", id: i, text: `msg-${i} "quoted" \\ \u0041` });

      // Healthy file
      const healthyPath = path.join(jsonlDir, "healthy.jsonl");
      const healthyContent = `${mkLine(1)}\n${mkLine(2)}\n`;
      fs.writeFileSync(healthyPath, healthyContent, "utf8");
      const rHealthy = accel.repairJsonlTailFast(healthyPath, 262_144);
      check(
        "repairJsonlTailFast healthy file is a no-op",
        rHealthy.repaired === false &&
          rHealthy.truncatedBytes === 0 &&
          rHealthy.backupTail === undefined &&
          fs.readFileSync(healthyPath, "utf8") === healthyContent,
      );

      // Complete-but-unterminated last line
      const untermPath = path.join(jsonlDir, "unterm.jsonl");
      const untermContent = `${mkLine(1)}\n${mkLine(2)}`;
      fs.writeFileSync(untermPath, untermContent, "utf8");
      const rUnterm = accel.repairJsonlTailFast(untermPath, 262_144);
      check(
        "repairJsonlTailFast complete-but-unterminated last line is a no-op",
        rUnterm.repaired === false && fs.readFileSync(untermPath, "utf8") === untermContent,
      );

      // Empty and missing files
      const emptyPath = path.join(jsonlDir, "empty.jsonl");
      fs.writeFileSync(emptyPath, "", "utf8");
      check("repairJsonlTailFast empty file is a no-op", accel.repairJsonlTailFast(emptyPath, 262_144).repaired === false);
      check(
        "repairJsonlTailFast missing file is a no-op",
        accel.repairJsonlTailFast(path.join(jsonlDir, "missing.jsonl"), 262_144).repaired === false,
      );

      // All-corrupt file
      const allBadPath = path.join(jsonlDir, "allbad.jsonl");
      fs.writeFileSync(allBadPath, '{"type":"user","broken":', "utf8");
      check(
        "repairJsonlTailFast all-corrupt file left untouched",
        accel.repairJsonlTailFast(allBadPath, 262_144).repaired === false &&
          fs.readFileSync(allBadPath, "utf8") === '{"type":"user","broken":',
      );

      // Single truncated trailing line + lone surrogate / deep nesting / big exponent valid lines
      const trickyValid =
        '{"surrogate":"\\uD800","big":1e500,"nested":' +
        "[".repeat(300) +
        "1" +
        "]".repeat(300) +
        "}\n";
      const badTail = '{"type":"assistant","partial":"cut-mid-write';
      const truncPath = path.join(jsonlDir, "truncated.jsonl");
      fs.writeFileSync(truncPath, trickyValid + badTail, "utf8");
      const rTrunc = accel.repairJsonlTailFast(truncPath, 262_144);
      check(
        "repairJsonlTailFast repairs truncated tail & preserves tricky valid JSON",
        rTrunc.repaired === true &&
          rTrunc.truncatedBytes === Buffer.byteLength(badTail) &&
          Buffer.isBuffer(rTrunc.backupTail) &&
          rTrunc.backupTail.toString("utf8") === badTail &&
          fs.readFileSync(truncPath, "utf8") === trickyValid,
      );

      // Multiple corrupt trailing lines + blank lines
      const multiPath = path.join(jsonlDir, "multi-corrupt.jsonl");
      const multiGood = `${mkLine(1)}\r\n${mkLine(2)}\r\n`;
      const multiBad = '{"bad1":\n{"bad2": [1, 2,}\n\n';
      fs.writeFileSync(multiPath, multiGood + multiBad, "utf8");
      const rMulti = accel.repairJsonlTailFast(multiPath, 262_144);
      check(
        "repairJsonlTailFast strips multiple corrupt lines & trailing blanks",
        rMulti.repaired === true &&
          rMulti.truncatedBytes === Buffer.byteLength(multiBad) &&
          rMulti.backupTail.toString("utf8") === multiBad &&
          fs.readFileSync(multiPath, "utf8") === multiGood,
      );

      // 50 MB JSONL tail repair benchmark
      const bigJsonlPath = path.join(jsonlDir, "huge-50mb.jsonl");
      const chunkLine = `${JSON.stringify({ type: "assistant", padding: "x".repeat(480) })}\n`;
      const chunkBlock = Buffer.from(chunkLine.repeat(128), "utf8"); // ~64 KB
      const fd = fs.openSync(bigJsonlPath, "w");
      let written = 0;
      const targetBytes = 50 * 1024 * 1024;
      while (written < targetBytes) {
        fs.writeSync(fd, chunkBlock);
        written += chunkBlock.length;
      }
      const corruptSuffix = Buffer.from('{"type":"assistant","uuid":"crash","content":"trunc', "utf8");
      fs.writeSync(fd, corruptSuffix);
      fs.closeSync(fd);

      const tBig = performance.now();
      const rBig = accel.repairJsonlTailFast(bigJsonlPath, 262_144);
      const bigMs = performance.now() - tBig;
      const finalSize = fs.statSync(bigJsonlPath).size;
      check(
        "repairJsonlTailFast 50 MB transcript positioned repair",
        rBig.repaired === true &&
          rBig.truncatedBytes === corruptSuffix.length &&
          rBig.backupTail.equals(corruptSuffix) &&
          finalSize === written,
        `${bigMs.toFixed(3)} ms on ${(written / (1024 * 1024)).toFixed(1)} MB file`,
      );
      fs.rmSync(bigJsonlPath, { force: true });

      // transcriptRepairCutFast parity on torn, trailing blanks, healthy, and partial-window shapes
      const validRec = `${mkLine(1)}\n${mkLine(2)}\n`;
      const tornBuf = Buffer.from(`${validRec}{"partial":`, "utf8");
      const blanksBuf = Buffer.from(`${validRec}\n\n`, "utf8");
      const healthyBuf = Buffer.from(validRec, "utf8");
      const partialWindowBuf = Buffer.from('{"still-partial":true', "utf8");
      check(
        "transcriptRepairCutFast matches torn/blank/healthy/more semantics",
        accel.transcriptRepairCutFast(tornBuf, tornBuf.length) === Buffer.byteLength(validRec) &&
          accel.transcriptRepairCutFast(blanksBuf, blanksBuf.length) === Buffer.byteLength(validRec) &&
          accel.transcriptRepairCutFast(healthyBuf, healthyBuf.length) === "keep" &&
          accel.transcriptRepairCutFast(partialWindowBuf, partialWindowBuf.length + 1000) === "more",
      );
    }

    // ── 8. stripAnsiFast ─────────────────────────────────────────────────────
    {
      const plain = "Hello plain ASCII text 12345!";
      check("stripAnsiFast plain ASCII string unchanged", accel.stripAnsiFast(plain) === plain);

      const plainUtf8 = "Hello 世界 🚀 café";
      check("stripAnsiFast plain UTF-8 string unchanged", accel.stripAnsiFast(plainUtf8) === plainUtf8);
      check("stripAnsiFast plain Buffer decoded", accel.stripAnsiFast(Buffer.from(plainUtf8)) === plainUtf8);

      const messy =
        "\x1b[?1049h\x1b]0;Window Title\x07\x1b]133;C\x1b\\" +
        "\x1b[1;38;2;255;128;0mHello\x1b[0m " +
        "\x1b7\x1b(B\x1bP+q544e\x1b\\\x1b_Ghello\x1b\\" +
        "\x1b[2K\x1b[1AWorld\x1b8\x1b[?1049l";
      check(
        "stripAnsiFast strips CSI, OSC (BEL+ST), DCS, APC, nF, and 2-byte ESC",
        accel.stripAnsiFast(messy) === "Hello World" &&
          accel.stripAnsiFast(Buffer.from(messy, "utf8")) === "Hello World",
        JSON.stringify(accel.stripAnsiFast(messy)),
      );
    }

    // ── 9. VT100/ANSI Screen Reducer + Flat Tail Ring ────────────────────────
    {
      // 9a. Tail ring wrap-around, partial reads, clearTail, and flags
      const h = accel.vtCreate(80, 24, 100, 16);
      check("vtTailBytes starts at 0", accel.vtTailBytes(h) === 0);
      accel.vtIngest(h, Buffer.from("0123456789"), false);
      check("vtTailBytes tracks linear growth", accel.vtTailBytes(h) === 10);
      check("vtReadTail reads full linear tail", accel.vtReadTail(h, 64).toString() === "0123456789");
      accel.vtIngest(h, Buffer.from("ABCDEFGHIJ"), false);
      check("vtTailBytes capped at tailCapBytes", accel.vtTailBytes(h) === 16);
      check("vtReadTail wraps cleanly (FIFO)", accel.vtReadTail(h, 16).toString() === "456789ABCDEFGHIJ");
      check("vtReadTail maxBytes slices last N bytes", accel.vtReadTail(h, 5).toString() === "FGHIJ");
      accel.vtClearTail(h);
      check("vtClearTail resets tail to 0", accel.vtTailBytes(h) === 0 && accel.vtReadTail(h, 16).length === 0);

      // Flags bitmask including split OSC shell marker across chunks
      const fTitle = accel.vtIngest(h, Buffer.from("\x1b]2;My Pane\x07"), false);
      check("vtIngest flag bitmask: OSC + titleChange", (fTitle & (1 | 16)) === (1 | 16) && (fTitle & 2) === 0);

      const fSplit1 = accel.vtIngest(h, Buffer.from("\x1b]133;"), false);
      const fSplit2 = accel.vtIngest(h, Buffer.from("C\x07"), false);
      check(
        "vtIngest flag bitmask: split OSC 133 shellMarker across chunks",
        fSplit1 === 0 && (fSplit2 & (1 | 2)) === (1 | 2),
      );

      const fAltEnter = accel.vtIngest(h, Buffer.from("\x1b[?1049h"), false);
      const fAltExit = accel.vtIngest(h, Buffer.from("\x1b[?1049l"), false);
      check(
        "vtIngest flag bitmask: altEnter & altExit",
        (fAltEnter & 4) === 4 && (fAltExit & 8) === 8,
      );
      accel.vtDispose(h);

      // 9b. UTF-8 multi-byte characters split across 1-byte chunks
      const hUtf8 = accel.vtCreate(40, 5, 10, 1024);
      const utf8Bytes = Buffer.from("Hi 中🚀!\r\nNext", "utf8");
      for (let i = 0; i < utf8Bytes.length; i++) {
        accel.vtIngest(hUtf8, utf8Bytes.subarray(i, i + 1), false);
      }
      check(
        "vtIngest decodes multi-byte UTF-8 split across chunks",
        accel.vtRenderPlainScreen(hUtf8) === "Hi 中🚀!\nNext",
        JSON.stringify(accel.vtRenderPlainScreen(hUtf8)),
      );
      accel.vtDispose(hUtf8);

      // 9c. Visual + color + cursor parity against @xterm/headless (complex ANSI stream)
      {
        const cols = 60;
        const rows = 12;
        const stream = Buffer.from(
          "\x1b[1;32mBold Green Header\x1b[0m\r\n" +
            "\x1b[38;5;208mOrange256\x1b[0m \x1b[38;2;10;200;150;48;2;20;30;40mTrueColor\x1b[0m\r\n" +
            "\x1b[3;4;7mItalicUnderlineInverse\x1b[0m\r\n" +
            "ABCDEFGH\x1b[4D\x1b[2P\x1b[1@Z\r\n" + // delete 2 chars, insert 1 blank + Z
            "1234567890\x1b[5G\x1b[3X\r\n" + // erase 3 chars at col 5
            "Line to keep\r\n" +
            "Scratch line\x1b[2K\rReplaced line\r\n" +
            "\x1b7SavedPos\x1b8Over\r\n" +
            "WrapLine:" + "W".repeat(cols) + "Tail\r\n" +
            "\x1b[11;5HPositioned",
          "utf8",
        );

        const refTerm = await runXterm([stream], cols, rows, 200);
        const hVt = accel.vtCreate(cols, rows, 200, 64 * 1024);
        accel.vtIngest(hVt, stream, true);
        const replay = accel.vtTakeDetachedReplay(hVt);
        const replayTerm = await runXterm([replay], cols, rows, 200);

        const refView = readXtermViewport(refTerm);
        const repView = readXtermViewport(replayTerm);
        let cellsMatch = true;
        let firstDiff = "";
        for (let r = 0; r < rows; r++) {
          const a = readXtermLineCells(refTerm, refTerm.buffer.active.baseY + r);
          const b = readXtermLineCells(replayTerm, replayTerm.buffer.active.baseY + r);
          if (JSON.stringify(a) !== JSON.stringify(b)) {
            cellsMatch = false;
            firstDiff = `row ${r}: ref=${JSON.stringify(refView.lines[r])} vs rep=${JSON.stringify(repView.lines[r])}`;
            break;
          }
        }
        check(
          "VT complex ANSI + SGR + cursor parity against @xterm/headless",
          cellsMatch &&
            refView.cursorX === repView.cursorX &&
            refView.cursorY === repView.cursorY &&
            refView.baseY === repView.baseY,
          firstDiff || `replay=${replay.length} B, cursor=(${repView.cursorX},${repView.cursorY})`,
        );

        refTerm.dispose();
        replayTerm.dispose();
        accel.vtDispose(hVt);
      }

      // 9d. Scrollback retention parity against @xterm/headless
      {
        const cols = 40;
        const rows = 8;
        const sbCap = 50;
        let sbData = "";
        for (let i = 1; i <= 120; i++) {
          sbData += `\x1b[36mLine ${String(i).padStart(3, "0")}\x1b[0m payload\r\n`;
        }
        sbData += "Final prompt> ";
        const buf = Buffer.from(sbData, "utf8");

        const refTerm = await runXterm([buf], cols, rows, sbCap);
        const hVt = accel.vtCreate(cols, rows, sbCap, 64 * 1024);
        accel.vtIngest(hVt, buf, true);
        const replay = accel.vtTakeDetachedReplay(hVt);
        const replayTerm = await runXterm([replay], cols, rows, sbCap);

        const refView = readXtermViewport(refTerm);
        const repView = readXtermViewport(replayTerm);
        let sbLinesMatch = refTerm.buffer.normal.length === replayTerm.buffer.normal.length;
        if (sbLinesMatch) {
          for (let r = 0; r < refTerm.buffer.normal.length; r++) {
            const l1 = refTerm.buffer.normal.getLine(r).translateToString(true);
            const l2 = replayTerm.buffer.normal.getLine(r).translateToString(true);
            if (l1 !== l2) {
              sbLinesMatch = false;
              break;
            }
          }
        }
        check(
          "VT scrollback + viewport + cursor parity against @xterm/headless",
          sbLinesMatch && refView.cursorX === repView.cursorX && refView.cursorY === repView.cursorY,
          `lines=${replayTerm.buffer.normal.length}, baseY=${repView.baseY}`,
        );

        refTerm.dispose();
        replayTerm.dispose();
        accel.vtDispose(hVt);
      }

      // 9e. Alternate screen (?1049h) parity + primary restoration on ?1049l
      {
        const cols = 50;
        const rows = 10;
        const enterAlt = Buffer.from(
          "Primary line 1\r\nPrimary line 2\r\n$ top\r\n" +
            "\x1b[?1049h\x1b[?25l\x1b[1;1H\x1b[7m TOP MONITOR 12:00 \x1b[0m" +
            "\x1b[3;1HPID  CMD\x1b[4;1H123  node",
          "utf8",
        );

        const refTerm = await runXterm([enterAlt], cols, rows, 50);
        const hVt = accel.vtCreate(cols, rows, 50, 64 * 1024);
        accel.vtIngest(hVt, enterAlt, true);
        const replay = accel.vtTakeDetachedReplay(hVt);
        const replayTerm = await runXterm([replay], cols, rows, 50);

        const refAlt = readXtermViewport(refTerm);
        const repAlt = readXtermViewport(replayTerm);

        // Now exit alt screen on both and confirm primary screen was preserved!
        const exitAlt = Buffer.from("\x1b[?1049l\x1b[?25hBack on shell", "utf8");
        refTerm.write(exitAlt);
        replayTerm.write(exitAlt);
        await new Promise((r) => refTerm.write("", r));
        await new Promise((r) => replayTerm.write("", r));
        const refNorm = readXtermViewport(refTerm);
        const repNorm = readXtermViewport(replayTerm);

        check(
          "VT alternate screen (?1049h) + primary restore (?1049l) parity",
          refAlt.type === "alternate" &&
            repAlt.type === "alternate" &&
            JSON.stringify(refAlt.lines) === JSON.stringify(repAlt.lines) &&
            refNorm.type === "normal" &&
            repNorm.type === "normal" &&
            JSON.stringify(refNorm.lines) === JSON.stringify(repNorm.lines) &&
            refNorm.cursorX === repNorm.cursorX &&
            refNorm.cursorY === repNorm.cursorY,
        );

        refTerm.dispose();
        replayTerm.dispose();
        accel.vtDispose(hVt);
      }

      // 9f. 20 MB inline-agent spinner compaction + visual parity against @xterm/headless
      {
        const cols = 100;
        const rows = 30;
        const hSpin = accel.vtCreate(cols, rows, 500, 256 * 1024);
        const initFrame = Buffer.from(
          "\x1b[1;35mCodara Agent Session\x1b[0m\r\n" +
            "Task: optimize native runtime\r\n" +
            "\x1b[36m⠋ Thinking... step 0\x1b[0m\r\n" +
            "Status: initializing",
          "utf8",
        );

        // Build ~4 KB chunk containing ~50 redraws, ingest ~5,000 chunks = ~20 MB total!
        const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
        const redrawPerChunk = 50;
        const sampleChunks = [];
        for (let b = 0; b < 10; b++) {
          let s = "";
          for (let j = 0; j < redrawPerChunk; j++) {
            const f = frames[(b * redrawPerChunk + j) % frames.length];
            s += `\x1b[2K\x1b[1A\x1b[2K\r\x1b[36m${f} Thinking... iter ${String(b * 50 + j).padStart(6, "0")}\x1b[0m\r\nStatus: active ${String(j).padStart(4, "0")}`;
          }
          sampleChunks.push(Buffer.from(s, "utf8"));
        }
        const finalRedraw = Buffer.from(
          "\x1b[2K\x1b[1A\x1b[2K\r\x1b[32m✓ Completed 20 MB spinner storm!\x1b[0m\r\nStatus: done",
          "utf8",
        );

        let totalIngested = initFrame.length;
        const t0 = performance.now();
        accel.vtIngest(hSpin, initFrame, true);
        let idx = 0;
        while (totalIngested < 20 * 1024 * 1024) {
          const ch = sampleChunks[idx % sampleChunks.length];
          accel.vtIngest(hSpin, ch, true);
          totalIngested += ch.length;
          idx += 1;
        }
        accel.vtIngest(hSpin, finalRedraw, true);
        totalIngested += finalRedraw.length;
        const ingestMs = performance.now() - t0;

        const memBytes = accel.vtMemoryBytes(hSpin);
        const detachedEst = accel.vtDetachedBytes(hSpin);
        const tPlain = performance.now();
        const plainScreen = accel.vtRenderPlainScreen(hSpin);
        const plainMs = performance.now() - tPlain;

        const replayBuf = accel.vtTakeDetachedReplay(hSpin);
        const replayAgain = accel.vtTakeDetachedReplay(hSpin);

        // Verify parity against @xterm/headless fed init + final redraw
        const expectedTerm = await runXterm([initFrame, finalRedraw], cols, rows, 500);
        const actualTerm = await runXterm([replayBuf], cols, rows, 500);
        const expView = readXtermViewport(expectedTerm);
        const actView = readXtermViewport(actualTerm);

        check(
          "VT 20 MB inline-agent compaction speed, memory, and replay size",
          totalIngested >= 20 * 1024 * 1024 &&
            memBytes < 512 * 1024 &&
            detachedEst > 0 &&
            replayBuf.length < 1024 &&
            replayAgain.length === 0 &&
            accel.vtDetachedBytes(hSpin) === 0,
          `${(totalIngested / (1024 * 1024)).toFixed(2)} MB ingested in ${ingestMs.toFixed(2)} ms, mem=${(memBytes / 1024).toFixed(1)} KB, replay=${replayBuf.length} B, plain=${plainMs.toFixed(3)} ms`,
        );
        check(
          "VT 20 MB inline-agent replay visual parity against @xterm/headless",
          JSON.stringify(expView.lines) === JSON.stringify(actView.lines) &&
            expView.cursorX === actView.cursorX &&
            expView.cursorY === actView.cursorY &&
            plainScreen.includes("Completed 20 MB spinner storm!"),
        );

        expectedTerm.dispose();
        actualTerm.dispose();
        accel.vtDispose(hSpin);
      }

      // 9g. vtResize + double-dispose + memory leak stress test
      {
        const hR = accel.vtCreate(80, 24, 100, 4096);
        accel.vtIngest(hR, Buffer.from("Row1\r\nRow2\r\nRow3\r\nRow4\r\nRow5"), false);
        accel.vtResize(hR, 40, 3);
        const afterShrink = accel.vtRenderPlainScreen(hR);
        accel.vtResize(hR, 80, 10);
        const afterGrow = accel.vtRenderPlainScreen(hR);
        check(
          "vtResize preserves content across shrink and grow",
          afterShrink.includes("Row5") && afterGrow.includes("Row1") && afterGrow.includes("Row5"),
        );
        accel.vtDispose(hR);
        // Double dispose & post-dispose calls must be completely safe no-ops!
        accel.vtDispose(hR);
        check(
          "vtDispose double-free & post-dispose calls are safe",
          accel.vtMemoryBytes(hR) === 0 &&
            accel.vtTailBytes(hR) === 0 &&
            accel.vtDetachedBytes(hR) === 0 &&
            accel.vtRenderPlainScreen(hR) === "" &&
            accel.vtTakeDetachedReplay(hR).length === 0 &&
            accel.vtReadTail(hR, 1024).length === 0 &&
            accel.vtIngest(hR, Buffer.from("ignored"), true) === 0,
        );

        // Stress test: 2,000 create/ingest/dispose cycles
        const rssStart = process.memoryUsage().rss;
        const payload = Buffer.from("Stress test line \x1b[33mcolored\x1b[0m\r\n".repeat(100), "utf8");
        for (let i = 0; i < 2000; i++) {
          const handle = accel.vtCreate(80, 24, 100, 64 * 1024);
          accel.vtIngest(handle, payload, true);
          accel.vtDispose(handle);
        }
        const rssEnd = process.memoryUsage().rss;
        const leakDeltaMb = (rssEnd - rssStart) / (1024 * 1024);
        check(
          "VT 2,000 create/ingest/dispose stress test has no leak",
          leakDeltaMb < 40,
          `RSS delta ${leakDeltaMb.toFixed(2)} MB`,
        );
      }

      // 9h. Type-tag handle safety, borrow_bytes typedarray checks, and clearScrollback flag
      {
        const badHandles = [{}, Buffer.alloc(8), 42, null, "vt"];
        let allRejected = true;
        for (const bad of badHandles) {
          try {
            accel.vtRenderPlainScreen(bad);
            allRejected = false;
          } catch {
            // Expected TypeError
          }
        }
        check("VT handle type-tag rejects non-VT objects and buffers", allRejected);

        let rejectedNonByteTa = true;
        for (const badTa of [new Uint16Array(4), new Int32Array(4), new Float64Array(2)]) {
          try {
            accel.stripAnsiFast(badTa);
            rejectedNonByteTa = false;
          } catch {
            // Expected TypeError
          }
        }
        const okByteTa =
          accel.stripAnsiFast(new Uint8Array(Buffer.from("\x1b[31mhi\x1b[0m"))) === "hi" &&
          accel.stripAnsiFast(new Uint8ClampedArray(Buffer.from("ok"))) === "ok" &&
          accel.stripAnsiFast(new Int8Array(Buffer.from("ab"))) === "ab";
        check(
          "borrow_bytes accepts byte TypedArrays and rejects wider TypedArrays",
          rejectedNonByteTa && okByteTa,
        );

        const hZero = accel.vtCreate(80, 24, 0, 0);
        accel.vtIngest(hZero, Buffer.from("no tail stored\r\n"), true);
        const replayPreserve = accel.vtTakeDetachedReplay(hZero, false).toString("utf8");
        accel.vtIngest(hZero, Buffer.from("second\r\n"), true);
        const replayClear = accel.vtTakeDetachedReplay(hZero, true).toString("utf8");
        check(
          "vtCreate honors 0 tail cap and vtTakeDetachedReplay clearScrollback flag",
          accel.vtTailBytes(hZero) === 0 &&
            !replayPreserve.includes("\x1b[3J") &&
            replayClear.includes("\x1b[3J"),
        );
        accel.vtDispose(hZero);
      }

      // 9i. vtCompactScrollback, vtRenderForDisplay, and vtRenderScreenLines
      {
        const compact = accel.vtCompactScrollback(
          "",
          [Buffer.from("\x1b[1;31mbold red\x1b[0m\r\nplain\r\n")],
          80,
          10,
          200,
          64 * 1024,
        );
        const display = accel.vtRenderForDisplay(
          [
            "$ codex\r\n",
            Buffer.from("\x1b[?1049h\x1b[H\x1b[2J\x1b[2;1HALT FRAME"),
          ],
          60,
          10,
          200,
          64 * 1024,
        );
        const screenLines = accel.vtRenderScreenLines(
          Buffer.from(`${"\u{1F600}".repeat(12)}NEXT\r\n`),
          24,
          6,
          20,
        );
        check(
          "vtCompactScrollback emits canonical SGR resume form",
          compact.includes("\x1b[0;1;31mbold red\x1b[0m") && compact.includes("\x1b[3;1H"),
          JSON.stringify(compact),
        );
        check(
          "vtRenderForDisplay renders history + alt frame without switching screens",
          display.includes("$ codex") &&
            display.includes("ALT FRAME") &&
            !display.includes("?1049") &&
            display.endsWith("\r\n"),
          JSON.stringify(display),
        );
        check(
          "vtRenderScreenLines joins Unicode-11 wrapped emoji rows cleanly",
          screenLines.altScreen === false &&
            screenLines.lines.length === 1 &&
            screenLines.lines[0] === `${"\u{1F600}".repeat(12)}NEXT`,
          JSON.stringify(screenLines),
        );
      }
    }

    // ── 10. Async untracked line counter + parallel FS walker & fuzzy search ─
    {
      const asyncDir = path.join(tmpDir, "async-fs");
      fs.mkdirSync(path.join(asyncDir, "src", "deep"), { recursive: true });
      fs.mkdirSync(path.join(asyncDir, "node_modules", "pkg"), { recursive: true });
      fs.mkdirSync(path.join(asyncDir, ".git", "objects"), { recursive: true });
      fs.writeFileSync(path.join(asyncDir, "src", "index.ts"), "a\nb\nc\n");
      fs.writeFileSync(path.join(asyncDir, "src", "deep", "café.ts"), "x\ny");
      fs.writeFileSync(path.join(asyncDir, "src", "bin.dat"), Buffer.from([1, 2, 0, 4]));
      fs.writeFileSync(path.join(asyncDir, ".env"), "SECRET=1\n");
      fs.writeFileSync(path.join(asyncDir, "node_modules", "pkg", "ignored.js"), "ignored\n");
      fs.writeFileSync(path.join(asyncDir, ".git", "objects", "pack"), "git\n");
      if (process.platform !== "win32") {
        // Symlink loop back to parent must never hang or duplicate files.
        fs.symlinkSync(asyncDir, path.join(asyncDir, "src", "loop-link"));
        fs.symlinkSync(path.join(asyncDir, "src", "index.ts"), path.join(asyncDir, "src", "file-link.ts"));
      }

      const rels = ["src/index.ts", "src/deep/café.ts", "src/bin.dat"];
      const syncStats = accel.countUntrackedLinesFast(asyncDir, rels, 512 * 1024, 100, 10 * 1024 * 1024);
      const asyncStats = await accel.countUntrackedLinesAsync(asyncDir, rels, 512 * 1024, 100, 10 * 1024 * 1024);
      check(
        "countUntrackedLinesAsync matches countUntrackedLinesFast",
        JSON.stringify(asyncStats) === JSON.stringify(syncStats),
        JSON.stringify(asyncStats),
      );

      const walked = await accel.walkWorkspaceFilesAsync(asyncDir, ["node_modules", ".git"], 100);
      const sortedWalked = walked.files.slice().sort();
      check(
        "walkWorkspaceFilesAsync skips ignored dirs & symlinks, preserves UTF-8",
        walked.truncated === false &&
          sortedWalked.includes(".env") &&
          sortedWalked.includes("src/index.ts") &&
          sortedWalked.includes("src/deep/café.ts") &&
          sortedWalked.includes("src/bin.dat") &&
          !sortedWalked.some((p) => p.includes("node_modules") || p.includes(".git") || p.includes("loop-link") || p.includes("file-link")),
        JSON.stringify(sortedWalked),
      );

      const walkedCap = await accel.walkWorkspaceFilesAsync(asyncDir, ["node_modules", ".git"], 2);
      check(
        "walkWorkspaceFilesAsync honors maxFiles and sets truncated",
        walkedCap.files.length === 2 && walkedCap.truncated === true,
        JSON.stringify(walkedCap),
      );

      const subRes = await accel.searchFilesFuzzyAsync({
        root: asyncDir,
        tokens: ["src", "caf"],
        namePart: "caf",
        fuzzy: false,
        includeHidden: false,
        skippedNames: ["node_modules", ".git"],
        skippedPrefixes: [],
        maxCandidates: 50,
        maxEntries: 10000,
        maxDepth: 10,
        timeoutMs: 2000,
      });
      check(
        "searchFilesFuzzyAsync substring mode matches UTF-8 and skips hidden/ignored",
        subRes.truncated === false &&
          subRes.matches.length === 1 &&
          subRes.matches[0] === "src/deep/café.ts",
        JSON.stringify(subRes),
      );

      const hiddenRes = await accel.searchFilesFuzzyAsync({
        root: asyncDir,
        tokens: [".env"],
        namePart: ".env",
        fuzzy: false,
        includeHidden: true,
        skippedNames: ["node_modules", ".git"],
        skippedPrefixes: [],
      });
      check(
        "searchFilesFuzzyAsync finds hidden files when includeHidden=true",
        hiddenRes.matches.includes(".env"),
        JSON.stringify(hiddenRes),
      );

      const fuzzyRes = await accel.searchFilesFuzzyAsync({
        root: asyncDir,
        tokens: ["sdct"],
        namePart: "ct",
        fuzzy: true,
        includeHidden: false,
        skippedNames: ["node_modules", ".git"],
        skippedPrefixes: [],
      });
      check(
        "searchFilesFuzzyAsync fuzzy subsequence mode matches across segments",
        fuzzyRes.matches.includes("src/deep/café.ts"),
        JSON.stringify(fuzzyRes),
      );
    }
  } finally {
    if (prevEnvAccel === undefined) delete process.env.CODARA_ACCEL;
    else process.env.CODARA_ACCEL = prevEnvAccel;
    if (prevEnvPath === undefined) delete process.env.CODARA_ACCEL_PATH;
    else process.env.CODARA_ACCEL_PATH = prevEnvPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
