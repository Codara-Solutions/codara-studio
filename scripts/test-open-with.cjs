#!/usr/bin/env node
// Opening files in Studio from Finder and Explorer (src/main/open-with.ts).
//
//   node scripts/test-open-with.cjs
//
// Guards:
//   * The registered file types, package.json's mac.fileAssociations, the
//     Windows uninstaller and the preview classifier all name the same set.
//   * Launch arguments yield only files, never Chromium switches or the dev
//     app directory, and a launch that retries the lock hands them over once.
//   * A Windows launch leaves the opened file's folder before it can run a
//     program planted there.
//   * A handed-over file becomes readable through the fs sandbox, its
//     siblings do not; what no tab can show is refused with a reason.
//   * The Explorer entries never replace a type's default app, and the Finder
//     Quick Action is a valid plist that relaunches this build.
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const FAKE_EXEC = "/Apps/Codara Studio/Electron";
const FAKE_APP = path.join(ROOT);

function electronStub() {
  return {
    name: "electron-stub",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: `
          export const app = {
            get isPackaged() { return globalThis.__packaged === true; },
            getAppPath: () => ${JSON.stringify(FAKE_APP)},
            getPath: (name) => ${JSON.stringify(os.tmpdir())} + "/codara-open-with-" + name,
            getName: () => "Codara Studio",
          };
        `,
        loader: "js",
      }));
    },
  };
}

async function bundle(contents, name) {
  const outfile = path.join(ROOT, "node_modules", ".codara-open-with-test", `${name}.cjs`);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild.build({
    stdin: { contents, resolveDir: ROOT, loader: "ts" },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    packages: "external",
    plugins: [electronStub()],
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  return require(outfile);
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

async function main() {
  process.env.CODARA_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "codara-open-with-home-"));
  Object.defineProperty(process, "execPath", { value: FAKE_EXEC });

  const mod = await bundle(
    `export * from "./src/main/open-with";
     export { grantResolvedFile, isAllowedReadPath } from "./src/main/fs-sandbox";
     export { windowsRegExe } from "./src/main/path-reconstruction";
     export { OPEN_WITH_TYPES, OPEN_WITH_FLAG } from "./src/shared/open-with";`,
    "open-with",
  );
  const { PREVIEW_EXTENSIONS, previewKindForPath } = await bundle(
    `export { PREVIEW_EXTENSIONS, previewKindForPath } from "./src/shared/preview-kind";`,
    "preview-kind",
  );
  const { isCsvPath } = await bundle(
    `export { isCsvPath } from "./src/renderer/src/components/file-preview/csv";`,
    "csv",
  );

  const exts = mod.OPEN_WITH_TYPES.map((t) => t.ext);
  const extSet = new Set(exts);
  const MARKDOWN_OR_NOTEBOOK = /\.(md|markdown|mdown|mkd|mkdn|ipynb)$/i;

  console.log("registered types:");

  await test("no duplicate extensions", () => {
    assert.equal(extSet.size, exts.length);
  });

  await test("every registered type has a rendered view", () => {
    for (const ext of exts) {
      const file = `/w/f.${ext}`;
      assert.ok(
        previewKindForPath(file) !== null || isCsvPath(file) || MARKDOWN_OR_NOTEBOOK.test(file),
        `.${ext} is registered but has no preview`,
      );
    }
  });

  await test("every previewable extension is registered", () => {
    for (const ext of Object.values(PREVIEW_EXTENSIONS).flat()) {
      assert.ok(extSet.has(ext), `.${ext} previews but is not registered`);
    }
    for (const ext of ["csv", "tsv", "psv", "md", "markdown", "mdown", "mkd", "mkdn", "ipynb"]) {
      assert.ok(extSet.has(ext), `.${ext} previews but is not registered`);
    }
  });

  await test("package.json mac.fileAssociations matches and never claims the default", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    const assoc = pkg.build.mac.fileAssociations;
    const listed = assoc.flatMap((a) => (Array.isArray(a.ext) ? a.ext : [a.ext]));
    assert.deepEqual([...listed].sort(), [...exts].sort());
    for (const a of assoc) {
      assert.equal(a.rank, "Alternate", `${a.name} must not become the default app`);
      assert.equal(a.role, "Viewer");
    }
    assert.equal(pkg.build.fileAssociations, undefined, "top-level associations would also reach NSIS");
    assert.equal(pkg.build.win.fileAssociations, undefined, "NSIS associations rewrite each type's default");
  });

  await test("the Windows uninstaller removes every registered verb", () => {
    const nsh = fs.readFileSync(path.join(ROOT, "build/installer.nsh"), "utf8");
    assert.match(nsh, /\$\{ifNot\} \$\{isUpdated\}/, "updates must keep the entries");
    assert.ok(nsh.includes('DeleteRegKey HKCU "Software\\Classes\\SystemFileAssociations\\.${EXT}\\shell\\CodaraStudio.Open"'));
    assert.ok(nsh.includes('DeleteRegValue HKCU "Software\\Classes\\.${EXT}\\OpenWithProgids" "CodaraStudio.Preview"'));
    const removed = [...nsh.matchAll(/!insertmacro removeOpenWith "(\w+)"/g)].map((m) => m[1]);
    // coraboard: registered by versions with the whiteboard.
    assert.deepEqual(removed.sort(), [...exts, "coraboard"].sort());
  });

  console.log("launch arguments:");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-open-with-files-"));
  const report = path.join(dir, "report.pdf");
  const notes = path.join(dir, "my notes.md");
  const sibling = path.join(dir, "secret.txt");
  for (const f of [report, notes, sibling]) fs.writeFileSync(f, "%PDF-1.4\n");

  await test("keeps files, drops switches, links and the dev app folder", () => {
    const files = ["report.pdf", notes];
    const switches = ["--allow-file-access-from-files", "codara://tab/1"];
    const expected = [report, notes];
    assert.deepEqual(mod.openPathsFromArgv([FAKE_EXEC, FAKE_APP, mod.OPEN_WITH_FLAG, ...switches, ...files], dir, false), expected);
    assert.deepEqual(mod.openPathsFromArgv([FAKE_EXEC, "--inspect=0", ".", ...files], dir, false), expected);
    assert.deepEqual(mod.openPathsFromArgv([FAKE_EXEC, mod.OPEN_WITH_FLAG, ...files], dir, true), expected);
    assert.deepEqual(mod.openPathsFromArgv([FAKE_EXEC, ...switches, ...files], dir, true), expected);
  });

  await test("a packaged Windows launch leaves the opened file's folder, and nothing else does", () => {
    const exe = "C:\\Apps\\Codara Studio\\Codara Studio.exe";
    const downloads = "C:\\Users\\me\\Downloads";
    const argv = [exe, mod.OPEN_WITH_FLAG, "report.pdf", "D:\\a.md", "codara://tab/1"];
    const moves = [];
    const deps = { packaged: true, platform: "win32", execPath: exe, chdir: (to) => moves.push(to) };
    assert.deepEqual(mod.leaveLaunchFolder(argv, downloads, deps), [
      exe, mod.OPEN_WITH_FLAG, `${downloads}\\report.pdf`, "D:\\a.md", "codara://tab/1",
    ]);
    assert.deepEqual(moves, ["C:\\Apps\\Codara Studio"]);
    for (const other of [{ packaged: false }, { platform: "darwin" }, { platform: "linux" }]) {
      assert.deepEqual(mod.leaveLaunchFolder([exe, "."], downloads, { ...deps, ...other }), [exe, "."]);
    }
    assert.equal(moves.length, 1);

    // The files resolve against the old folder, and no child starts before the move.
    const index = fs.readFileSync(path.join(ROOT, "src/main/index.ts"), "utf8");
    const at = (text) => {
      const found = index.indexOf(text);
      assert.notEqual(found, -1, text);
      return found;
    };
    const move = at("process.argv = leaveLaunchFolder(process.argv, process.cwd(), {");
    assert.ok(at("const launchOpenPaths = openPathsFromArgv(") < move);
    assert.ok(move < at("app.requestSingleInstanceLock("));
  });

  await test("reg.exe runs by its full path", () => {
    assert.equal(mod.windowsRegExe({ SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\reg.exe");
    assert.equal(mod.windowsRegExe({}), "C:\\Windows\\System32\\reg.exe");
    for (const file of ["open-with.ts", "path-reconstruction.ts"]) {
      const source = fs.readFileSync(path.join(ROOT, "src/main", file), "utf8");
      assert.doesNotMatch(source, /(?:spawn|execFileAsync)\(\s*"reg/, `${file} runs a bare reg.exe`);
    }
  });

  await test("a bare launch opens nothing", () => {
    assert.deepEqual(mod.openPathsFromArgv([FAKE_EXEC], dir, true), []);
    assert.deepEqual(mod.openPathsFromArgv([FAKE_EXEC, "--updated"], dir, true), []);
    assert.deepEqual(mod.openPathsFromArgv([FAKE_EXEC, "out/main/index.js"], dir, false), []);
  });

  await test("lock data accepts only absolute string paths", () => {
    assert.deepEqual(mod.openPathsFromLockData(undefined), []);
    assert.deepEqual(mod.openPathsFromLockData({ codaraHandoff: "x" }), []);
    assert.deepEqual(mod.openPathsFromLockData({ openPaths: [report, "rel.md", 4] }), [report]);
  });

  const deps = {
    home: os.homedir,
    codaraHome: () => process.env.CODARA_HOME_DIR,
    grantResolvedFile: mod.grantResolvedFile,
  };

  await test("queued files are taken once, in order, and become readable alone", async () => {
    assert.equal(mod.isAllowedReadPath(report), false);
    mod.queueOpenPaths([report, report]);
    mod.queueOpenPaths([]);
    mod.queueOpenPaths([notes]);
    assert.equal(mod.isAllowedReadPath(report), false, "nothing is readable before a renderer takes it");
    assert.deepEqual(await mod.takeOpenPaths(deps), { files: [report, notes], refused: [] });
    assert.deepEqual(await mod.takeOpenPaths(deps), { files: [], refused: [] });
    assert.equal(mod.isAllowedReadPath(report), true);
    assert.equal(mod.isAllowedReadPath(sibling), false, "a sibling must stay sealed");
    assert.equal(mod.isAllowedReadPath(dir), false, "the folder must stay sealed");
  });

  await test("a launch that retries the lock hands its files over once", async () => {
    mod.queueOpenPaths([report], "launch-1");
    assert.deepEqual((await mod.takeOpenPaths(deps)).files, [report]);
    mod.queueOpenPaths([report], "launch-1");
    assert.deepEqual((await mod.takeOpenPaths(deps)).files, []);
    mod.queueOpenPaths([report], "launch-2");
    assert.deepEqual((await mod.takeOpenPaths(deps)).files, [report]);
  });

  await test("a launch that lost the lock waits for files that come as events, and forwards them", async () => {
    // Finder's two files arrive one event apart, after the lock was lost.
    let step = 0;
    const late = await mod.takeLateOpenPaths(1_500, async () => {
      step += 1;
      if (step === 3) mod.queueOpenPaths([report]);
      if (step === 4) mod.queueOpenPaths([notes]);
    });
    assert.deepEqual(late, [report, notes]);
    assert.ok(step < 15, "it stops once the files are in");
    assert.deepEqual((await mod.takeOpenPaths(deps)).files, [], "the dying process keeps none");

    const sent = [];
    const holder = (answer) => ({
      requestLock: (data) => {
        sent.push(data);
        return false;
      },
      readAnswer: (nonce) => (nonce === sent.at(-1).codaraHandoff ? answer : null),
      sleep: async () => {},
    });
    assert.equal(await mod.forwardOpenPaths(late, holder("focused")), false);
    assert.equal(await mod.forwardOpenPaths(late, holder("focused")), false);
    assert.deepEqual(sent.map((data) => mod.openPathsFromLockData(data)), [late, late]);
    assert.notEqual(sent[0].codaraHandoff, sent[1].codaraHandoff, "the holder ignores a nonce it has seen");
    assert.match(sent[0].codaraHandoff, /^[0-9a-f-]{36}$/);
  });

  await test("a launch without files gives up waiting and forwards nothing", async () => {
    let waited = 0;
    assert.deepEqual(await mod.takeLateOpenPaths(1_500, async (ms) => { waited += ms; }), []);
    assert.equal(waited, 1_500);
    assert.deepEqual(await mod.takeLateOpenPaths(0, async () => assert.fail("must not wait")), []);
    assert.equal(await mod.forwardOpenPaths([], { requestLock: () => assert.fail("must not ask"), readAnswer: () => null }), false);
  });

  await test("relaunch keeps files received during takeover or failed boot, without repeating arguments", () => {
    mod.queueOpenPaths([notes, report, "--some-flag"]);
    assert.deepEqual(mod.relaunchWithPendingPaths(["--existing"], [report]), ["--existing", report, notes]);
    assert.deepEqual(mod.relaunchWithPendingPaths([]), []);
    mod.queueOpenPaths([report, notes]);
    assert.deepEqual(mod.relaunchWithPendingPaths([report, "--relaunch"]), [report, "--relaunch", notes]);
  });

  await test("files outlive a holder that quits while they are forwarded", async () => {
    let asked = 0;
    let forwardedNonce, waitedFor;
    const tookOver = await mod.forwardOpenPaths([report], {
      requestLock: ({ codaraHandoff }) => {
        forwardedNonce = codaraHandoff;
        return ++asked === 3;
      },
      waitForHolderExit: async (nonce) => {
        assert.equal(asked, 3);
        waitedFor = nonce;
      },
      readAnswer: () => "quitting",
      sleep: async () => {},
    });
    assert.equal(tookOver, true);
    assert.ok(waitedFor);
    assert.equal(waitedFor, forwardedNonce);
    assert.equal(asked, 3);
  });

  await test("missing, mislabelled and private files are refused, folders ignored", async () => {
    const fakePng = path.join(dir, "notes.png");
    fs.writeFileSync(fakePng, "plain text");
    const secret = path.join(process.env.CODARA_HOME_DIR, "auth.json");
    fs.writeFileSync(secret, "{}");
    mod.queueOpenPaths([path.join(dir, "missing.csv"), dir, fakePng, secret, notes]);
    const { files, refused } = await mod.takeOpenPaths(deps);
    assert.deepEqual(files, [notes]);
    assert.deepEqual(refused.map((r) => r.name), ["missing.csv", "notes.png", "auth.json"]);
    assert.ok(refused.every((r) => r.message.length > 0));
    assert.equal(mod.isAllowedReadPath(secret), false);
  });

  console.log("Explorer entries:");

  await test("dev command relaunches the app directory, packaged does not", () => {
    globalThis.__packaged = false;
    assert.equal(mod.explorerCommand(), `"${FAKE_EXEC}" "${FAKE_APP}" ${mod.OPEN_WITH_FLAG} "%1"`);
    globalThis.__packaged = true;
    assert.equal(mod.explorerCommand(), `"${FAKE_EXEC}" ${mod.OPEN_WITH_FLAG} "%1"`);
  });

  await test("the stamp follows the command and is written with the entries", () => {
    const stamp = mod.explorerStamp("a");
    assert.match(stamp, /^[0-9a-f]{64}$/);
    assert.notEqual(stamp, mod.explorerStamp("b"));
    assert.ok(mod.explorerRegFile("a").includes(`"CodaraEntries"="${stamp}"`));
  });

  await test(".reg file adds a verb per type and never sets a default app", () => {
    const reg = mod.explorerRegFile(`"C:\\Program Files\\Codara Studio\\Codara Studio.exe" --codara-open "%1"`);
    assert.ok(reg.startsWith("Windows Registry Editor Version 5.00\r\n"));
    assert.ok(reg.includes(`@="\\"C:\\\\Program Files\\\\Codara Studio\\\\Codara Studio.exe\\" --codara-open \\"%1\\""`));
    for (const ext of exts) {
      assert.ok(reg.includes(`[HKEY_CURRENT_USER\\Software\\Classes\\SystemFileAssociations\\.${ext}\\shell\\CodaraStudio.Open]`));
      assert.ok(reg.includes(`[HKEY_CURRENT_USER\\Software\\Classes\\.${ext}\\OpenWithProgids]`));
      assert.ok(
        !reg.includes(`[HKEY_CURRENT_USER\\Software\\Classes\\.${ext}]`),
        `.${ext}'s own key holds its default app and must not be written`,
      );
    }
  });

  console.log("Finder Quick Action:");

  await test("dev script relaunches this build in the background, packaged uses LaunchServices", () => {
    globalThis.__packaged = false;
    assert.equal(
      mod.quickActionScript(),
      `'${FAKE_EXEC}' '${FAKE_APP}' '${mod.OPEN_WITH_FLAG}' "$@" >/dev/null 2>&1 &`,
    );
    globalThis.__packaged = true;
    assert.equal(mod.quickActionScript(), `open -b com.codara.app "$@"`);
  });

  await test("plists are well formed and list every type", () => {
    const info = mod.quickActionInfoPlist();
    for (const { uti } of mod.OPEN_WITH_TYPES) assert.ok(info.includes(`<string>${uti}</string>`));
    const doc = mod.quickActionDocument(`a & b < c`);
    assert.ok(doc.includes("<string>a &amp; b &lt; c</string>"));
    if (process.platform !== "darwin") return;
    for (const [name, body] of [["Info.plist", info], ["document.wflow", doc]]) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, body);
      execFileSync("plutil", ["-lint", file], { stdio: "pipe" });
    }
  });

  await test("dev Open With app claims every type without becoming the default", () => {
    const [docType] = mod.devOpenWithDocumentTypes();
    assert.deepEqual(docType.CFBundleTypeExtensions, exts);
    assert.equal(docType.LSHandlerRank, "Alternate");
    assert.equal(docType.CFBundleTypeRole, "Viewer");
  });

  await test("dev Open With applet compiles even for a path with quotes and backslashes", () => {
    const source = mod.devOpenWithAppleScript(`'/odd "dir"\\x/Electron' '--codara-open'`);
    assert.match(source, /on open theFiles/);
    assert.match(source, /quoted form of POSIX path of f/);
    if (process.platform !== "darwin") return;
    const script = path.join(dir, "probe.applescript");
    fs.writeFileSync(script, source);
    execFileSync("osacompile", ["-o", path.join(dir, "probe.scpt"), script], { stdio: "pipe" });
  });

  console.log("who installs:");

  await test("installed apps and opted-in dev runs only, never a test or private instance", () => {
    assert.equal(mod.mayInstallOpenWith(true, {}), true);
    assert.equal(mod.mayInstallOpenWith(false, {}), false);
    assert.equal(mod.mayInstallOpenWith(false, { CODARA_DEV_OPEN_WITH: "1" }), true);
    for (const env of [{ SPARK_E2E_BACKGROUND: "0" }, { SPARK_USER_DATA_DIR: "/tmp/x" }]) {
      assert.equal(mod.mayInstallOpenWith(true, { ...env, CODARA_DEV_OPEN_WITH: "1" }), false);
    }
  });

  await (async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "codara-open-with-fakehome-"));
    const realHome = process.env.HOME;
    process.env.HOME = home;
    delete process.env.CODARA_DEV_OPEN_WITH;
    globalThis.__packaged = false;
    try {
      await mod.installOpenWithIntegration();
      assert.deepEqual(fs.readdirSync(home), [], "a plain dev run must not install Finder or Explorer entries");
    } finally {
      process.env.HOME = realHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
    passed += 1;
    console.log("  PASS a dev run installs nothing without CODARA_DEV_OPEN_WITH=1");
  })();

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`PASS ${passed} open-with checks`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
