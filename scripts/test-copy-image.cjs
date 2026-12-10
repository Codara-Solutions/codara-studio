// Copy image (copyImage.ts): what goes on the clipboard and when it refuses.
//
//   node scripts/test-copy-image.cjs
//
// Pinned: a PNG goes on as its own bytes, with nothing decoded or drawn;
// another type is drawn and encoded to a PNG; a picture of any type over the
// pixel cap is refused (before its file is read when the viewer knows its
// size, from its header for a PNG, and after decoding as a backstop); a read
// that fails rejects. The browser's clipboard, decoder and canvas are
// stand-ins here; tests/e2e/viewer-media-rows.spec.ts copies a real picture.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const FILE = path.join(ROOT, "src", "renderer", "src", "components", "file-preview", "copyImage.ts");

async function load() {
  const out = await esbuild.build({
    entryPoints: [FILE],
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

// A PNG's signature and IHDR chunk, enough for its header to say its size.
function png(width, height) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}
const PNG = png(6000, 4000);
const SMALL = { w: 640, h: 480 };
const HUGE = { w: 10_000, h: 8_000 };
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);

// Stand-ins for the browser: what was decoded, which canvases were made, and
// what the clipboard was finally given.
function browser({ width = 10, height = 10 } = {}) {
  const seen = { decoded: 0, canvases: [], closed: 0, written: null };
  global.ClipboardItem = class {
    constructor(items) {
      this.items = items;
    }
  };
  // Node has a navigator of its own, which plain assignment does not replace.
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        async write([item]) {
          seen.written = await item.items["image/png"];
        },
      },
    },
  });
  global.createImageBitmap = async () => {
    seen.decoded += 1;
    return { width, height, close: () => (seen.closed += 1) };
  };
  global.OffscreenCanvas = class {
    constructor(w, h) {
      seen.canvases.push([w, h]);
    }
    getContext() {
      return { drawImage() {} };
    }
    async convertToBlob({ type }) {
      return new Blob(["encoded"], { type });
    }
  };
  return seen;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

async function main() {
  const { copyImageFile } = await load();

  await test("a PNG goes on the clipboard as its own bytes, nothing decoded or drawn", async () => {
    const seen = browser({ width: 6000, height: 4000 });
    await copyImageFile("/work/big.png", async () => PNG, { w: 6000, h: 4000 });
    assert.equal(seen.decoded, 0);
    assert.deepEqual(seen.canvases, []);
    assert.equal(seen.written.type, "image/png");
    assert.deepEqual(new Uint8Array(await seen.written.arrayBuffer()), PNG);
  });

  await test("only the bytes of the view go, not the rest of the buffer it is a slice of", async () => {
    const pool = new Uint8Array(64).fill(7);
    pool.set(PNG, 16);
    const slice = pool.subarray(16, 16 + PNG.length);
    const seen = browser();
    await copyImageFile("/work/pooled.png", async () => slice, SMALL);
    assert.deepEqual(new Uint8Array(await seen.written.arrayBuffer()), PNG);
  });

  await test("another type is drawn and encoded to a PNG", async () => {
    const seen = browser({ width: 640, height: 480 });
    await copyImageFile("/work/photo.jpg", async () => JPEG, SMALL);
    assert.equal(seen.decoded, 1);
    assert.deepEqual(seen.canvases, [[640, 480]]);
    assert.equal(seen.closed, 1);
    assert.equal(seen.written.type, "image/png");
    assert.equal(await seen.written.text(), "encoded");
  });

  await test("a picture the viewer knows is over 40 megapixels is refused before its file is read", async () => {
    for (const file of ["/work/huge.png", "/work/huge.jpg"]) {
      const seen = browser({ width: 10_000, height: 8_000 });
      let reads = 0;
      await assert.rejects(
        copyImageFile(
          file,
          async () => {
            reads += 1;
            return JPEG;
          },
          HUGE,
        ),
      );
      assert.equal(reads, 0, file);
      assert.equal(seen.decoded, 0, file);
      assert.equal(seen.written, null, file);
    }
  });

  await test("a PNG whose header says it is over 40 megapixels is refused, nothing decoded", async () => {
    const seen = browser({ width: 10_000, height: 8_000 });
    await assert.rejects(copyImageFile("/work/huge.png", async () => png(10_000, 8_000), SMALL));
    assert.equal(seen.decoded, 0);
    assert.equal(seen.written, null);
  });

  await test("another type that decodes to over 40 megapixels is refused before any canvas", async () => {
    const seen = browser({ width: 10_000, height: 8_000 });
    await assert.rejects(copyImageFile("/work/huge.jpg", async () => JPEG, SMALL));
    assert.deepEqual(seen.canvases, []);
    assert.equal(seen.closed, 1, "the decoded picture is released");
  });

  await test("a read that fails rejects", async () => {
    browser();
    await assert.rejects(
      copyImageFile("/work/gone.png", async () => {
        throw new Error("file too large to read");
      }, SMALL),
    );
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
