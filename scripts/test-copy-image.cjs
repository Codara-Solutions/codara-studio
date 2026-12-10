// Copy image (copyImage.ts): what goes on the clipboard and when it refuses.
//
//   node scripts/test-copy-image.cjs
//
// Pinned: a PNG goes on as its own bytes, with nothing decoded or drawn (a
// large PNG must not stall the window); another type is drawn and encoded to
// a PNG; a picture over the pixel cap is refused before any canvas is made;
// a read that fails rejects. The browser's clipboard, decoder and canvas are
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

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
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
    const seen = browser({ width: 10_000, height: 8_000 });
    await copyImageFile("/work/big.png", async () => PNG);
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
    await copyImageFile("/work/pooled.png", async () => slice);
    assert.deepEqual(new Uint8Array(await seen.written.arrayBuffer()), PNG);
  });

  await test("another type is drawn and encoded to a PNG", async () => {
    const seen = browser({ width: 640, height: 480 });
    await copyImageFile("/work/photo.jpg", async () => JPEG);
    assert.equal(seen.decoded, 1);
    assert.deepEqual(seen.canvases, [[640, 480]]);
    assert.equal(seen.closed, 1);
    assert.equal(seen.written.type, "image/png");
    assert.equal(await seen.written.text(), "encoded");
  });

  await test("a picture over 40 megapixels that is not a PNG is refused before any canvas", async () => {
    const seen = browser({ width: 10_000, height: 8_000 });
    await assert.rejects(copyImageFile("/work/huge.jpg", async () => JPEG));
    assert.deepEqual(seen.canvases, []);
    assert.equal(seen.closed, 1, "the decoded picture is released");
  });

  await test("a read that fails rejects", async () => {
    browser();
    await assert.rejects(
      copyImageFile("/work/gone.png", async () => {
        throw new Error("file too large to read");
      }),
    );
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
