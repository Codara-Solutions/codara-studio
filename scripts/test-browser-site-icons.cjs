// The site icon on browser tabs: which of a page's icon addresses are tried,
// which are refused, that a public page reaches nothing local through it, what
// counts as an image, which picture of an .ico is taken, when an icon needs a
// plate, and the per-site store (bounded, origins only, never a logged-out tab).
//
//   node scripts/test-browser-site-icons.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

async function load(file, globals = {}) {
  const out = await esbuild.build({
    entryPoints: [path.join(__dirname, "..", "src", ...file)],
    bundle: true,
    format: "cjs",
    platform: "node",
    external: ["electron", "react"],
    alias: { "@shared": path.join(__dirname, "..", "src", "shared") },
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  const names = Object.keys(globals);
  const fakes = (id) => (id === "electron" ? {} : id === "react" ? { useSyncExternalStore: (_s, get) => get() } : require(id));
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", ...names, out.outputFiles[0].text)(mod, mod.exports, fakes, ...names.map((name) => globals[name]));
  return mod.exports;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const PAGE = "https://acme.example/orders";

function png(width, height) {
  const bytes = Buffer.alloc(40);
  Buffer.from("\x89PNG\r\n\x1a\n", "latin1").copy(bytes);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function ico(images) {
  const head = Buffer.alloc(6 + images.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let from = head.length;
  images.forEach(({ size, bits = 32, bytes, length = bytes.length }, index) => {
    const at = 6 + index * 16;
    head[at] = head[at + 1] = size % 256;
    head.writeUInt16LE(bits, at + 6);
    head.writeUInt32LE(length, at + 8);
    head.writeUInt32LE(from, at + 12);
    from += bytes.length;
  });
  return Buffer.concat([head, ...images.map(({ bytes }) => bytes)]);
}

(async () => {
  const R = await load(["main", "browser", "site-icon-rules.ts"]);

  test("the address nearest 32 px is tried first, three at most", () => {
    const at = (name) => `https://acme.example/${name}`;
    assert.deepEqual(R.chooseIcons([at("favicon-16x16.png"), at("icon-192x192.png"), at("favicon-32x32.png"), at("favicon.ico")], PAGE),
      [at("favicon-32x32.png"), at("icon-192x192.png"), at("favicon.ico")]);
    assert.deepEqual(R.chooseIcons([at("favicon.ico"), at("mark.svg"), at("mark.svg")], PAGE), [at("mark.svg"), at("favicon.ico")]);
    assert.deepEqual(R.chooseIcons("nonsense", PAGE), []);
    assert.deepEqual(R.chooseIcons([null, 4, ""], PAGE), []);
  });

  test("only http, https and data images are asked for", () => {
    for (const bad of ["file:///etc/passwd", "codara-visual://x/icon.png", "javascript:alert(1)", "blob:https://acme.example/1", "ftp://acme.example/a.png",
      "data:text/html,<svg>", "data:,", "https://user:pw@acme.example/a.png", "http://acme.example/a.png", "not a url",
      `data:image/png;base64,${"A".repeat(1_000_000)}`]) {
      assert.equal(R.mayAsk(bad, PAGE), false, bad.slice(0, 60));
    }
    assert.equal(R.mayAsk("data:image/png;base64,AAAA", PAGE), true);
    assert.equal(R.mayAsk("http://localhost:3000/a.png", "http://localhost:3000/"), true);
    assert.equal(R.mayAsk("https://acme.example/a.png", "file:///tmp/a.html"), false);
  });

  test("how near a host is", async () => {
    const reach = (url, addresses, role = "icon") => R.hostReach(url, async () => addresses, role);
    for (const [address, want] of [["93.184.216.34", 0], ["10.0.0.4", 1], ["192.168.1.1", 1], ["169.254.169.254", 1], ["127.0.0.1", 2], ["127.9.9.9", 2], ["0.0.0.0", 2], ["::1", 2], ["::", 2], ["::ffff:127.0.0.1", 2], ["fe80::1", 1]]) {
      assert.equal(R.addressReach(address), want, address);
    }
    assert.equal(await reach("http://[::1]:3000/", []), 2);
    assert.equal(await reach("http://2130706433/", []), 2);
    assert.equal(await reach("http://app.localhost/", ["93.184.216.34"]), 2);
    // A name with both kinds of address opens nothing more, whichever side it is on.
    assert.equal(await reach("https://mixed.example/", ["93.184.216.34", "127.0.0.1"]), 2);
    assert.equal(await reach("https://mixed.example/", ["93.184.216.34", "127.0.0.1"], "page"), 0);
    assert.equal(await reach("https://unknown.example/", []), null);
    assert.equal(await reach("https://printer.local/", []), 1);
  });

  test("the bytes decide what an image is", () => {
    assert.equal(R.iconKind(png(32, 32), "image/x-icon"), "png");
    assert.equal(R.iconKind(png(32, 32), "text/html"), null);
    assert.equal(R.iconKind(Buffer.from("<html>not found</html>"), "image/png"), null);
    assert.equal(R.iconKind(Buffer.from("<?xml version='1.0'?><svg xmlns='x'/>"), "image/svg+xml; charset=utf-8"), "svg");
    assert.equal(R.iconKind(Buffer.from("<svg xmlns='x'/>"), "image/png"), null);
    assert.equal(R.iconKind(Buffer.alloc(0), ""), null);
  });

  test("a PNG too large to decode is refused by its header", () => {
    assert.equal(R.pngFits(png(512, 512)), true);
    assert.equal(R.pngFits(png(30_000, 30_000)), false);
    assert.equal(R.pngFits(png(0, 32)), false);
    assert.equal(R.pngFits(Buffer.alloc(10)), false);
  });

  test("an .ico gives its smallest picture that is large enough", () => {
    const dib = (mark) => Buffer.alloc(40, mark);
    const sizes = (...list) => ico(list.map((size) => ({ size, bytes: dib(size % 256) })));
    const taken = (file) => R.pickIcoImage(file)?.bytes[6];
    assert.equal(taken(sizes(16, 32, 48, 256)), 32);
    assert.equal(taken(sizes(256, 48, 16)), 48);
    assert.equal(taken(sizes(16, 24)), 24);
    const one = R.pickIcoImage(sizes(16, 48));
    assert.equal(one.bytes.readUInt16LE(4), 1);
    assert.deepEqual(one.bytes.subarray(22), dib(48));
    const inner = R.pickIcoImage(ico([{ size: 256, bytes: png(256, 256) }]));
    assert.equal(inner.kind, "png");
    assert.equal(R.pickIcoImage(ico([{ size: 32, bytes: dib(1), length: 9_999_999 }])), null);
    assert.equal(R.pickIcoImage(Buffer.from([0, 0, 1, 0, 255, 255])), null);
  });

  test("only an icon that is nearly all dark or all light gets a tone", () => {
    const fill = (...pixels) => Uint8Array.from(pixels.flatMap(([color, count]) => Array.from({ length: count }, () => color).flat()));
    const clear = [0, 0, 0, 0];
    assert.equal(R.iconTone(fill([clear, 60], [[0x2f, 0x29, 0x24, 255], 40])), "dark");
    assert.equal(R.iconTone(fill([clear, 60], [[255, 255, 255, 255], 40])), "light");
    assert.equal(R.iconTone(fill([[0, 0, 0, 255], 70], [[255, 255, 255, 255], 30])), null);
    assert.equal(R.iconTone(fill([[40, 90, 240, 255], 100])), null);
    assert.equal(R.iconTone(fill([clear, 100])), null);
    // Half see-through white, premultiplied.
    assert.equal(R.iconTone(fill([[128, 128, 128, 128], 100])), "light");
  });

  const items = new Map();
  const asked = [];
  let answer = null;
  const window = {
    localStorage: { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, value), removeItem: (key) => items.delete(key) },
    spark: { previewBridge: { siteIcon: async (request) => { asked.push(request); return answer; } } },
  };
  const timers = [];
  const S = await load(["renderer", "src", "components", "Preview", "siteIcons.ts"], { window, setTimeout: (run) => timers.push(run) });
  const settle = async () => { await new Promise(setImmediate); for (const run of timers.splice(0)) run(); await new Promise(setImmediate); };
  const icon = (name, tone = null) => ({ src: `data:image/png;base64,${name}`, tone });
  const note = async (tab, url, next, isolated = false) => {
    answer = next;
    S.noteTabIcons(tab, { webContentsId: 1, url, icons: [`${new URL(url).origin}/i.png`], isolated });
    await settle();
  };
  const KEY = "codara.browser.siteIcons";

  test("one icon per site, shown for its other tabs and never for another site", async () => {
    await note("a", `${PAGE}?token=abc`, icon("ACME", "dark"));
    assert.deepEqual(S.siteIconFor("a", PAGE, false), icon("ACME", "dark"));
    assert.deepEqual(S.siteIconFor("other", "https://acme.example/", false), icon("ACME", "dark"));
    assert.equal(S.siteIconFor("a", "https://beta.example/", false), null);
    assert.equal(S.siteIconFor("a", "file:///tmp/a.html", false), null);
    assert.deepEqual(JSON.parse(items.get(KEY)), [["https://acme.example", "data:image/png;base64,ACME", "dark"]]);
    // The same addresses again, from another tab, ask for nothing.
    const before = asked.length;
    await note("b", PAGE, icon("ELSE"));
    assert.equal(asked.length, before);
  });

  test("a logged-out tab's icon is its own and is not stored", async () => {
    await note("out", "https://private.example/", icon("SECRET"), true);
    assert.deepEqual(S.siteIconFor("out", "https://private.example/", true), icon("SECRET"));
    assert.equal(S.siteIconFor("other", "https://private.example/", false), null);
    assert.equal(S.siteIconFor("out2", PAGE, true), null);
    assert.ok(!items.get(KEY).includes("private.example"));
  });

  test("a page that changes its icon all the time is asked once per pause, for the last one", async () => {
    const before = asked.length;
    answer = icon("SPIN");
    for (let frame = 0; frame < 50; frame += 1) S.noteTabIcons("spin", { webContentsId: 1, url: "https://spin.example/", icons: [`https://spin.example/${frame}.png`], isolated: false });
    await settle();
    assert.equal(asked.length, before + 2);
    assert.deepEqual(asked.at(-1).icons, ["https://spin.example/49.png"]);
    await settle();
  });

  test("the store is bounded, and clearing empties it", async () => {
    for (let site = 0; site < 130; site += 1) await note(`t${site}`, `https://s${site}.example/`, icon(`S${site}`));
    assert.equal(JSON.parse(items.get(KEY)).length, 100);
    await note("big", "https://big.example/", icon("B".repeat(20_000)));
    assert.ok(!items.get(KEY).includes("big.example"));
    S.clearSiteIcons();
    assert.equal(items.has(KEY), false);
    assert.equal(S.siteIconFor(null, "https://s129.example/", false), null);
    assert.deepEqual(S.siteIconFor("t129", "https://s129.example/", false), icon("S129"));
  });

  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAILED - ${name}\n`, error);
    }
  }
  if (failed) process.exit(1);
})();
