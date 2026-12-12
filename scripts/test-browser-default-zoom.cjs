// The browser's zoom settings (Settings, Browser): which level a browser tab
// opens at, where a reset goes, which level a page shows with the zoom per
// site, that a tab's saved view keeps 100%, the Default zoom text, and the per-site store (bounded, only a site key and a
// level, a logged-out tab's session kept for the run only).
//
//   node scripts/test-browser-default-zoom.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

async function load(file) {
  const out = await esbuild.build({
    entryPoints: [path.join(__dirname, "..", "src", ...file)],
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

function memoryStorage(initial) {
  const items = new Map(initial ? Object.entries(initial) : []);
  return {
    items,
    writes: 0,
    getItem(key) {
      return items.has(key) ? items.get(key) : null;
    },
    setItem(key, value) {
      this.writes += 1;
      items.set(key, value);
    },
  };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

(async () => {
  const shared = await load(["shared", "browser-zoom.ts"]);
  const Z = await load(["renderer", "src", "components", "Preview", "site-zoom.ts"]);

  test("the settings take only the offered levels and the two scopes", () => {
    assert.deepEqual([...shared.BROWSER_DEFAULT_ZOOMS], [0.9, 1, 1.1, 1.25]);
    for (const level of [0.9, 1, 1.1, 1.25]) assert.equal(shared.normalizeBrowserDefaultZoom(level), level);
    for (const bad of [undefined, null, "1.1", 0.5, 1.5, NaN, 3]) assert.equal(shared.normalizeBrowserDefaultZoom(bad), 1);
    assert.equal(shared.normalizeBrowserZoomScope("site"), "site");
    for (const other of [undefined, "tab", "window", 1]) assert.equal(shared.normalizeBrowserZoomScope(other), "tab");
  });

  test("a tab opens at the level it was left at, else at the default", () => {
    assert.equal(Z.openingLevel(undefined, 1.1), 1.1);
    assert.equal(Z.openingLevel(undefined, 1), 1);
    // A tab that saved 100% keeps it when the default is 110%.
    assert.equal(Z.openingLevel(1, 1.1), 1);
    assert.equal(Z.openingLevel(1.5, 0.9), 1.5);
    // A level the pane cannot show is not a saved level.
    assert.equal(Z.openingLevel(9, 1.25), 1.25);
    assert.equal(Z.openingLevel(NaN, 1.25), 1.25);
  });

  test("a reset goes back to the default level, not to 100%", () => {
    assert.equal(Z.resetLevel(1.1), 1.1);
    assert.equal(Z.resetLevel(0.9), 0.9);
    assert.equal(Z.resetLevel(1), 1);
  });

  test("per site a page shows its site's level, else the default", () => {
    assert.equal(Z.siteLevel(2, 1.1), 2);
    assert.equal(Z.siteLevel(undefined, 1.1), 1.1);
  });

  test("a tab's saved view keeps 100%, so a new default does not move it", () => {
    // A tab left at 100% keeps that level; only a tab with none opens at the default.
    assert.deepEqual(Z.mergePreviewView(undefined, { zoom: 1 }), { zoom: 1 });
    assert.deepEqual(Z.mergePreviewView({ zoom: 1.25 }, { zoom: 1 }), { zoom: 1 });
    assert.equal(Z.openingLevel(Z.mergePreviewView({ zoom: 1.25 }, { zoom: 1 }).zoom, 1.1), 1);
    assert.deepEqual(Z.mergePreviewView({ zoom: 1, responsive: true }, { responsive: false }), { zoom: 1 });
    assert.equal(Z.mergePreviewView(undefined, { responsive: false }), undefined);
  });

  test("the Default zoom text names the reset keys only while they are bound", () => {
    assert.equal(
      Z.defaultZoomDesc("Ctrl+0"),
      "The level a new browser tab opens at. A reset (Ctrl+0, or a click on the zoom level) goes back to it. Open tabs keep their level.",
    );
    assert.equal(
      Z.defaultZoomDesc(""),
      "The level a new browser tab opens at. A reset (a click on the zoom level) goes back to it. Open tabs keep their level.",
    );
  });

  test("the pane's zoom bounds are the store's", () => {
    const pane = require("node:fs").readFileSync(
      path.join(__dirname, "..", "src", "renderer", "src", "components", "Preview", "BrowserPageZoom.tsx"),
      "utf8",
    );
    assert.match(pane, /MIN_PAGE_ZOOM as MIN/);
    assert.match(pane, /MAX_PAGE_ZOOM as MAX/);
    assert.doesNotMatch(pane, /const (MIN|MAX) =/);
    // A browser tab's saved zoom is read back with the same bounds.
    const stack = require("node:fs").readFileSync(
      path.join(__dirname, "..", "src", "renderer", "src", "tabs", "PreviewStack.tsx"),
      "utf8",
    );
    assert.match(stack, /usablePageZoom\(zoom\)/);
    assert.doesNotMatch(stack, /zoom >= 0\.25|zoom <= 5/);
  });

  test("the store keeps a level per site, across a reload, and forgets a reset site", () => {
    const storage = memoryStorage();
    const store = Z.createSiteZoomStore({ storage, key: "k" });
    store.set(" 127.0.0.1", 1.25);
    store.set(" localhost", 0.8);
    assert.equal(store.get(" 127.0.0.1"), 1.25);
    // Only the site key and the level are written.
    assert.deepEqual(JSON.parse(storage.getItem("k")), [[" 127.0.0.1", 1.25], [" localhost", 0.8]]);
    const again = Z.createSiteZoomStore({ storage, key: "k" });
    assert.equal(again.get(" 127.0.0.1"), 1.25);
    assert.equal(again.get(" example.test"), undefined);
    again.set(" 127.0.0.1", null);
    assert.equal(again.get(" 127.0.0.1"), undefined);
    assert.deepEqual(JSON.parse(storage.getItem("k")), [[" localhost", 0.8]]);
  });

  test("the store is bounded: the site set longest ago goes first", () => {
    const storage = memoryStorage();
    const store = Z.createSiteZoomStore({ storage, key: "k", limit: 3 });
    store.set(" a", 1.1);
    store.set(" b", 1.25);
    store.set(" c", 1.5);
    // Setting a again makes it the newest.
    store.set(" a", 1.75);
    store.set(" d", 2);
    assert.equal(store.get(" b"), undefined);
    assert.deepEqual(JSON.parse(storage.getItem("k")).map(([site]) => site), [" c", " a", " d"]);
    assert.equal(Z.SITE_ZOOM_LIMIT, 200);
  });

  test("a broken or hand-edited record keeps only usable entries", () => {
    const storage = memoryStorage({
      k: JSON.stringify([[" ok", 1.1], [" big", 50], [3, 1.1], [" nan", "x"], "junk", [" ok", 1.25], [`${"x".repeat(400)}`, 1]]),
    });
    const store = Z.createSiteZoomStore({ storage, key: "k" });
    assert.equal(store.get(" ok"), 1.25);
    assert.equal(store.get(" big"), undefined);
    assert.equal(Z.createSiteZoomStore({ storage: memoryStorage({ k: "{not json" }), key: "k" }).get(" ok"), undefined);
    assert.equal(Z.createSiteZoomStore({ storage: null, key: "k" }).get(" ok"), undefined);
    store.set(" level", 40);
    assert.equal(store.get(" level"), undefined);
  });

  test("a site the store may not persist is kept for the run only", () => {
    const storage = memoryStorage();
    const store = Z.createSiteZoomStore({ storage, key: "k", persist: (site) => !site.startsWith("codara-fresh-") });
    store.set("codara-fresh-0123456789ab 127.0.0.1", 1.5);
    assert.equal(store.get("codara-fresh-0123456789ab 127.0.0.1"), 1.5);
    assert.equal(storage.writes, 0);
    store.set("codara-fresh-0123456789ab 127.0.0.1", null);
    assert.equal(store.get("codara-fresh-0123456789ab 127.0.0.1"), undefined);
  });

  test("a set reads what another window wrote first, so it is not lost", () => {
    const storage = memoryStorage();
    const one = Z.createSiteZoomStore({ storage, key: "k" });
    const two = Z.createSiteZoomStore({ storage, key: "k" });
    one.set(" a", 1.1);
    two.set(" b", 1.25);
    one.reload();
    assert.equal(one.get(" b"), 1.25);
    assert.equal(two.get(" a"), 1.1);
  });

  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${name}\n${error.stack}`);
    }
  }
  if (failed) process.exit(1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
