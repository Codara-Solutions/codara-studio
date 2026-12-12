// The view a person sets in a file tab (mode, zoom, scroll) rides on the tab
// record: how a save merges into it, and what survives a saved layout that
// anyone could have edited.
//
//   node scripts/test-editor-view.cjs
//
// The module is pure, so it runs here as bundled TypeScript. That the view
// comes back after a workspace switch is tests/e2e/viewer-state-switch.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TABS = path.join(ROOT, "src", "renderer", "src", "tabs");

async function load() {
  const out = await esbuild.build({
    entryPoints: [path.join(TABS, "editorView.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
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
  console.log(`ok - ${name}`);
}

(async () => {
  const view = await load();
  const scroll = { top: 400, left: 0, height: 3000, width: 800 };

  await test("a save starts a record for the file and merges into it after", () => {
    const first = view.mergeEditorView(undefined, "/p/a.md", { mode: "preview" });
    assert.deepEqual(first, { path: "/p/a.md", mode: "preview" });
    const second = view.mergeEditorView(first, "/p/a.md", { zoom: { zoom: 1.3, fitted: false } });
    assert.deepEqual(second, { path: "/p/a.md", mode: "preview", zoom: { zoom: 1.3, fitted: false } });
    const third = view.mergeEditorView(second, "/p/a.md", { scroll: { preview: scroll } });
    const fourth = view.mergeEditorView(third, "/p/a.md", { scroll: { edit: { ...scroll, top: 10 } } });
    assert.deepEqual(fourth.scroll, { preview: scroll, edit: { ...scroll, top: 10 } }, "each surface keeps its own scroll");
  });

  await test("a save that changes nothing keeps the same record, so the tab list does not re-render", () => {
    const record = { path: "/p/a.md", mode: "preview", zoom: { zoom: 2, fitted: false }, scroll: { preview: scroll } };
    assert.equal(view.mergeEditorView(record, "/p/a.md", { mode: "preview" }), record);
    assert.equal(view.mergeEditorView(record, "/p/a.md", { zoom: { zoom: 2, fitted: false } }), record);
    assert.equal(view.mergeEditorView(record, "/p/a.md", { scroll: { preview: { ...scroll } } }), record);
    assert.notEqual(view.mergeEditorView(record, "/p/a.md", { scroll: { preview: { ...scroll, top: 401 } } }), record);
  });

  await test("the code editor's text size rides beside the preview's zoom, and a bad one is dropped", () => {
    const record = view.mergeEditorView({ path: "/p/a.md", zoom: { zoom: 2, fitted: false } }, "/p/a.md", { editorZoom: 1.25 });
    assert.deepEqual(record, { path: "/p/a.md", zoom: { zoom: 2, fitted: false }, editorZoom: 1.25 });
    assert.equal(view.mergeEditorView(record, "/p/a.md", { editorZoom: 1.25 }), record);
    assert.equal(view.mergeEditorView(record, "/p/a.md", { mode: "edit" }).editorZoom, 1.25);
    assert.deepEqual(view.sanitizeEditorView({ path: "/p/a.ts", editorZoom: 1.5 }), { path: "/p/a.ts", editorZoom: 1.5 });
    for (const bad of [0, -1, "2", Infinity]) {
      assert.deepEqual(view.sanitizeEditorView({ path: "/p/a.ts", editorZoom: bad }), { path: "/p/a.ts" }, String(bad));
    }
  });

  await test("the Markdown outline is kept when on, can be turned off, and only true is read back", () => {
    const record = view.mergeEditorView({ path: "/p/a.md", mode: "preview" }, "/p/a.md", { outline: true });
    assert.deepEqual(record, { path: "/p/a.md", mode: "preview", outline: true });
    assert.equal(view.mergeEditorView(record, "/p/a.md", { outline: true }), record);
    assert.equal(view.mergeEditorView(record, "/p/a.md", { editorZoom: 1.5 }).outline, true);
    assert.deepEqual(view.mergeEditorView(record, "/p/a.md", { outline: false }), { path: "/p/a.md", mode: "preview" });
    assert.deepEqual(view.sanitizeEditorView({ path: "/p/a.md", outline: true }), { path: "/p/a.md", outline: true });
    for (const bad of [false, "true", 1, null]) {
      assert.deepEqual(view.sanitizeEditorView({ path: "/p/a.md", outline: bad }), { path: "/p/a.md" }, String(bad));
    }
  });

  await test("an HTML page's Phone, tablet and desktop is kept when on, can be turned off, and only true is read back", () => {
    const record = view.mergeEditorView({ path: "/p/a.html", mode: "preview" }, "/p/a.html", { responsive: true });
    assert.deepEqual(record, { path: "/p/a.html", mode: "preview", responsive: true });
    assert.equal(view.mergeEditorView(record, "/p/a.html", { responsive: true }), record);
    assert.equal(view.mergeEditorView(record, "/p/a.html", { zoom: { zoom: 1.1, fitted: false } }).responsive, true);
    assert.equal(view.mergeEditorView(record, "/p/a.html", { mode: "edit" }).responsive, true, "kept for the next Preview");
    assert.deepEqual(view.mergeEditorView(record, "/p/a.html", { responsive: false }), { path: "/p/a.html", mode: "preview" });
    assert.deepEqual(view.sanitizeEditorView({ path: "/p/a.html", responsive: true }), { path: "/p/a.html", responsive: true });
    for (const bad of [false, "true", 1, null, {}]) {
      assert.deepEqual(view.sanitizeEditorView({ path: "/p/a.html", responsive: bad }), { path: "/p/a.html" }, String(bad));
    }
  });

  await test("a record set for another file is not this file's (a reused preview tab)", () => {
    const record = { path: "/p/a.md", mode: "preview", zoom: { zoom: 2, fitted: false } };
    assert.equal(view.editorViewFor(record, "/p/b.md"), undefined);
    assert.equal(view.editorViewFor(record, "/p/a.md"), record);
    assert.deepEqual(view.mergeEditorView(record, "/p/b.md", { mode: "edit" }), { path: "/p/b.md", mode: "edit" });
  });

  await test("a saved record keeps only well-formed fields", () => {
    assert.equal(view.sanitizeEditorView(null), undefined);
    assert.equal(view.sanitizeEditorView({ mode: "preview" }), undefined, "no path, no record");
    assert.deepEqual(
      view.sanitizeEditorView({
        path: "/p/a.md",
        mode: "sideways",
        zoom: { zoom: -1, fitted: false },
        scroll: { preview: { top: "9", left: 0, height: 10, width: 10 }, edit: scroll },
      }),
      { path: "/p/a.md", scroll: { edit: scroll } },
    );
    const whole = { path: "/p/a.pdf", mode: "edit", zoom: { zoom: 1.5, fitted: false }, scroll: { preview: scroll } };
    assert.deepEqual(view.sanitizeEditorView(JSON.parse(JSON.stringify(whole))), whole);
    assert.deepEqual(
      view.sanitizeEditorView({ path: "/p/a.png", zoom: { zoom: Infinity, fitted: true } }),
      { path: "/p/a.png" },
    );
  });

  await test("Whole page rides on the zoom: kept, compared and sanitized with it", () => {
    const page = { path: "/p/a.pdf", zoom: { zoom: 0.54, fitted: true, page: true } };
    assert.deepEqual(view.sanitizeEditorView(JSON.parse(JSON.stringify(page))), page);
    assert.deepEqual(
      view.sanitizeEditorView({ path: "/p/a.pdf", zoom: { zoom: 0.54, fitted: true, page: "yes" } }),
      { path: "/p/a.pdf", zoom: { zoom: 0.54, fitted: true } },
    );
    assert.equal(view.mergeEditorView(page, "/p/a.pdf", { zoom: { zoom: 0.54, fitted: true, page: true } }), page);
    const width = view.mergeEditorView(page, "/p/a.pdf", { zoom: { zoom: 0.54, fitted: true } });
    assert.notEqual(width, page, "leaving Whole page for the width fit is a change");
    assert.deepEqual(width.zoom, { zoom: 0.54, fitted: true });
  });

  await test("a sheet's Freeze top row is kept with the record, off as well as on, and only as a boolean", () => {
    const record = { path: "/p/a.xlsx", zoom: { zoom: 1.1, fitted: false } };
    const frozen = view.mergeEditorView(record, "/p/a.xlsx", { freezeTopRow: true });
    assert.deepEqual(frozen, { ...record, freezeTopRow: true });
    assert.equal(view.mergeEditorView(frozen, "/p/a.xlsx", { freezeTopRow: true }), frozen, "no change, same record");
    assert.deepEqual(view.mergeEditorView(frozen, "/p/a.xlsx", { freezeTopRow: false }).freezeTopRow, false);
    assert.equal(view.mergeEditorView(frozen, "/p/a.xlsx", { zoom: { zoom: 1.2, fitted: false } }).freezeTopRow, true);
    assert.deepEqual(view.sanitizeEditorView(JSON.parse(JSON.stringify(frozen))), frozen);
    assert.deepEqual(view.sanitizeEditorView({ path: "/p/a.xlsx", freezeTopRow: "yes" }), { path: "/p/a.xlsx" });
  });

  await test("an image's background and a player's speed and loop merge into the record, each kept", () => {
    const first = view.mergeEditorView(undefined, "/p/a.png", { media: { background: "dark" } });
    assert.deepEqual(first, { path: "/p/a.png", media: { background: "dark" } });
    const zoomed = view.mergeEditorView(first, "/p/a.png", { zoom: { zoom: 2, fitted: false } });
    assert.deepEqual(zoomed.media, { background: "dark" }, "a zoom save keeps the background");
    assert.equal(view.mergeEditorView(zoomed, "/p/a.png", { media: { background: "dark" } }), zoomed);
    const clip = view.mergeEditorView(undefined, "/p/c.webm", { media: { speed: 1.5, loop: true } });
    const slower = view.mergeEditorView(clip, "/p/c.webm", { media: { speed: 0.5 } });
    assert.deepEqual(slower.media, { speed: 0.5, loop: true });
    assert.equal(view.mergeEditorView(slower, "/p/c.webm", { media: { speed: 0.5, loop: true } }), slower);
    assert.equal(view.mergeEditorView(slower, "/p/d.webm", { mode: "preview" }).media, undefined, "another file starts fresh");
  });

  await test("a saved media record keeps only a known background, a speed a player can play at, and a loop", () => {
    assert.deepEqual(
      view.sanitizeEditorView({ path: "/p/c.webm", media: { background: "light", speed: 2, loop: false } }),
      { path: "/p/c.webm", media: { background: "light", speed: 2, loop: false } },
    );
    assert.deepEqual(
      view.sanitizeEditorView({ path: "/p/c.webm", media: { background: "pink", speed: 0, loop: "yes" } }),
      { path: "/p/c.webm" },
    );
    assert.deepEqual(view.sanitizeEditorView({ path: "/p/c.webm", media: { speed: 99, loop: true } }), {
      path: "/p/c.webm",
      media: { loop: true },
    });
    assert.deepEqual(view.sanitizeEditorView({ path: "/p/c.webm", media: "fast" }), { path: "/p/c.webm" });
  });

  await test("a record holding every field survives a save that changes nothing and a reload", () => {
    const record = {
      path: "/p/a.md",
      mode: "preview",
      zoom: { zoom: 0.8, fitted: true, page: true },
      editorZoom: 1.25,
      outline: true,
      responsive: true,
      media: { background: "dark", speed: 1.5, loop: true },
      slides: { strip: true, slide: 3 },
      scroll: { preview: scroll },
      freezeTopRow: false,
    };
    assert.deepEqual(view.sanitizeEditorView(JSON.parse(JSON.stringify(record))), record);
    const same = {
      mode: "preview",
      zoom: { zoom: 0.8, fitted: true, page: true },
      editorZoom: 1.25,
      outline: true,
      responsive: true,
      media: { background: "dark", speed: 1.5, loop: true },
      slides: { strip: true, slide: 3 },
      scroll: { preview: { ...scroll } },
      freezeTopRow: false,
    };
    assert.equal(view.mergeEditorView(record, "/p/a.md", same), record);
    for (const [patch, field] of [
      [{ editorZoom: 1.5 }, "editorZoom"],
      [{ outline: false }, "outline"],
      [{ responsive: false }, "responsive"],
      [{ media: { loop: false } }, "media"],
      [{ freezeTopRow: true }, "freezeTopRow"],
      [{ slides: { strip: true, slide: 4 } }, "slides"],
      [{ zoom: { zoom: 0.8, fitted: true } }, "zoom"],
    ]) {
      assert.notEqual(view.mergeEditorView(record, "/p/a.md", patch), record, field);
    }
  });

  await test("the quit-time save takes every held view until it is released", () => {
    const flushed = [];
    const releaseA = view.holdEditorView(() => flushed.push("a"));
    const releaseB = view.holdEditorView(() => flushed.push("b"));
    view.flushHeldEditorViews();
    assert.deepEqual(flushed, ["a", "b"]);
    releaseA();
    view.flushHeldEditorViews();
    assert.deepEqual(flushed, ["a", "b", "b"]);
    releaseB();
    view.flushHeldEditorViews();
    assert.deepEqual(flushed, ["a", "b", "b"]);
  });

  console.log(`\n${passed} passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
