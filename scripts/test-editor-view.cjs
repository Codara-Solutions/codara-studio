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
