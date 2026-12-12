// The View menus of the media viewers and the board: an image, a video, a
// sound and a .coraboard. What their bars say (size and type, a player's time,
// its speed), the rows each one gets and only those (a sound has no full
// screen; a board has its zoom and Find), and the volume row's steps.
//
//   node scripts/test-viewer-menu-media.cjs
//
// These parts are pure, so they run here as bundled TypeScript. The bars and
// menus on screen are tests/e2e/viewer-bar-media.spec.ts.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const BAR = path.join(ROOT, "src", "renderer", "src", "components", "viewer-bar");

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        'export * from "./mediaMenus";',
        'export { menuSections } from "./menuModel";',
        'export { RangeControl } from "../settings/SettingsPrimitives";',
        'export { default as ViewerBar } from "./ViewerBar";',
        'export { CheckIcon } from "../Preview/toolbar/icons";',
        'export { renderToStaticMarkup } from "react-dom/server";',
        'export { createElement } from "react";',
      ].join("\n"),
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

const noop = () => {};

function tab(calls, patch = {}) {
  const run = (name) => () => calls.push(name);
  return {
    path: "/work/clip.webm",
    platform: "Linux x86_64",
    shown: true,
    fullscreen: false,
    toggleFullscreen: run("fullscreen"),
    boundsRef: { current: null },
    notice: null,
    say: noop,
    copyPath: run("copy-path"),
    reveal: run("reveal"),
    find: run("find"),
    ...patch,
  };
}

const ids = (rows) => rows.map((row) => row.id);
const titles = (M, spec) => M.menuSections(spec).map((section) => section.title ?? section.id);

async function main() {
  const M = await load();

  test("sizes, types, times and speeds read as the bar says them", () => {
    assert.equal(M.formatSize(512), "512 B");
    assert.equal(M.formatSize(1536), "1.5 KB");
    assert.equal(M.formatSize(32044), "31 KB");
    assert.equal(M.formatSize(1024 * 1024 * 3.25), "3.3 MB");
    // Rounded before the unit is chosen: never "1024 KB".
    assert.equal(M.formatSize(1024 * 1024 - 1), "1 MB");
    assert.equal(M.formatSize(1024 * 1024 * 1024 - 1), "1 GB");
    assert.equal(M.typeAndSize("/work/tone.wav", 32044), "WAV · 31 KB");
    assert.equal(M.typeAndSize("C:\\work\\photo.jpeg", null), "JPEG");
    assert.equal(M.typeAndSize("/work/Makefile", 10), "10 B");
    assert.equal(M.formatTime(0), "0:00");
    assert.equal(M.formatTime(8.9), "0:08");
    assert.equal(M.formatTime(62), "1:02");
    assert.equal(M.formatTime(3723), "1:02:03");
    assert.equal(M.formatTime(Infinity), "0:00");
    assert.equal(M.formatSpeed(1), "1×");
    assert.equal(M.formatSpeed(1.5), "1.5×");
    assert.equal(M.formatSpeed(0.25), "0.25×");
  });

  const image = (calls, patch = {}) =>
    M.imageViewMenu({
      zoom: { level: 0.5, apply: noop, focus: noop },
      actualPixels: () => calls.push("actual"),
      background: "checker",
      setBackground: (next) => calls.push(`background:${next}`),
      copyImage: () => calls.push("copy-image"),
      tab: tab(calls),
      ...patch,
    });

  test("an image: Zoom, Actual pixels, Background and Full screen, then Copy image first in Share", () => {
    const calls = [];
    const spec = image(calls);
    assert.deepEqual(titles(M, spec), ["zoom", "View", "Share"]);
    assert.equal(spec.zoom.text, "50%");
    assert.deepEqual(ids(spec.view), ["actual-pixels", "background", "fullscreen"]);
    assert.deepEqual(ids(spec.share), ["copy-image", "copy-path", "reveal"]);
    // A remote file has no Reveal: the tab gives none.
    assert.deepEqual(ids(image([], { tab: tab([], { reveal: null }) }).share), ["copy-image", "copy-path"]);
    spec.view[0].onSelect();
    spec.view[2].onSelect();
    spec.share[0].onSelect();
    assert.deepEqual(calls, ["actual", "fullscreen", "copy-image"]);
  });

  test("an image's Background: Checkerboard by default, light and dark, the one in use ticked and shown", () => {
    const calls = [];
    const row = image(calls).view[1];
    assert.equal(row.label, "Background");
    assert.equal(row.value, "Checkerboard");
    assert.deepEqual(row.options.map((option) => option.label), ["Checkerboard", "Light", "Dark"]);
    assert.deepEqual(row.options.map((option) => Boolean(option.selected)), [true, false, false]);
    row.options[2].onSelect();
    assert.deepEqual(calls, ["background:dark"]);
    const dark = image([], { background: "dark" }).view[1];
    assert.equal(dark.value, "Dark");
    assert.deepEqual(dark.options.map((option) => Boolean(option.selected)), [false, false, true]);
  });

  test("Copy image waits for the image: off until it has loaded", () => {
    const row = image([], { copyImage: null }).share[0];
    assert.equal(row.label, "Copy image");
    assert.equal(row.disabled, true);
    assert.equal(image([]).share[0].disabled, false);
  });

  const player = (calls, patch = {}) =>
    M.playerViewMenu({
      video: true,
      tab: tab(calls),
      volume: M.volumeRow(1, noop),
      speed: { rate: 1, set: (rate) => calls.push(`speed:${rate}`) },
      loop: { on: false, toggle: () => calls.push("loop") },
      pip: { on: true, toggle: () => calls.push("pip") },
      ...patch,
    });

  test("a video: Playback (volume, speed, loop) in place of Zoom, picture in picture and full screen", () => {
    const calls = [];
    const spec = player(calls);
    assert.deepEqual(titles(M, spec), ["Playback", "View", "Share"]);
    assert.equal(spec.zoom, undefined);
    assert.deepEqual(ids(spec.playback), ["volume", "speed", "loop"]);
    assert.deepEqual(ids(spec.view), ["pip", "fullscreen"]);
    assert.equal(spec.view[0].checked, true);
    spec.view[0].onSelect();
    assert.deepEqual(calls, ["pip"]);
  });

  test("Speed lists the player's speeds, the one in use ticked and shown; Loop is a toggle", () => {
    const calls = [];
    const [, speed, loop] = player(calls, { speed: { rate: 1.5, set: (rate) => calls.push(`speed:${rate}`) } }).playback;
    assert.equal(speed.value, "1.5×");
    assert.deepEqual(speed.options.map((option) => option.label), ["0.5×", "0.75×", "1×", "1.25×", "1.5×", "2×"]);
    assert.deepEqual(speed.options.filter((option) => option.selected).map((option) => option.label), ["1.5×"]);
    speed.options[0].onSelect();
    assert.equal(loop.label, "Loop");
    assert.equal(loop.checked, false);
    loop.onSelect();
    assert.deepEqual(calls, ["speed:0.5", "loop"]);
    assert.equal(player([], { loop: { on: true, toggle: noop } }).playback[2].checked, true);
    // A speed only the player's own menu has (1.75×) is shown, with no option ticked.
    const odd = player([], { speed: { rate: 1.75, set: noop } }).playback[1];
    assert.equal(odd.value, "1.75×");
    assert.equal(odd.options.some((option) => option.selected), false);
  });

  test("a sound: Speed and Loop too, but no full screen and no picture in picture", () => {
    const spec = player([], { video: false, pip: null });
    assert.deepEqual(titles(M, spec), ["Playback", "Share"]);
    assert.deepEqual(ids(spec.playback), ["volume", "speed", "loop"]);
    assert.deepEqual(spec.view, []);
  });

  test("a video where picture in picture is off: no row for it", () => {
    const spec = player([], { pip: null });
    assert.deepEqual(ids(spec.view), ["fullscreen"]);
  });

  test("a board: Zoom, Full screen, Share and Find", () => {
    const calls = [];
    const spec = M.boardViewMenu({ zoom: { level: 1, apply: noop, focus: noop }, tab: tab(calls), markdown: () => "" });
    assert.deepEqual(titles(M, spec), ["zoom", "View", "Share", "Tools"]);
    assert.equal(spec.zoom.text, "100%");
    assert.deepEqual(ids(spec.view), ["fullscreen"]);
    assert.deepEqual(ids(spec.tools), ["find"]);
    spec.tools[0].onSelect();
    assert.deepEqual(calls, ["find"]);
  });

  test("full screen on: the row leaves it, with Escape on it", () => {
    const spec = M.boardViewMenu({ zoom: null, tab: tab([], { fullscreen: true }), markdown: () => "" });
    assert.equal(spec.view[0].label, "Leave full screen");
    assert.ok(spec.view[0].chord, "Escape is shown on the row");
    assert.equal(M.boardViewMenu({ zoom: null, tab: tab([]), markdown: () => "" }).view[0].chord, undefined);
  });

  test("the volume row steps by 5% from the player's volume now, and stays within 0 and 100%", () => {
    let volume = 0.9;
    const set = (next) => {
      volume = next(volume);
    };
    const row = M.volumeRow(1, set);
    const element = row.render();
    assert.equal(element.props["aria-label"], "Volume, 100%");
    const press = (key) => element.props.onKeyDown({ key, preventDefault: noop, stopPropagation: noop });
    // Two presses before the row redraws are two steps, from 90%.
    press("ArrowLeft");
    press("ArrowLeft");
    assert.equal(volume, 0.8);
    volume = 0.98;
    press("ArrowRight");
    assert.equal(volume, 1);
    volume = 0.02;
    press("ArrowLeft");
    assert.equal(volume, 0);
    press("Enter");
    assert.equal(volume, 0);
  });

  test("View says Copied with a check mark, and Copy failed without one", () => {
    // The menu's layout effects only run in a window; on this server render
    // React warns that they do nothing, which is expected here.
    const bar = (notice) => {
      const warn = console.error;
      console.error = (message, ...rest) => {
        if (!String(message).includes("useLayoutEffect does nothing on the server")) warn(message, ...rest);
      };
      try {
        return M.renderToStaticMarkup(M.createElement(M.ViewerBar, { menu: image([]), notice, shown: true }));
      } finally {
        console.error = warn;
      }
    };
    const check = M.renderToStaticMarkup(M.createElement(M.CheckIcon, { size: 13 }));
    const copied = bar({ text: "Copied", ok: true });
    assert.match(copied, />Copied</);
    assert.ok(copied.includes(check), "a copy that worked shows the check mark");
    const failed = bar({ text: "Copy failed", ok: false });
    assert.match(failed, />Copy failed</);
    assert.ok(!failed.includes(check), "a copy that failed shows no check mark");
    assert.match(bar(null), />View</);
  });

  test("Copy image's word on View is the tab's one notice, not a second one in the image viewer", () => {
    const source = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "file-preview", "ImagePreview.tsx"), "utf8");
    assert.doesNotMatch(source, /noticeTimer|NOTICE_MS|\.\.\.tab, notice/);
    // The words (Copying..., Copied, Copy failed) are said through the tab's say.
    assert.match(source, /copyWithNotice\(\s*copyImageFile\([\s\S]*?\),\s*say,/);
    const words = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "file-preview", "copyImage.ts"), "utf8");
    assert.doesNotMatch(words, /noticeTimer|NOTICE_MS|setNotice/);
    assert.match(words, /settle\("Copied", true\)/);
    assert.match(words, /settle\("Copy failed", false\)/);
  });

  test("every copy in a file tab speaks through the one notice, and No text to copy has no check mark", () => {
    const pane = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "EditorPane.tsx"), "utf8");
    assert.doesNotMatch(pane, /\bflash\(|notice\?\.word|\{ word: string; at: number \}/, "no second notice beside say");
    assert.match(pane, /say\("Copied", true\)/);
    assert.match(pane, /noText: \(\) => say\("No text to copy", false\)/);
    const bar = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "viewer-bar", "ViewerBar.tsx"), "utf8");
    assert.doesNotMatch(bar, /notice\?: string/, "View takes the notice with its ok, never a bare word");
  });

  test("the volume row's slider is the settings slider, kept out of the keys and the screen reader", () => {
    let volume = 0.5;
    const row = M.volumeRow(0.5, (next) => {
      volume = next(volume);
    });
    const children = [row.render().props.children].flat(Infinity);
    const slider = children.find((child) => child && child.type === M.RangeControl);
    assert.ok(slider, "the row draws RangeControl, not a slider of its own");
    assert.equal(slider.props.tabIndex, -1);
    assert.equal(slider.props.hidden, true);
    assert.equal(slider.props.value, 50);
    assert.equal(slider.props.display, "50%");
    slider.props.onChange(30);
    assert.equal(volume, 0.3);
  });

  test("a file tab's player starts fresh for each file it shows (its size and picture in picture)", () => {
    const source = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "file-preview", "FilePreview.tsx"), "utf8");
    assert.match(source, /<MediaPreview\s+key=\{path\}/, "MediaPreview is keyed by the file's path");
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
