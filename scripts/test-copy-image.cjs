// Copy image (copyImage.ts): what goes on the clipboard and when it refuses.
//
//   node scripts/test-copy-image.cjs
//
// Pinned: a PNG goes on as its own bytes, with nothing decoded or drawn;
// another type is drawn and encoded to a PNG; a picture of any type over the
// pixel cap is refused (before its file is read when the viewer knows its
// size, from its header for a PNG, and after decoding as a backstop); a read
// that fails rejects; a copy still running after a moment says "Copying..."
// on View until its result replaces it. The browser's clipboard, decoder and canvas are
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
  const { copyImageFile, copyingNoticeAfter, copyWithNotice } = await load();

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

  // What View says: a copy done in a moment says only how it went; a slower
  // one (a 39-megapixel PNG takes 1.2 to 3.4 s) says "Copying..." first, for
  // as long as the copy runs, then how it went.
  const after = (ms) => new Promise((done) => setTimeout(done, ms));
  const notices = () => {
    const said = [];
    return { said, say: (text, ok, ms) => said.push(ms === undefined ? [text, ok] : [text, ok, ms]) };
  };

  await test("a copy done in a moment says only Copied, or Copy failed", async () => {
    const quick = notices();
    await copyWithNotice(Promise.resolve(), quick.say, 50);
    await after(100);
    assert.deepEqual(quick.said, [["Copied", true]]);
    const refused = notices();
    await copyWithNotice(Promise.reject(new Error("picture too large to copy")), refused.say, 50);
    await after(100);
    assert.deepEqual(refused.said, [["Copy failed", false]]);
  });

  await test("a slow copy says Copying... until its result takes its place", async () => {
    for (const [settle, result] of [
      [(done) => done(), ["Copied", true]],
      [(_done, fail) => fail(new Error("clipboard refused")), ["Copy failed", false]],
    ]) {
      const slow = notices();
      let finish;
      let fail;
      const copy = new Promise((done, reject) => {
        finish = done;
        fail = reject;
      });
      const running = copyWithNotice(copy, slow.say, 20);
      await after(80);
      // Held for far longer than the copy may take, so it does not drop back to View mid-copy.
      assert.equal(slow.said.length, 1);
      assert.deepEqual(slow.said[0].slice(0, 2), ["Copying...", false]);
      assert.ok(slow.said[0][2] >= 10_000);
      settle(finish, fail);
      await running;
      assert.deepEqual(slow.said.slice(1), [result]);
    }
  });

  await test("a picture over 10 megapixels says Copying... at once, before the copy can hold the thread", async () => {
    assert.equal(copyingNoticeAfter({ w: 7680, h: 5078 }), 0);
    assert.equal(copyingNoticeAfter({ w: 4000, h: 2500 }), 400);
    assert.equal(copyingNoticeAfter(SMALL), 400);
    const large = notices();
    let finish;
    const running = copyWithNotice(new Promise((done) => (finish = done)), large.say, copyingNoticeAfter({ w: 7680, h: 5078 }));
    assert.equal(large.said.length, 1, "said in the same turn as the click");
    assert.deepEqual(large.said[0].slice(0, 2), ["Copying...", false]);
    finish();
    await running;
    await after(50);
    assert.deepEqual(large.said.slice(1), [["Copied", true]]);
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
