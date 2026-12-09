// Where a chat tab was left, and how it is put back.
//
//   node scripts/test-chat-place.cjs
//
// The rules worth pinning:
//
//   - The anchor is the first row reaching below the viewport's top edge,
//     with how far it is scrolled past; rows laid out at zero height (a list
//     hidden with display:none) give no anchor rather than a wrong one.
//   - A place opens again only for the same run, only when the reader was not
//     at the bottom, and only when its row is still in the conversation;
//     otherwise the chat opens at its end as before.
//   - A whiteboard view comes back only for the same run and a usable zoom.
//   - Saving the same place again keeps the same object, so the tab strip
//     does not re-render; saving `undefined` forgets that part.
//
// How the conversation and whiteboard read and save the place, and the
// restore of a row that only shows once the history loads, are proved in the
// running app by tests/e2e/chat-tab-keeps-place.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src", "renderer", "src");

async function load(...segments) {
  const out = await esbuild.build({
    entryPoints: [path.join(SRC, ...segments)],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    external: ["react"],
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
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

(async () => {
  const place = await load("components", "chat", "chat-place.ts");
  const tabView = await load("tabs", "chatTabView.ts");
  const keyAt = (index) => `message:m${index}`;

  test("the anchor is the first row reaching below the top edge", () => {
    const rows = [
      { index: 5, top: 40, bottom: 140 },
      { index: 3, top: -260, bottom: -60 },
      { index: 4, top: -60, bottom: 40 },
    ];
    assert.deepEqual(place.pickScrollAnchor(rows, 0, keyAt), { rowKey: "message:m4", offset: 60 });
  });

  test("a row ending exactly on the top edge is past it", () => {
    const rows = [
      { index: 1, top: -100, bottom: 100 },
      { index: 2, top: 100, bottom: 300 },
    ];
    assert.deepEqual(place.pickScrollAnchor(rows, 100, keyAt), { rowKey: "message:m2", offset: 0 });
  });

  test("a list laid out at zero height, or a row with no item, gives no anchor", () => {
    assert.equal(place.pickScrollAnchor([{ index: 0, top: 0, bottom: 0 }], 0, keyAt), null);
    assert.equal(place.pickScrollAnchor([], 0, keyAt), null);
    assert.equal(place.pickScrollAnchor([{ index: 9, top: 0, bottom: 50 }], 0, () => null), null);
  });

  const keys = ["message:a", "message:b", "message:c"];
  test("a saved place opens on its row with its offset", () => {
    assert.deepEqual(
      place.scrollPlaceLocation({ runId: "run-1", atBottom: false, rowKey: "message:b", offset: 37 }, "run-1", keys),
      { index: 1, align: "start", offset: 37 },
    );
  });

  test("the end wins: at the bottom, another run, a missing row, or nothing saved", () => {
    assert.equal(place.scrollPlaceLocation({ runId: "run-1", atBottom: true }, "run-1", keys), null);
    assert.equal(
      place.scrollPlaceLocation({ runId: "run-2", atBottom: false, rowKey: "message:b", offset: 0 }, "run-1", keys),
      null,
    );
    assert.equal(
      place.scrollPlaceLocation({ runId: "run-1", atBottom: false, rowKey: "message:gone", offset: 0 }, "run-1", keys),
      null,
    );
    assert.equal(place.scrollPlaceLocation(undefined, "run-1", keys), null);
  });

  test("a whiteboard view comes back only for its run and a usable zoom", () => {
    const view = { whiteboard: { runId: "run-1", x: -120.5, y: 48, zoom: 0.62 } };
    assert.deepEqual(place.whiteboardPlace(view, "run-1"), { x: -120.5, y: 48, zoom: 0.62 });
    assert.equal(place.whiteboardPlace(view, "run-2"), null);
    assert.equal(place.whiteboardPlace({ whiteboard: { runId: "run-1", x: 0, y: 0, zoom: 0 } }, "run-1"), null);
    assert.equal(place.whiteboardPlace({ whiteboard: { runId: "run-1", x: NaN, y: 0, zoom: 1 } }, "run-1"), null);
    assert.equal(place.whiteboardPlace(undefined, "run-1"), null);
  });

  test("saving the same place keeps the object; undefined forgets a part", () => {
    const scroll = { runId: "run-1", atBottom: false, rowKey: "message:b", offset: 4 };
    const whiteboard = { runId: "run-1", x: 1, y: 2, zoom: 1 };
    const current = { scroll, whiteboard };
    assert.equal(tabView.mergeChatTabView(current, { scroll: { ...scroll } }), current);
    assert.equal(tabView.mergeChatTabView(current, { whiteboard: undefined }).whiteboard, undefined);
    assert.equal(tabView.mergeChatTabView(current, { whiteboard: undefined }).scroll, scroll);
    const moved = tabView.mergeChatTabView(current, { scroll: { ...scroll, offset: 9 } });
    assert.notEqual(moved, current);
    assert.equal(moved.scroll.offset, 9);
    assert.equal(moved.whiteboard, whiteboard);
    assert.deepEqual(tabView.mergeChatTabView(undefined, { scroll }), { scroll });
    assert.equal(tabView.mergeChatTabView(undefined, { whiteboard: undefined }), undefined);
  });

  console.log(`chat place: ${passed} passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
