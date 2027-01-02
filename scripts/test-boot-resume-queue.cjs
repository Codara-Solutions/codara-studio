// The queue that spaces out the agents a relaunch brings back
// (src/renderer/src/components/Terminal/bootResumeQueue.ts).
//
//   node scripts/test-boot-resume-queue.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ENTRY = path.resolve(__dirname, "..", "src", "renderer", "src", "components", "Terminal", "bootResumeQueue.ts");

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boot-resume-queue-"));
  const outfile = path.join(dir, "queue.cjs");
  await esbuild.build({ entryPoints: [ENTRY], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent" });
  const { createBootResumeQueue, BOOT_RESUME_SLOTS, BOOT_RESUME_HOLD_MS } = require(outfile);
  fs.rmSync(dir, { recursive: true, force: true });

  const setup = () => {
    let now = 0;
    let timers = [];
    const started = [];
    const refused = [];
    const queue = createBootResumeQueue((run, ms) => timers.push({ at: now + ms, run }));
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    return {
      queue, started, refused, flush,
      add: (id, visible = false) => void queue.acquire(id, visible).then((ok) => (ok ? started : refused).push(id)),
      advance: async (ms) => {
        now += ms;
        const due = timers.filter((timer) => timer.at <= now);
        timers = timers.filter((timer) => timer.at > now);
        for (const timer of due) timer.run();
        await flush();
      },
    };
  };

  {
    const t = setup();
    for (let i = 0; i < 7; i += 1) t.add(`p${i}`);
    await t.flush();
    assert.deepEqual(t.started, ["p0", "p1"], "hidden panes start a few at a time");
    assert.equal(BOOT_RESUME_SLOTS, 2);
    await t.advance(BOOT_RESUME_HOLD_MS - 1);
    assert.equal(t.started.length, 2, "a slot is held for the whole launch");
    await t.advance(1);
    assert.deepEqual(t.started, ["p0", "p1", "p2", "p3"], "then the next ones, in order");
    await t.advance(BOOT_RESUME_HOLD_MS);
    await t.advance(BOOT_RESUME_HOLD_MS);
    assert.deepEqual(t.started, ["p0", "p1", "p2", "p3", "p4", "p5", "p6"], "every pane gets its turn");
  }
  {
    const t = setup();
    for (const id of ["v0", "v1", "v2"]) t.add(id, true);
    t.add("hidden");
    await t.flush();
    assert.deepEqual(t.started, ["v0", "v1", "v2"], "panes on screen never wait, and hidden ones wait for them");
    await t.advance(BOOT_RESUME_HOLD_MS);
    assert.deepEqual(t.started, ["v0", "v1", "v2", "hidden"]);
  }
  {
    const t = setup();
    for (const id of ["a", "b", "c", "d", "e"]) t.add(id);
    t.queue.promote("e");
    t.queue.promote("a");
    t.queue.promote("unknown");
    t.queue.cancel("c");
    t.queue.cancel("a");
    await t.flush();
    assert.deepEqual(t.started, ["a", "b", "e"], "a pane that comes on screen stops waiting");
    assert.deepEqual(t.refused, ["c"], "a pane that went away is refused");
    await t.advance(BOOT_RESUME_HOLD_MS);
    assert.deepEqual(t.started, ["a", "b", "e", "d"]);
  }
  {
    const t = setup();
    t.add("a"); t.add("b"); t.add("again"); t.add("again");
    await t.flush();
    assert.deepEqual(t.refused, ["again"], "a pane that mounts again takes over its place");
    await t.advance(BOOT_RESUME_HOLD_MS);
    assert.deepEqual(t.started, ["a", "b", "again"]);
  }
  console.log("boot resume queue checks passed");
}

main().catch((err) => { console.error(err); process.exit(1); });
