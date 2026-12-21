// Exercise the real child process through the gated handler's native-dialog boundary.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

async function main() {
  const bundle = await esbuild.build({
    entryPoints: [path.join(__dirname, "../src/main/notebook-ipc.ts")],
    bundle: true, platform: "node", format: "cjs", write: false, external: ["electron", "./fs-sandbox"],
    alias: { "@shared": path.join(__dirname, "../src/shared") },
  });
  const app = new EventEmitter();
  const sender = new EventEmitter();
  let confirm = async () => ({ response: 0 });
  let prompts = 0;
  const electron = {
    app, BrowserWindow: { fromWebContents: () => ({}) },
    dialog: { showMessageBox: (...args) => { prompts++; return confirm(...args); } },
  };
  const exports = {};
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    id => id === "electron" ? electron : id === "./fs-sandbox" ? { assertAllowedReadPathResolved: async () => {} } : require(id),
    { set exports(value) { Object.assign(exports, value); } }, exports,
  );
  const handlers = {};
  exports.registerNotebookIpc((channel, listener) => { handlers[channel] = listener; });
  const dir = mkdtempSync(path.join(os.tmpdir(), "notebook-kernel-"));
  const file = path.join(dir, "math.ipynb");
  writeFileSync(file, JSON.stringify({ nbformat: 4, cells: [] }));
  const request = { session: randomUUID(), path: file };
  const run = (code, extra) => handlers["notebook:run"]({ sender }, { ...request, code, ...extra });
  const stop = () => handlers["notebook:stop"]({ sender }, request);
  try {
    assert.equal(prompts, 0);
    await assert.rejects(run("1", { path: "ssh://example/work.ipynb" }), /local notebook/);
    await assert.rejects(run("1", { session: "invalid" }), /local notebook/);
    await assert.rejects(run("1", { path: path.join(dir, "missing.ipynb") }), /existing local/);
    assert.equal(prompts, 0);
    await assert.rejects(run("1"), /cancelled/);
    assert.equal(prompts, 1);
    let resolveDialog;
    const displayed = new Promise(resolve => {
      confirm = async () => {
        resolve();
        return new Promise(answer => { resolveDialog = answer; });
      };
    });
    const waiting = run("1");
    await displayed;
    await assert.rejects(run("2"), /already running/);
    stop();
    resolveDialog({ response: 1 });
    await assert.rejects(waiting, /cancelled/);
    confirm = async () => ({ response: 1 });
    process.env.FAKE_NOTEBOOK_PRIVATE = "synthetic";
    const first = await run("import os, sys\nx = 20\nprint('hello')\nprint('warn', file=sys.stderr)\n(x + 1, os.getenv('FAKE_NOTEBOOK_PRIVATE'), sys.flags.isolated)");
    assert.equal(first.executionCount, 1);
    assert.deepEqual(first.outputs.map(o => o.text || o.data["text/plain"]), ["hello\n", "warn\n", "(21, None, 1)"]);
    assert.equal(prompts, 3);
    const second = await run("x * 2");
    assert.equal(second.executionCount, 2);
    assert.equal(second.outputs[0].data["text/plain"], "40");
    const error = await run("1 / 0");
    assert.equal(error.failed, true);
    assert.equal(error.outputs[0].ename, "ZeroDivisionError");
    const broken = await run("class Broken(Exception):\n    def __str__(self): raise ValueError()\nraise Broken()");
    assert.equal(broken.outputs[0].evalue, "Cannot format this exception");
    assert.equal((await run("x")).outputs[0].data["text/plain"], "20");
    const large = await run("print('x' * 100000)");
    assert.ok(large.outputs[0].text.length <= 65536 && large.outputs[1].text.includes("truncated"));
    const sleeping = run("import time\ntime.sleep(10)");
    stop();
    await assert.rejects(sleeping, /stopped/);
    assert.equal(prompts, 3);
    assert.equal((await run("'x' in globals()")).outputs[0].data["text/plain"], "False");
    assert.equal(prompts, 4);
    const closing = run("import time\ntime.sleep(10)");
    sender.emit("render-process-gone");
    await assert.rejects(closing, /stopped/);
    console.log("PASS notebook consent, cancellation, local Python state, output bounds and renderer cleanup");
  } finally {
    app.emit("will-quit");
    delete process.env.FAKE_NOTEBOOK_PRIVATE;
    rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
