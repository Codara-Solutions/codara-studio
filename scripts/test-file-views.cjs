#!/usr/bin/env node
"use strict";

// The view each file was left with, kept after its tab closes (Settings,
// Editor, "Remember the view per file"): the store's cap and order, its keys
// (a file over SSH never shares a local file's record), what a saved list
// that anyone could edit keeps, that it holds the tab's whole record, the
// off switch, the mode a file opens in the first time, and the viewer
// preferences as the main process loads them.
//
//   node scripts/test-file-views.cjs
//
// tests/e2e/file-views-remembered.spec.ts runs it in the built app.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-file-views-"));
const HOME = path.join(OUT, "home");
fs.mkdirSync(HOME);
process.env.CODARA_HOME_DIR = HOME;

let bundles = 0;
async function load(entry) {
  bundles += 1;
  const outfile = path.join(OUT, `bundle-${bundles}.cjs`);
  await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    plugins: [
      {
        name: "stubs",
        setup(build) {
          build.onResolve({ filter: /^@shared\// }, (args) => ({
            path: path.join(ROOT, "src", "shared", `${args.path.slice("@shared/".length)}.ts`),
          }));
          build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `export const app = { getPath: () => ${JSON.stringify(HOME)}, isPackaged: false }; export const shell = {};`,
            loader: "js",
          }));
        },
      },
    ],
  });
  return require(outfile);
}

/** localStorage as far as the store uses it. */
function memoryStorage() {
  const items = new Map();
  return {
    items,
    writes: 0,
    getItem(key) {
      return items.has(key) ? items.get(key) : null;
    },
    setItem(key, value) {
      this.writes += 1;
      items.set(key, String(value));
    },
    removeItem(key) {
      items.delete(key);
    },
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

(async () => {
  const views = await load("src/renderer/src/tabs/fileViews.ts");
  const scroll = { top: 400, left: 0, height: 3000, width: 800 };

  await test("a file over SSH and a local file at the same path keep their own records", () => {
    assert.notEqual(views.fileViewKey("ssh://box/home/me/notes.md"), views.fileViewKey("/home/me/notes.md"));
    assert.notEqual(views.fileViewKey("ssh://box/home/me/notes.md"), views.fileViewKey("ssh://other/home/me/notes.md"));
    let files = views.rememberFileView([], { path: "/home/me/notes.md", mode: "preview" });
    files = views.rememberFileView(files, { path: "ssh://box/home/me/notes.md", mode: "edit" });
    assert.equal(views.recallFileView(files, "/home/me/notes.md").mode, "preview");
    assert.equal(views.recallFileView(files, "ssh://box/home/me/notes.md").mode, "edit");
    assert.equal(views.recallFileView(files, "ssh://other/home/me/notes.md"), undefined);
  });

  await test("a file set again replaces its record and becomes the newest", () => {
    let files = views.rememberFileView([], { path: "/p/a.md", mode: "preview" });
    files = views.rememberFileView(files, { path: "/p/b.pdf", zoom: { zoom: 1.5, fitted: false } });
    files = views.rememberFileView(files, { path: "/p/a.md", mode: "edit" });
    assert.deepEqual(files.map((f) => f.path), ["/p/b.pdf", "/p/a.md"]);
    assert.deepEqual(views.recallFileView(files, "/p/a.md"), { path: "/p/a.md", mode: "edit" });
    assert.equal(views.rememberFileView(files, { path: "/p/a.md", mode: "edit" }), files, "the same record: no change");
  });

  await test("past the cap, the file set longest ago is dropped", () => {
    let files = [];
    for (let i = 0; i < views.MAX_FILE_VIEWS + 3; i += 1) {
      files = views.rememberFileView(files, { path: `/p/${i}.md`, mode: "preview" });
    }
    assert.equal(files.length, views.MAX_FILE_VIEWS);
    assert.equal(views.recallFileView(files, "/p/0.md"), undefined);
    assert.equal(views.recallFileView(files, "/p/2.md"), undefined);
    assert.ok(views.recallFileView(files, "/p/3.md"));
    // Setting an old one again keeps it past the next drop.
    files = views.rememberFileView(files, { path: "/p/3.md", mode: "edit" });
    files = views.rememberFileView(files, { path: "/p/new.md", mode: "edit" });
    assert.ok(views.recallFileView(files, "/p/3.md"));
    assert.equal(views.recallFileView(files, "/p/4.md"), undefined);
  });

  await test("a record that sets nothing removes the file's", () => {
    const files = views.rememberFileView([], { path: "/p/a.md", mode: "preview" });
    assert.deepEqual(views.rememberFileView(files, { path: "/p/a.md" }), []);
    assert.equal(views.rememberFileView([], { path: "/p/a.md" }).length, 0);
  });

  await test("the whole record is kept as the tab keeps it, and nothing else", () => {
    const whole = {
      path: "/p/sheet.xlsx",
      mode: "preview",
      zoom: { zoom: 1.25, fitted: false },
      scroll: { preview: scroll },
      freezeTopRow: true,
    };
    const files = views.rememberFileView([], { ...whole, text: "the file's contents", extra: 1 });
    assert.deepEqual(views.recallFileView(files, "/p/sheet.xlsx"), whole);
    assert.ok(!JSON.stringify(files).includes("contents"), "no file contents in the store");
  });

  await test("an HTML page's Phone, tablet and desktop is remembered with its record, through a saved list", () => {
    const page = { path: "/p/page.html", mode: "preview", responsive: true };
    const files = views.rememberFileView([], page);
    assert.deepEqual(views.recallFileView(files, "/p/page.html"), page);
    const saved = views.sanitizeFileViews(JSON.parse(JSON.stringify({ files })));
    assert.deepEqual(views.recallFileView(saved, "/p/page.html"), page);
    assert.deepEqual(views.rememberFileView([], { path: "/p/page.html", responsive: "yes" }), []);
  });

  await test("a saved list keeps only well-formed records, one per file, at most the cap", () => {
    assert.deepEqual(views.sanitizeFileViews(null), []);
    assert.deepEqual(views.sanitizeFileViews({ files: "x" }), []);
    const kept = views.sanitizeFileViews({
      files: [
        { path: "/p/a.md", mode: "preview" },
        { mode: "preview" },
        "nonsense",
        { path: "/p/b.md", mode: "sideways" },
        { path: "/p/c.png", zoom: { zoom: -2, fitted: false }, scroll: { preview: scroll } },
        { path: "/p/a.md", mode: "edit" },
      ],
    });
    assert.deepEqual(kept, [
      { path: "/p/c.png", scroll: { preview: scroll } },
      { path: "/p/a.md", mode: "edit" },
    ]);
    const many = Array.from({ length: views.MAX_FILE_VIEWS + 10 }, (_, i) => ({ path: `/p/${i}`, mode: "edit" }));
    const capped = views.sanitizeFileViews({ files: many });
    assert.equal(capped.length, views.MAX_FILE_VIEWS);
    assert.equal(capped[0].path, "/p/10");
  });

  await test("the store reads and writes localStorage, and survives a broken one", () => {
    const storage = memoryStorage();
    const memory = views.createFileViewMemory(storage, () => true);
    memory.remember({ path: "/p/a.md", mode: "preview", zoom: { zoom: 1.2, fitted: false } });
    const saved = JSON.parse(storage.getItem(views.FILE_VIEWS_STORAGE_KEY));
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.files, [{ path: "/p/a.md", mode: "preview", zoom: { zoom: 1.2, fitted: false } }]);
    const again = views.createFileViewMemory(storage, () => true);
    assert.equal(again.recall("/p/a.md").mode, "preview", "a new memory (a restart) reads it back");
    const writes = storage.writes;
    again.remember({ path: "/p/a.md", mode: "preview", zoom: { zoom: 1.2, fitted: false } });
    assert.equal(storage.writes, writes, "an unchanged record is not written again");

    storage.setItem(views.FILE_VIEWS_STORAGE_KEY, "{not json");
    assert.equal(again.recall("/p/a.md"), undefined);
    again.remember({ path: "/p/b.md", mode: "edit" });
    assert.equal(again.recall("/p/b.md").mode, "edit");

    const full = { ...memoryStorage(), setItem() { throw new Error("QuotaExceededError"); } };
    assert.doesNotThrow(() => views.createFileViewMemory(full, () => true).remember({ path: "/p/a.md", mode: "edit" }));
  });

  await test("off, nothing is recalled or remembered, and forget drops what was kept", () => {
    const storage = memoryStorage();
    let on = true;
    const memory = views.createFileViewMemory(storage, () => on);
    memory.remember({ path: "/p/a.md", mode: "preview" });
    on = false;
    assert.equal(memory.recall("/p/a.md"), undefined, "off opens fresh");
    memory.remember({ path: "/p/b.md", mode: "preview" });
    on = true;
    assert.equal(memory.recall("/p/b.md"), undefined, "nothing was kept while off");
    assert.equal(memory.recall("/p/a.md").mode, "preview");
    memory.forget();
    assert.equal(storage.getItem(views.FILE_VIEWS_STORAGE_KEY), null);
    assert.equal(memory.recall("/p/a.md"), undefined);
  });

  await test("a tab that closes, or a preview tab taken over for another file, hands its view to the store", () => {
    const view = { path: "/p/guide.md", mode: "preview", zoom: { zoom: 1.25, fitted: false } };
    const guide = { id: "e1", kind: "editor", title: "guide.md", path: "/p/guide.md", dirty: false, view };
    const fresh = { id: "e2", kind: "editor", title: "a.md", path: "/p/a.md", dirty: false };
    const stale = { id: "e3", kind: "editor", title: "b.md", path: "/p/b.md", dirty: false, view: { path: "/p/old.md", mode: "edit" } };
    const shell = { id: "t1", kind: "terminal", title: "shell" };
    const before = [guide, fresh, stale, shell];
    assert.deepEqual(views.viewsLeaving(before, [fresh, shell]), [view], "closed: its view, never another file's");
    assert.deepEqual(views.viewsLeaving(before, before), [], "nothing closed, nothing handed over");
    assert.deepEqual(views.viewsLeaving(before, [{ ...guide, view: { path: "/p/guide.md", mode: "edit" } }]), [], "the same tab for the same file stays");
    const takenOver = { id: "e1", kind: "editor", title: "next.md", path: "/p/next.md", dirty: false };
    assert.deepEqual(views.viewsLeaving([guide], [takenOver]), [view], "taken over for another file");

    const storage = memoryStorage();
    const memory = views.createFileViewMemory(storage, () => true);
    for (const left of views.viewsLeaving(before, [])) memory.remember(left);
    assert.deepEqual(memory.recall("/p/guide.md"), view, "reopened as it was left, with no change sent on close");
  });

  await test("the first open: Automatic is Markdown in Edit and HTML or SVG in Preview, as before", () => {
    assert.equal(views.firstOpenMode("markdown", "auto"), "edit");
    assert.equal(views.firstOpenMode("markup", "auto"), "preview");
    assert.equal(views.firstOpenMode("markdown", "preview"), "preview");
    assert.equal(views.firstOpenMode("markup", "edit"), "edit");
    assert.equal(views.firstOpenMode("csv", "edit"), "preview", "a CSV opens in its table either way");
    assert.equal(views.firstOpenMode("other", "preview"), "edit", "code is not touched");
  });

  await test("the preferences: remembering is on and the open mode Automatic unless chosen", async () => {
    const PREFS = path.join(HOME, "spark-preferences.json");
    const store = () => load("src/main/preferences-store.ts");
    let prefs = await (await store()).loadPreferences();
    assert.equal(prefs.rememberFileViews, true);
    assert.equal(prefs.markupOpenMode, "auto");
    assert.equal(prefs.markdownStyle, "handbook");
    assert.equal(prefs.readerBackground, "paper");
    fs.writeFileSync(PREFS, JSON.stringify({ rememberFileViews: "no", markupOpenMode: "sideways", markdownStyle: "invalid", readerBackground: "invalid" }));
    prefs = await (await store()).loadPreferences();
    assert.equal(prefs.rememberFileViews, true);
    assert.equal(prefs.markupOpenMode, "auto");
    assert.equal(prefs.markdownStyle, "handbook");
    assert.equal(prefs.readerBackground, "paper");
    fs.writeFileSync(PREFS, JSON.stringify({ rememberFileViews: false, markupOpenMode: "preview", markdownStyle: "reader" }));
    prefs = await (await store()).loadPreferences();
    assert.equal(prefs.rememberFileViews, false);
    assert.equal(prefs.markupOpenMode, "preview");
    assert.equal(prefs.markdownStyle, "reader");
    await (await store()).setPreference("markdownStyle", "technical");
    assert.equal((await (await store()).loadPreferences()).markdownStyle, "technical");
    for (const background of ["paper", "charcoal", "theme"]) {
      await (await store()).setPreference("readerBackground", background);
      assert.equal((await (await store()).loadPreferences()).readerBackground, background);
    }
  });

  console.log(`\n${passed} passed`);
})()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(OUT, { recursive: true, force: true }));
