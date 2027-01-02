// The simulator panel: what main sends its window and when it lets go of the
// device (src/main/devices/panel.ts), and how the mouse and keys over the
// phone become touches and keys (simulatorInput.ts).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { waitUntil } = require("./wait-until.cjs");

const ROOT = path.resolve(__dirname, "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "codara-simulator-"));
const outfile = path.join(out, "simulator.cjs");
esbuild.buildSync({
  stdin: {
    contents: `
      export { DeviceService } from "./src/main/devices/service";
      export { SimulatorPanel, PANEL_KEY } from "./src/main/devices/panel";
      export * from "./src/renderer/src/components/simulator/simulatorInput";
    `,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile, alias: { "@shared": path.join(ROOT, "src/shared") }, logLevel: "error",
});
const { DeviceService, SimulatorPanel, PANEL_KEY, Finger, Typing, toPicture, toShown, deviceKey } = require(outfile);

const ID = "android:x";
const agent = { key: "pane:a", alive: () => true };

function rig(patience) {
  const log = [];
  const sent = [];
  const streams = [];
  const gone = [];
  const session = {
    device: { id: ID, name: "Fake", platform: "android", machine: null, running: true }, startedHere: true,
    async watch(onFrame, onEnd) {
      const stream = { onFrame, onEnd, open: true };
      streams.push(stream);
      return () => { stream.open = false; };
    },
    turned: () => false,
    async touch(phase, at) { log.push(`${phase} ${at.x},${at.y}`); },
    onGone: (listener) => gone.push(listener),
    async shutDown() { log.push("shut down"); },
    async close() { log.push("close"); },
  };
  const service = new DeviceService([{ platform: "android", list: async () => ({ devices: [] }), open: async () => session }]);
  const panel = new SimulatorPanel(service, (event) => sent.push(event), patience);
  return { log, sent, streams, gone, service, panel };
}

const tests = {
  async "a panel that falls behind gets no more frames until it caught up, then a new key frame"() {
    const { panel, streams, sent, service } = rig();
    await panel.open(ID);
    await panel.watch(true);
    for (let n = 0; n < 100; n += 1) streams[0].onFrame({ data: new Uint8Array([n]), key: n === 0 });
    assert.equal(sent.length, 30, "nothing waits in main");
    assert.equal(streams[0].open, false);
    panel.seen(10);
    assert.equal(streams.length, 1, "still behind");
    panel.seen(10);
    await waitUntil(() => streams.length === 2);
    streams[1].onFrame({ data: new Uint8Array([0]), key: true });
    assert.deepEqual([sent.length, sent.at(-1).key], [31, true]);
    await panel.watch(false);
    assert.equal(streams[1].open, false, "a hidden panel watches nothing");
    await service.closeAll();
  },

  async "a stream that never shows anything is said to have stopped"() {
    const { panel, streams, sent, service } = rig(1);
    await panel.open(ID);
    await panel.watch(true);
    await waitUntil(() => sent.length === 1);
    assert.deepEqual([sent[0].type, streams[0].open], ["stopped", false]);
    await service.closeAll();
  },

  async "closing the panel lets go of the device only for the panel"() {
    const { panel, log, service, streams } = rig();
    await service.open(ID, agent);
    await panel.open(ID);
    await panel.watch(true);
    await panel.letGo();
    assert.equal(streams[0].open, false);
    assert.deepEqual([service.owners(ID), log], [["pane:a"], []]);
    await panel.open(ID);
    await service.close(ID, "pane:a");
    assert.deepEqual([service.owners(ID), log], [[PANEL_KEY], []]);
    panel.windowGone();
    await waitUntil(() => log.length === 1);
    assert.deepEqual(log, ["close"], "a reloaded or crashed window holds nothing");
  },

  async "a panel closed while its device starts does not keep it"() {
    const { panel, log, service } = rig();
    const opening = panel.open(ID);
    await panel.letGo();
    await opening;
    assert.deepEqual([service.owners(ID), log], [[], ["close"]]);
  },

  async "turning off a device an agent uses needs a second yes"() {
    const { panel, log, service } = rig();
    await service.open(ID, agent);
    await panel.open(ID);
    assert.equal(await panel.turnOff(false), "in-use");
    assert.deepEqual(log, []);
    assert.equal(await panel.turnOff(true), null);
    assert.deepEqual([service.owners(ID), log], [[], ["shut down", "close"]]);
  },

  async "the panel hears when its device goes away and when an agent taps on it"() {
    const { panel, sent, gone, service } = rig();
    service.acted({ id: ID, action: "tap", from: { x: 0, y: 0 }, to: { x: 0, y: 0 } });
    assert.deepEqual(sent, [], "not its device");
    await panel.open(ID);
    service.acted({ id: ID, action: "tap", from: { x: 0, y: 0 }, to: { x: 0, y: 0 } });
    await waitUntil(() => sent.length === 1);
    assert.deepEqual([sent[0].type, sent[0].turned], ["agent", false]);
    for (const listener of gone) listener();
    assert.equal(sent.at(-1).type, "gone");
  },

  "a turned iPhone: points turn with the picture, and back"() {
    // The top left of the phone as it is shown lies at the bottom left of its picture.
    assert.deepEqual(toPicture({ x: 0, y: 0 }, true), { x: 0, y: 1 });
    assert.deepEqual(toPicture({ x: 1, y: 0.25 }, true), { x: 0.25, y: 0 });
    assert.deepEqual(toShown(toPicture({ x: 0.75, y: 0.25 }, true), true), { x: 0.75, y: 0.25 });
    assert.deepEqual(toPicture({ x: 0.75, y: 0.25 }, false), { x: 0.75, y: 0.25 });
  },

  "a drag sends the last point of each drawn frame, and the wheel is a drag the other way"() {
    const touches = [];
    const frames = [];
    const finger = new Finger((phase, at) => touches.push(`${phase} ${at.x.toFixed(2)},${at.y.toFixed(2)}`), (run) => frames.push(run));
    finger.down({ x: 0, y: 0 });
    finger.move({ x: 0.1, y: 0.1 });
    finger.move({ x: 0.2, y: 0.2 });
    frames.shift()();
    finger.move({ x: 0.3, y: 0.3 });
    finger.up();
    frames.shift()();
    assert.deepEqual(touches.splice(0), ["down 0.00,0.00", "move 0.20,0.20", "move 0.30,0.30", "up 0.30,0.30"]);
    finger.scroll({ x: 0.5, y: 0.99 }, { x: 0, y: 0.25 });
    finger.scroll({ x: 0.5, y: 0.99 }, { x: 0, y: 0.25 });
    finger.up();
    assert.deepEqual(touches, ["down 0.50,0.90", "move 0.50,0.40", "up 0.50,0.40"]);
  },

  async "typing keeps its order, goes together while the device is busy, and leaves shortcuts alone"() {
    const sent = [];
    const answers = [];
    const typing = new Typing((next) => { sent.push(next.text ?? next.key); return new Promise((resolve) => answers.push(resolve)); });
    for (const letter of "abc") typing.text(letter);
    typing.key("enter", false);
    typing.key("enter", true);
    typing.text("d");
    while (sent.length < 4) {
      const before = sent.length;
      answers.shift()();
      await waitUntil(() => sent.length > before);
    }
    assert.deepEqual(sent, ["a", "bc", "enter", "d"]);
    const key = { key: "Enter", ctrlKey: false, metaKey: false, altKey: false };
    assert.equal(deviceKey(key), "enter");
    assert.equal(deviceKey({ ...key, ctrlKey: true }), null);
  },
};

(async () => {
  try {
    for (const [name, test] of Object.entries(tests)) {
      await test();
      console.log(`ok  ${name}`);
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
