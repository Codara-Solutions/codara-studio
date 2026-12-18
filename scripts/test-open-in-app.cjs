// "Open in default app": the main-process check between a click and the
// system, and the row on the ten file types that have it. Every script and
// program type must come back refused with nothing opened, and so must a
// harmless name with an executable bit, a program's first bytes, or a link to
// a script. The click in the built app is tests/e2e/viewer-open-in-app.spec.ts.
//
//   node scripts/test-open-in-app.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src");

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        'export * from "./main/open-in-app";',
        'export * from "./shared/open-in-app";',
        'export { fileViewMenu } from "./renderer/src/components/viewer-bar/fileMenus";',
        'export { documentViewMenu } from "./renderer/src/components/viewer-bar/documentMenus";',
        'export { csvViewMenu, sheetViewMenu } from "./renderer/src/components/viewer-bar/dataMenus";',
        'export { imageViewMenu, playerViewMenu, boardViewMenu } from "./renderer/src/components/viewer-bar/mediaMenus";',
      ].join("\n"),
      resolveDir: SRC,
      loader: "ts",
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react/jsx-runtime"],
    loader: { ".css": "empty" },
    alias: { "@shared": path.join(SRC, "shared") },
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

const noop = () => {};
const ids = (rows) => rows.map((row) => row.id);
const POSIX = process.platform !== "win32";

async function main() {
  // The find router listens on window once a target registers.
  global.window = { addEventListener: noop, removeEventListener: noop };
  const M = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-open-in-app-"));
  const file = (name, body = "plain text\n", mode = 0o644) => {
    const at = path.join(dir, name);
    fs.writeFileSync(at, body);
    fs.chmodSync(at, mode);
    return at;
  };
  /** Runs the handler with a recording opener; returns the result and what reached the system. */
  const open = async (target, deps = {}) => {
    const opened = [];
    const result = await M.openInDefaultApp(target, {
      open: async (p) => {
        opened.push(p);
        return "";
      },
      ...deps,
    });
    return { result, opened };
  };
  const refused = async (target, reason, deps) => {
    const { result, opened } = await open(target, deps);
    assert.deepEqual(result, { ok: false, reason }, `${target} is refused as ${reason}`);
    assert.deepEqual(opened, [], `${target} never reaches the system`);
  };

  try {
    await test("each of the ten file types opens, and the system gets the file's own path", async () => {
      const names = ["notes.md", "main.ts", "report.pdf", "table.csv", "book.xlsx", "letter.docx", "deck.pptx", "photo.png", "clip.mp4", "tone.mp3"];
      for (const name of names) {
        // Office Open XML files are zips; the others need no particular start.
        const at = file(name, /\.(xlsx|docx|pptx)$/.test(name) ? Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]) : "content\n");
        const { result, opened } = await open(at);
        assert.deepEqual(result, { ok: true }, name);
        assert.deepEqual(opened, [fs.realpathSync(at)], name);
        assert.equal(M.openInAppAllowed(at), true, `${name} shows the row`);
      }
      // The type is read case-blind, as Windows and macOS read it.
      assert.equal(M.openInAppAllowed("/w/REPORT.PDF"), true);
    });

    await test("script and program types are refused before the disk is read, and the row is hidden for them", async () => {
      const types = [
        "bat", "cmd", "com", "exe", "msi", "msp", "scr", "pif", "lnk", "url", "reg", "hta", "cpl", "chm", "inf",
        "ps1", "psm1", "vbs", "vbe", "js", "jse", "mjs", "cjs", "jsx", "wsf", "wsh", "sct",
        "desktop", "app", "command", "tool", "terminal", "appimage", "run", "sh", "bash", "zsh", "fish",
        "jar", "py", "pyw", "rb", "pl", "php", "lua", "applescript", "scpt", "workflow", "dll",
        "html", "htm", "xhtml", "mht", "svg", "xml", "xsl",
        "docm", "dotm", "xlsm", "xltm", "pptm", "ppsm", "ppsx", "potm", "coraboard",
      ];
      for (const ext of types) {
        const at = file(`thing.${ext}`, "@echo off\n");
        assert.equal(M.openInAppAllowed(at), false, `.${ext} hides the row`);
        await refused(at, "type");
      }
      for (const name of ["Makefile", ".bashrc", "noext."]) await refused(file(name), "type");
    });

    await test("an allowed name on a file with an executable bit is refused (not on Windows, which has none)", async () => {
      if (!POSIX) return;
      const at = file("readme.txt", "just words\n", 0o755);
      await refused(at, "program");
      await refused(file("user-only.md", "# x\n", 0o744), "program");
      await refused(file("group-only.md", "# x\n", 0o654), "program");
      const { result } = await open(at, { platform: "win32" });
      assert.deepEqual(result, { ok: true });
    });

    await test("an allowed name whose first bytes are a script or a program is refused", async () => {
      await refused(file("tool.ts", "#!/usr/bin/env node\nconsole.log(1)\n"), "program");
      await refused(file("setup.pdf", Buffer.from([0x4d, 0x5a, 0x90, 0x00])), "program");
      await refused(file("linux.png", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1])), "program");
      await refused(file("mac.mp4", Buffer.from([0xcf, 0xfa, 0xed, 0xfe])), "program");
      await refused(file("fat.mp3", Buffer.from([0xca, 0xfe, 0xba, 0xbe])), "program");
      // An old binary Office file or RTF carries macros whatever its name, and
      // Office opens it by its content.
      const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
      await refused(file("old.xlsx", ole), "program");
      await refused(file("old.docx", ole), "program");
      await refused(file("old.csv", ole), "program");
      await refused(file("rich.docx", "{\\rtf1\\ansi x}"), "program");
      await refused(file("rich.csv", "{\\rtf1\\ansi x}"), "program");
      // Word reads any "{\rt" start as RTF, not only "{\rtf".
      await refused(file("loose.md", "{\\rt1 x}"), "program");
      // Excel reads a .csv or .tsv starting "ID" as SYLK, which can carry macros.
      await refused(file("sylk.csv", "ID;P\nC;X1;Y1;EEXEC(\"calc\")\n"), "program");
      await refused(file("sylk.tsv", "ID;P\n"), "program");
      await refused(file("header.csv", "ID,name\n1,a\n"), "program");
      // Elsewhere "ID" is just text, and lower case "id" is not SYLK.
      assert.deepEqual((await open(file("ids.txt", "ID;P\n"))).result, { ok: true });
      assert.deepEqual((await open(file("lower.csv", "id,name\n"))).result, { ok: true });
      // An Office Open XML name must hold a zip.
      for (const name of ["plain.xlsx", "plain.docx", "plain.pptx", "plain.dotx", "plain.potx", "plain.xltx"]) await refused(file(name, "a,b\n"), "program");
      assert.deepEqual((await open(file("real.xlsx", Buffer.from([0x50, 0x4b, 0x03, 0x04])))).result, { ok: true });
      // A file shorter than any signature, or empty, is fine.
      assert.deepEqual((await open(file("one.txt", "#"))).result, { ok: true });
      assert.deepEqual((await open(file("empty.txt", ""))).result, { ok: true });
    });

    await test("a link is judged by the file it reaches, and that file is what opens", async () => {
      if (!POSIX) return;
      const script = file("payload.sh", "echo hi\n");
      fs.symlinkSync(script, path.join(dir, "invoice.pdf"));
      await refused(path.join(dir, "invoice.pdf"), "type");
      const real = file("real.pdf", "%PDF-1.4\n");
      fs.symlinkSync(real, path.join(dir, "alias.pdf"));
      const { result, opened } = await open(path.join(dir, "alias.pdf"));
      assert.deepEqual(result, { ok: true });
      assert.deepEqual(opened, [fs.realpathSync(real)]);
      // A link whose target is a network path is refused like the path itself.
      const realpath = fs.promises.realpath;
      fs.promises.realpath = async () => "//server/share/report.pdf";
      try {
        await refused(path.join(dir, "alias.pdf"), "remote");
      } finally {
        fs.promises.realpath = realpath;
      }
      // A link with a script's name stays refused even when it reaches a PDF.
      fs.symlinkSync(real, path.join(dir, "start.bat"));
      await refused(path.join(dir, "start.bat"), "type");
    });

    await test("only an existing regular file opens: a folder, a missing file and a broken link do not", async () => {
      fs.mkdirSync(path.join(dir, "Bundle.pdf"));
      await refused(path.join(dir, "Bundle.pdf"), "missing");
      await refused(path.join(dir, "gone.pdf"), "missing");
      if (POSIX) {
        fs.symlinkSync(path.join(dir, "nowhere.pdf"), path.join(dir, "broken.pdf"));
        await refused(path.join(dir, "broken.pdf"), "missing");
      }
    });

    await test("remote, relative, network and odd paths never reach the system", async () => {
      await refused("ssh://box/home/me/report.pdf", "remote");
      await refused("report.pdf", "remote");
      await refused("\\\\server\\share\\report.pdf", "remote");
      await refused("//server/share/report.pdf", "remote");
      await refused("", "remote");
      await refused(42, "remote");
      await refused(null, "remote");
      await refused(`${dir}/a\0.pdf`, "remote");
      // Windows drops a trailing dot or space, and a colon names a hidden stream.
      assert.equal(M.openInAppAllowed("C:\\w\\run.bat."), false);
      assert.equal(M.openInAppAllowed("C:\\w\\run.bat "), false);
      assert.equal(M.openInAppAllowed("C:\\w\\run.exe:notes.txt"), false);
      assert.equal(M.openInAppAllowed("C:\\w\\notes.txt"), true);
    });

    await test("a path the app may not read is refused before anything is checked", async () => {
      const at = file("secret-place.pdf", "%PDF-1.4\n");
      await refused(at, "not-allowed", {
        gate: async () => {
          throw new Error("Path not allowed");
        },
      });
      const { result } = await open(at, { gate: async () => undefined });
      assert.deepEqual(result, { ok: true });
    });

    await test("the system's refusal comes back as a reason the bar can say", async () => {
      const at = file("odd.rst", "Title\n=====\n");
      const noApp = await M.openInDefaultApp(at, { open: async () => "Failed to open path" });
      assert.deepEqual(noApp, { ok: false, reason: "no-app" });
      const threw = await M.openInDefaultApp(at, {
        open: async () => {
          throw new Error("boom");
        },
      });
      assert.deepEqual(threw, { ok: false, reason: "failed" });
      assert.equal(M.openInAppNotice("no-app"), "No app for this file type");
      assert.equal(M.openInAppNotice("missing"), "File not found");
      assert.equal(M.openInAppNotice("type"), "Not opened: could run code");
      assert.equal(M.openInAppNotice("program"), "Not opened: could run code");
      assert.equal(M.openInAppNotice("failed"), "Couldn't open");
    });

    // The menus: the row sits between Copy path and the reveal row on every type that has it.
    const calls = [];
    const run = (name) => () => calls.push(name);
    const tab = (openInApp) => ({
      background: { value: "theme", set: noop },
      path: "/w/file", platform: "Linux x86_64", shown: true, fullscreen: false, toggleFullscreen: noop, boundsRef: { current: null },
      notice: null, say: noop, copyPath: noop, copyText: noop, openInApp, reveal: noop, find: noop,
    });
    const tail = (rows) => ids(rows).slice(-3);
    const WITH = ["copy-path", "open-in-app", "reveal"];

    const textMenu = (kind, openInApp, patch = {}) =>
      M.fileViewMenu({
        kind, preview: kind === "html", zoom: null, fullscreen: null, wrap: null, canShare: false, canCopySource: true, platform: "Linux x86_64", ...patch,
        run: { copySource: noop, copyRichText: noop, copyPath: noop, reveal: noop, openInBrowser: noop, find: noop, goToLine: noop, openInApp },
      });

    await test("the row: its words, and between Copy path and the reveal row on all ten types", async () => {
      const doc = M.documentViewMenu({
        zoom: null, fullscreen: false, platform: "Linux x86_64",
        run: { toggleFullscreen: noop, copyPath: noop, copy: noop, noText: noop, reveal: noop, find: noop, openInApp: run("open") },
      });
      const t = tab(run("open"));
      const sheet = { rows: 1, markdown: () => "", freezeTopRow: false, toggleFreezeTopRow: noop };
      const player = (video) => M.playerViewMenu({ video, tab: t, volume: { id: "volume", custom: null }, speed: { rate: 1, set: noop }, loop: { on: false, toggle: noop }, pip: null });
      const menus = {
        markdown: textMenu("markdown", run("open")),
        code: textMenu("code", run("open")),
        "pdf, word and slides": doc,
        csv: M.csvViewMenu({ table: false, csv: null, zoom: null, tab: t, wrap: null, toggleWrap: noop }),
        spreadsheet: M.sheetViewMenu({ zoom: null, tab: t, table: sheet }),
        image: M.imageViewMenu({ zoom: null, actualPixels: noop, background: "checker", setBackground: noop, copyImage: null, tab: t }),
        video: player(true),
        audio: player(false),
      };
      for (const [name, spec] of Object.entries(menus)) {
        assert.deepEqual(tail(spec.share), WITH, name);
        const row = spec.share.find((r) => r.id === "open-in-app");
        assert.equal(row.label, "Open in default app", name);
        calls.length = 0;
        row.onSelect();
        assert.deepEqual(calls, ["open"], name);
      }
    });

    await test("absent on HTML, on a board, on a remote file and where the tab does not offer it", async () => {
      assert.ok(!ids(textMenu("html", noop).share).includes("open-in-app"), "HTML");
      assert.ok(!ids(textMenu("code", noop, { remote: true }).share).includes("open-in-app"), "remote");
      const board = M.boardViewMenu({ zoom: null, tab: tab(noop), markdown: () => "" });
      assert.deepEqual(ids(board.share), ["copy-markdown", "copy-path", "reveal"], "board");
      const image = M.imageViewMenu({ zoom: null, actualPixels: noop, background: "checker", setBackground: noop, copyImage: null, tab: tab(null) });
      assert.deepEqual(ids(image.share), ["copy-image", "copy-path", "reveal"], "a tab that offers none");
    });

    await test("the tab offers the row only for a local file of an allowed type, and the handler is wired", async () => {
      const pane = fs.readFileSync(path.join(SRC, "renderer", "src", "components", "EditorPane.tsx"), "utf8");
      assert.match(pane, /const offerOpenInApp = !isRemotePath\(path\) && openInAppAllowed\(path\);/);
      assert.equal((pane.match(/openInApp: offerOpenInApp \? openInApp : (undefined|null)/g) ?? []).length, 3, "code, documents and the viewers' tab");
      const ipc = fs.readFileSync(path.join(SRC, "main", "ipc.ts"), "utf8");
      assert.match(ipc, /handle\("fs:openInDefaultApp", async \(_e, path: unknown\): Promise<OpenInAppResult> => \{\s*const \{ openInDefaultApp \} = await import\("\.\/open-in-app"\);\s*return openInDefaultApp\(path, \{ open: \(target\) => shell\.openPath\(target\), gate: assertAllowedReadPathResolved \}\)/);
      // The only shell.openPath on a file goes through the check; the other is reveal's folder.
      assert.equal((ipc.match(/shell\.openPath\(/g) ?? []).length, 2);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
