// The viewer bar's View menu: the one section order every menu follows,
// where a sub-menu opens (beside the menu, or under its row in a narrow
// pane), the rows each file type gets, and Find reaching the document inside
// a pane.
//
//   node scripts/test-viewer-menu.cjs
//
// These parts are pure, so they run here as bundled TypeScript. The bar and
// menu on screen are tests/e2e/viewer-bar-menu.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const BAR = path.join(ROOT, "src", "renderer", "src", "components", "viewer-bar");

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        'export * from "./menuModel";',
        'export * from "./fileMenus";',
        'export { browserViewMenu } from "./browserMenu";',
        'export { Submenu, SUB_START, default as ViewMenu } from "./ViewMenu";',
        'export { default as ViewerBar } from "./ViewerBar";',
        'export { menuRoom } from "../chat/composer/AnchoredMenu";',
        'export { ctrl } from "../../shortcuts/chord";',
        'export { openFindIn, registerFindTarget } from "../find/find-router";',      ].join("\n"),
      resolveDir: BAR,
      loader: "ts",
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react/jsx-runtime"],
    loader: { ".css": "empty" },
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

const row = (id) => ({ id, icon: null, label: id });
const noop = () => {};
const chord = (key, mods = {}) => ({ ctrl: false, meta: false, alt: false, shift: false, key, ...mods });

async function main() {
  // The find router listens on window once a target registers.
  global.window = { addEventListener: noop, removeEventListener: noop };
  const M = await load();

  test("sections keep the order View, the type's own, Share, Tools, and empty ones drop; the zoom is the bar's", () => {
    const spec = {
      tools: [row("find")],
      share: [row("copy-path")],
      extra: { title: "Sheet", rows: [row("sheet")] },
      view: [row("wrap")],
      zoom: { level: 1, apply: noop, focus: noop },
    };
    assert.deepEqual(M.menuSections(spec).map((s) => s.id), ["view", "extra", "share", "tools"]);
    assert.deepEqual(M.menuSections({ view: [], share: [row("a")] }).map((s) => s.id), ["share"]);
    assert.deepEqual(M.menuSections({ extra: { title: "Sheet", rows: [] } }), []);
    assert.deepEqual(M.menuSections({ playback: [row("speed")], view: [row("loop")] }).map((s) => s.id), ["playback", "view"]);
  });

  test("Find and Full screen are lifted out of the menu onto the bar, the rest stays", () => {
    const { menu, rows } = M.liftBarRows({ view: [row("wrap"), row("fullscreen")], share: [row("copy-path")], tools: [row("find"), row("goto-line")] });
    assert.deepEqual(rows.map((r) => r.id), ["find", "fullscreen"]);
    assert.deepEqual(M.menuSections(menu).map((s) => s.rows.map((r) => r.id)), [["wrap"], ["copy-path"], ["goto-line"]]);
    assert.deepEqual(M.liftBarRows({ share: [row("copy-path")] }).rows, []);
  });

  const box = (left, top, right, bottom) => ({ left, top, right, bottom });

  test("a sub-menu opens to the left of the menu, level with its row, when the pane has room", () => {
    const menu = box(900, 40, 1210, 400);
    const place = M.placeSubmenu(menu, box(900, 120, 1210, 150), { width: 200, height: 120 }, box(300, 0, 1220, 900));
    assert.deepEqual(place, { side: "left", left: 702, top: 115 });
  });

  test("in a 480 px pane a sub-menu drops under its row, inside the menu", () => {
    const pane = box(740, 0, 1220, 900);
    const menu = box(900, 40, 1210, 400);
    const place = M.placeSubmenu(menu, box(900, 120, 1210, 150), { width: 200, height: 120 }, pane);
    assert.equal(place.side, "below");
    assert.equal(place.top, 152);
    assert.equal(place.left, 1000);
    assert.ok(place.left >= menu.left && place.left + 200 <= menu.right, "stays inside the menu");
  });

  test("a sub-menu near the pane's foot rises to stay inside it", () => {
    const pane = box(300, 0, 1220, 500);
    const place = M.placeSubmenu(box(900, 40, 1210, 480), box(900, 440, 1210, 470), { width: 200, height: 160 }, pane);
    assert.equal(place.top, 340);
  });

  test("a tall menu gets the room of the side it will hang on: the roomier one, below or above its button", () => {
    // A bar near the top of a 700 px window: the room below.
    assert.equal(M.menuRoom({ top: 90, bottom: 118 }, 700, "below"), 700 - 8 - 124);
    // A bar in the lower half of a split pane: the room above wins.
    assert.equal(M.menuRoom({ top: 600, bottom: 628 }, 900, "below"), 600 - 6 - 8);
    assert.equal(M.menuRoom({ top: 600, bottom: 628 }, 900, "above"), 586);
    assert.equal(M.menuRoom({ top: 2, bottom: 30 }, 20, "below"), 0);
    const css = require("node:fs").readFileSync(path.join(BAR, "viewer-bar.css"), "utf8");
    assert.match(css, /\.view-menu__rows\s*\{[^}]*max-height:\s*calc\(var\(--anchored-menu-room/);
  });

  test("a list opens on its ticked choice only when that one can change (the last shown column cannot)", () => {
    assert.equal(M.SUB_START, '[aria-checked="true"]:not([disabled])');
  });

  const input = (patch) => ({
    kind: "markdown",
    preview: true,
    zoom: { level: 1.1, apply: noop, focus: noop },
    fullscreen: false,
    wrap: null,
    findChord: chord("f", { ctrl: true }),
    canShare: true,
    canCopySource: true,
    platform: "Linux x86_64",
    run: {
      toggleFullscreen: noop,
      toggleWrap: noop,
      share: noop,
      copySource: noop,
      copyPath: noop,
      reveal: noop,
      openInBrowser: noop,
      find: noop,
      goToLine: noop,
      toggleOutline: noop,
      copyRichText: noop,
    },
    ...patch,
  });
  const ids = (spec) => ({
    zoom: spec.zoom ? `${Math.round(spec.zoom.level * 100)}%` : null,
    view: spec.view.map((r) => r.id),
    share: spec.share.map((r) => r.id),
    tools: spec.tools.map((r) => r.id),
  });

  test("Markdown preview: zoom, full screen, share, copy, reveal, find", () => {
    assert.deepEqual(ids(M.fileViewMenu(input({}))), {
      zoom: "110%",
      view: ["fullscreen"],
      share: ["share", "copy-source", "copy-rich", "copy-path", "reveal"],
      tools: ["find"],
    });
  });

  test("Markdown preview: Outline is a checked row before full screen, once the preview hands it up", () => {
    const spec = M.fileViewMenu(input({ outline: true }));
    assert.deepEqual(ids(spec).view, ["outline", "fullscreen"]);
    assert.equal(spec.view[0].label, "Outline");
    assert.equal(spec.view[0].checked, true);
    assert.equal(spec.view[0].chord, undefined);
    assert.equal(M.fileViewMenu(input({ outline: false })).view[0].checked, false);
    assert.deepEqual(ids(M.fileViewMenu(input({ outline: null }))).view, ["fullscreen"]);
    assert.deepEqual(ids(M.fileViewMenu(input({ kind: "html", outline: true }))).view, ["fullscreen"]);
  });

  test("HTML preview: Phone, tablet and desktop is a checked row before full screen, in Preview only, with no key", () => {
    let toggled = 0;
    const html = (patch) => input({ kind: "html", run: { ...input({}).run, toggleResponsive: () => toggled++ }, ...patch });
    const spec = M.fileViewMenu(html({ responsive: false }));
    assert.deepEqual(ids(spec).view, ["responsive", "fullscreen"]);
    const row = spec.view[0];
    // The browser pane's own words for its row.
    const browser = M.browserViewMenu({
      hasPage: true,
      tabId: null,
      zoom: null,
      responsive: false,
      scheme: "auto",
      fullScreen: false,
      run: { toggleResponsive: noop, chooseScheme: noop, toggleFullScreen: noop, copyTabId: noop, openExternal: noop, find: noop, hardReload: noop, devTools: noop },
    });
    assert.equal(row.label, browser.view.find((r) => r.id === "responsive").label);
    assert.equal(row.label, "Phone, tablet and desktop");
    assert.equal(row.checked, false);
    assert.equal(row.chord, undefined);
    row.onSelect();
    assert.equal(toggled, 1);
    assert.equal(M.fileViewMenu(html({ responsive: true })).view[0].checked, true);
    // The zoom chip and its row stay, as the browser pane keeps them in its sizes view.
    assert.equal(M.fileViewMenu(html({ responsive: true })).zoom.level, 1.1);
    assert.deepEqual(ids(M.fileViewMenu(html({ responsive: null }))).view, ["fullscreen"]);
    assert.deepEqual(ids(M.fileViewMenu(html({ preview: false, responsive: true, wrap: { on: false } }))).view, ["wrap", "fullscreen"]);
    for (const kind of ["markdown", "code"]) {
      assert.equal(ids(M.fileViewMenu(input({ kind, responsive: true }))).view.includes("responsive"), false, kind);
    }
  });

  test("Copy as rich text is a Markdown row only, after Copy source, and needs the text", () => {
    const row = M.fileViewMenu(input({})).share.find((r) => r.id === "copy-rich");
    assert.equal(row.label, "Copy as rich text");
    assert.equal(ids(M.fileViewMenu(input({ canCopySource: false }))).share.includes("copy-rich"), false);
    for (const kind of ["html", "code"]) {
      assert.equal(ids(M.fileViewMenu(input({ kind }))).share.includes("copy-rich"), false, kind);
    }
  });

  test("Markdown edit: the editor's text size, word wrap with its keys, full screen, Go to line; no share when the service is off", () => {
    const altZ = chord("z", { alt: true });
    const editorZoom = { level: 1.25, apply: noop, focus: noop };
    const spec = M.fileViewMenu(input({ preview: false, zoom: editorZoom, wrap: { on: true, chord: altZ }, canShare: false, outline: true }));
    assert.deepEqual(ids(spec), {
      zoom: "125%",
      view: ["wrap", "fullscreen"],
      share: ["copy-source", "copy-rich", "copy-path", "reveal"],
      tools: ["find", "goto-line"],
    });
    assert.deepEqual(spec.view[0].chord, altZ);
    assert.equal(spec.view[0].checked, true);
  });

  test("a preview's full screen shows no key to enter and Esc to leave; the editor's is F11 both ways", () => {
    assert.equal(M.fileViewMenu(input({})).view[0].chord, undefined);
    const leaving = M.fileViewMenu(input({ fullscreen: true })).view[0];
    assert.equal(leaving.label, "Leave full screen");
    assert.deepEqual(M.rowShortcut(leaving.chord, false), { caps: ["Esc"], aria: "Escape" });
    for (const on of [false, true]) {
      const row = M.fileViewMenu(input({ kind: "code", preview: false, fullscreen: on, wrap: { on: false } })).view[1];
      assert.equal(row.id, "fullscreen");
      assert.deepEqual(M.rowShortcut(row.chord, false), { caps: ["F11"], aria: "F11" }, String(on));
    }
  });

  test("Go to line shows Ctrl G, the editor's own key, on a Mac too", () => {
    const row = M.fileViewMenu(input({ kind: "code", preview: false, wrap: { on: false } })).tools[1];
    assert.equal(row.label, "Go to line");
    assert.deepEqual(M.rowShortcut(row.chord, false), { caps: ["Ctrl", "G"], aria: "Control+G" });
    assert.deepEqual(M.rowShortcut(row.chord, true).aria, "Control+G");
  });

  test("HTML preview: open in browser, and reload and developer tools once the page is ready", () => {
    const ready = M.fileViewMenu(input({ kind: "html", reload: noop, devTools: noop }));
    assert.deepEqual(ids(ready).share, ["share", "copy-source", "copy-path", "open-browser", "reveal"]);
    assert.deepEqual(ids(ready).tools, ["find", "reload", "devtools"]);
    // Reload has no key: Ctrl+R is not bound for a file's page.
    assert.equal(ready.tools[1].chord, undefined);
    assert.deepEqual(ids(M.fileViewMenu(input({ kind: "html" }))).tools, ["find"]);
    assert.deepEqual(ids(M.fileViewMenu(input({ kind: "html", preview: false, reload: noop }))).tools, ["find"]);
  });

  test("an HTML page the editor cannot read keeps its bar in Preview; Markdown and code wait for their text", () => {
    for (const status of ["loading", "toolarge", "binary", "error"]) {
      assert.equal(M.fileBarShown("html", status, true), true, status);
      assert.equal(M.fileBarShown("html", status, false), false, status);
      assert.equal(M.fileBarShown("markdown", status, true), false, status);
      assert.equal(M.fileBarShown("code", status, false), false, status);
    }
    for (const kind of ["markdown", "html", "code"]) assert.equal(M.fileBarShown(kind, "ready", false), true, kind);
    const unread = M.fileViewMenu(input({ kind: "html", canShare: false, canCopySource: false, reload: noop, devTools: noop }));
    assert.deepEqual(ids(unread).share, ["copy-path", "open-browser", "reveal"]);
    assert.deepEqual(ids(unread).tools, ["find", "reload", "devtools"]);
  });

  test("a remote HTML file offers no Open in browser: a browser tab cannot load ssh://", () => {
    assert.deepEqual(ids(M.fileViewMenu(input({ kind: "html", remote: true }))).share, ["share", "copy-source", "copy-path"]);
  });

  test("a remote file offers no Reveal, and a remote page in Preview no Find: neither can work there", () => {
    for (const kind of ["markdown", "html", "code"]) {
      assert.equal(ids(M.fileViewMenu(input({ kind, remote: true }))).share.includes("reveal"), false, kind);
    }
    assert.deepEqual(ids(M.fileViewMenu(input({ kind: "html", remote: true }))).tools, []);
    // Its source in Edit, and a remote Markdown preview, still have Find.
    assert.deepEqual(ids(M.fileViewMenu(input({ kind: "html", remote: true, preview: false, wrap: { on: false } }))).tools, ["find", "goto-line"]);
    assert.deepEqual(ids(M.fileViewMenu(input({ kind: "markdown", remote: true }))).tools, ["find"]);
  });

  test("code: text size, word wrap, full screen, copy source and path, reveal, find and Go to line; no share", () => {
    const spec = M.fileViewMenu(
      input({ kind: "code", preview: false, zoom: { level: 1, apply: noop, focus: noop }, fullscreen: false, wrap: { on: false } }),
    );
    assert.deepEqual(ids(spec), {
      zoom: "100%",
      view: ["wrap", "fullscreen"],
      share: ["copy-source", "copy-path", "reveal"],
      tools: ["find", "goto-line"],
    });
    // The text size waits for the editor to hand it up.
    assert.equal(M.fileViewMenu(input({ kind: "code", preview: false, zoom: null, wrap: { on: false } })).zoom, null);
    // No editor on screen (a preview): no text size, no Go to line.
    assert.deepEqual(ids(M.fileViewMenu(input({}))).tools, ["find"]);
  });

  test("the same action has the same words in every type", () => {
    const labels = new Map();
    for (const kind of ["markdown", "html", "code"]) {
      const spec = M.fileViewMenu(input({ kind, wrap: { on: false }, reload: noop, devTools: noop }));
      for (const r of [...spec.view, ...spec.share, ...spec.tools]) {
        if (labels.has(r.id)) assert.equal(r.label, labels.get(r.id), r.id);
        labels.set(r.id, r.label);
      }
    }
  });

  test("Reveal names the platform's file manager", () => {
    assert.equal(M.revealLabel("MacIntel"), "Reveal in Finder");
    assert.equal(M.revealLabel("Win32"), "Reveal in File Explorer");
    assert.equal(M.revealLabel("Linux x86_64"), "Reveal in File Manager");
  });

  test("a row's caps and aria-keyshortcuts both come from its chord, through the shortcuts table's helpers", () => {
    assert.deepEqual(M.rowShortcut(chord("f", { ctrl: true }), false), { caps: ["Ctrl", "F"], aria: "Control+F" });
    assert.deepEqual(M.rowShortcut(chord("v", { meta: true, shift: true }), true), { caps: ["⇧", "⌘", "V"], aria: "Shift+Meta+V" });
    // Glyph caps never leak into what a screen reader hears.
    assert.deepEqual(M.rowShortcut(chord("Enter", { meta: true }), true), { caps: ["⌘", "↵"], aria: "Meta+Enter" });
    assert.deepEqual(M.rowShortcut(chord("Backspace"), true), { caps: ["⌫"], aria: "Backspace" });
    // Ctrl and plus: the binding's key, not "Control++".
    assert.equal(M.rowShortcut(M.ctrl("+"), false).aria, "Control+=");
  });

  test("a row that ran gives focus back to where it was, never into another pane's menu or View", () => {
    const el = (name, inside) => ({ nodeName: name, closest: (sel) => (inside && sel.includes(inside) ? {} : null) });
    const editor = el("TEXTAREA", null);
    assert.equal(M.focusToReturn(editor), editor);
    assert.equal(M.focusToReturn(null), null);
    assert.equal(M.focusToReturn(el("BODY", null)), null);
    // Pane A's menu row had focus when pane B's View was pressed.
    assert.equal(M.focusToReturn(el("BUTTON", '[role="menu"]')), null);
    assert.equal(M.focusToReturn(el("BUTTON", ".viewer-bar__view")), null);
  });

  test("a sub-menu waiting to be placed is see-through, not hidden, so its choice can take focus; its id ties it to its row", () => {
    const { renderToStaticMarkup } = require("react-dom/server");
    const { createElement } = require("react");
    const quiet = console.error;
    console.error = noop; // useLayoutEffect does nothing on the server.
    let html;
    try {
      const list = { id: "delim", icon: null, label: "Delimiter", options: [{ id: "comma", label: "Comma", selected: true, onSelect: noop }] };
      html = renderToStaticMarkup(createElement(M.Submenu, { id: "sub-1", row: list, onPick: noop, onBack: noop }));
    } finally {
      console.error = quiet;
    }
    assert.doesNotMatch(html, /visibility:\s*hidden/);
    assert.match(html, /opacity:\s*0/);
    assert.match(html, /id="sub-1"/);
  });

  const render = (component, props) => {
    const { renderToStaticMarkup } = require("react-dom/server");
    const { createElement } = require("react");
    return renderToStaticMarkup(createElement(component, props));
  };

  test("the bar: the zoom between its steps, Find and Full screen as named icons, then the menu", () => {
    const quiet = console.error;
    console.error = noop; // useLayoutEffect does nothing on the server.
    const zoom = { level: 1.18, apply: noop, focus: noop, fits: [{ id: "width", label: "Fit width", on: true, run: noop }] };
    let html;
    try {
      html = render(M.ViewerBar, {
        shown: true,
        menu: { zoom, view: [{ ...row("fullscreen"), label: "Full screen" }], tools: [{ ...row("find"), label: "Find", chord: chord("f", { ctrl: true }) }] },
      });
    } finally {
      console.error = quiet;
    }
    assert.deepEqual([...html.matchAll(/<button[^>]*aria-label="([^"]*)"/g)].map((m) => m[1]), [
      "Zoom out",
      "Zoom Fit width, 118%",
      "Zoom in",
      "Find",
      "Full screen",
      "View",
    ]);
    assert.match(html, />Fit<\/button>/);
    assert.match(html, /aria-label="Find" aria-keyshortcuts="Control\+F"/);
  });

  test("a row's hint shows after its label as a muted monospace value, cut short when long, and is said after its name", () => {
    const spec = { share: [{ id: "copy", icon: null, label: "Copy tab id", hint: "preview-abc", onSelect: noop }] };
    const html = render(M.ViewMenu, { spec, onDone: noop });
    // The name stays the action, so the row is found by it as before.
    assert.match(html, /aria-label="Copy tab id"/);
    assert.match(html, /aria-description="preview-abc"/);
    assert.match(html, /<span class="view-menu__value is-mono">preview-abc<\/span>/);
    const css = require("node:fs").readFileSync(path.join(BAR, "viewer-bar.css"), "utf8");
    const mono = css.match(/\.view-menu__value\.is-mono\s*\{([^}]*)\}/)[1];
    for (const rule of [/font-family:\s*var\(--font-mono\)/, /text-overflow:\s*ellipsis/, /overflow:\s*hidden/, /min-width:\s*0/]) {
      assert.match(mono, rule);
    }
  });

  test("the bar's menu closes when its tab hides, and gives focus back to View only after Escape", () => {
    const fs = require("node:fs");
    const bar = fs.readFileSync(path.join(BAR, "ViewerBar.tsx"), "utf8");
    // Required, so the typecheck makes every viewer pass its tab's visibility.
    assert.match(bar, /^\s*shown: boolean;$/m);
    assert.match(bar, /open=\{open && shown\}/);
    assert.match(bar, /if \(!shown\) setOpen\(false\)/);
    assert.match(bar, /reason === "escape"/);
    const anchored = fs.readFileSync(path.join(BAR, "..", "chat", "composer", "AnchoredMenu.tsx"), "utf8");
    assert.match(anchored, /onClose\("escape"\)/);
    assert.match(anchored, /onClose\("outside"\)/);
  });

  test("docked, the band's toolbar slot is the size container, so a narrow docked pane drops the step buttons too", () => {
    const fs = require("node:fs");
    // The controls are portalled into the band without their .viewer-bar row.
    const chrome = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "tabs", "DockedPaneChrome.tsx"), "utf8");
    assert.match(chrome, /data-dock-toolbar-slot=/);
    const css = fs.readFileSync(path.join(BAR, "viewer-bar.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.match(css, /\[data-dock-toolbar-slot\]\s*\{\s*container:\s*viewer-bar\s*\/\s*inline-size;/);
    for (const [file, step] of [["document-bar.css", "viewer-pager__step"], ["../zoom/zoom-control.css", "zoom-control__step"]]) {
      const own = fs.readFileSync(path.join(BAR, file), "utf8");
      assert.match(own, new RegExp(`@container viewer-bar \\(max-width: 360px\\)\\s*\\{\\s*\\.bp-tool\\.${step}\\s*\\{\\s*display:\\s*none;`));
    }
  });

  test("Find from the menu opens the innermost live document inside the pane", () => {
    const node = (parent) => {
      const el = { parent, contains: (other) => { for (let n = other; n; n = n.parent) if (n === el) return true; return false; } };
      return el;
    };
    const pane = node(null);
    const other = node(null);
    const editorRoot = node(pane);
    const previewRoot = node(pane);
    const findRoot = node(previewRoot);
    const opened = [];
    const target = (root, eligible, name) => ({ root: () => root, eligible: () => eligible, primary: () => true, open: () => opened.push(name) });
    const off = [
      M.registerFindTarget(target(editorRoot, false, "editor")),
      M.registerFindTarget(target(previewRoot, true, "preview")),
      M.registerFindTarget(target(findRoot, true, "inner")),
      M.registerFindTarget(target(node(other), true, "elsewhere")),
    ];
    assert.equal(M.openFindIn(pane), true);
    assert.deepEqual(opened, ["inner"]);
    assert.equal(M.openFindIn(node(null)), false);
    assert.equal(M.openFindIn(null), false);
    off.forEach((fn) => fn());
  });

  console.log(`\n${passed} viewer menu checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
