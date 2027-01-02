#!/usr/bin/env node
"use strict";

// codara_request_secret from the socket handler to the env file, with the real
// handler, card store, IPC registration and phone projection. Only Electron
// and the app's state are stand-ins, and they record all they are given.
//
// Invariant: what the user types reaches the named file and nothing else: not
// the tool result, the saved chat, the log, what main sends to the window, a
// notification or the phone. Every other case is about that file staying
// intact and private.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { waitUntil } = require("./wait-until.cjs");

const SRC = path.join(__dirname, "..", "src");
const VALUE = "FAKE_sk_canary 7f3a$&#\"x\"";
const world = { workspaces: [], sent: [], logs: [], published: [] };

const STUBS = {
  "main-window-trust": `export const getTrustedMainWindow = () => ({ webContents: { isDestroyed: () => false, send: (...args) => world.sent.push(args) } });`,
  "remote-git": `export const runRemoteGit = () => { throw new Error("remote"); };`,
  storage: `export const loadState = async () => ({ workspaces: world.workspaces });`,
  notify: `export const publish = (input) => world.published.push(input); export const paneSourceKey = (id) => "pane:" + id;`,
  "file-log": `export const logMain = (...args) => world.logs.push(args);`,
  "terminal-agent-notify": `export const terminalPanePlacement = () => ({ workspaceId: "w", tabId: "t" });`,
  "agent-session-registry": `export const latestSessionStart = () => null;`,
  "codara-home": `export const codaraHome = () => process.env.CODARA_HOME_DIR;`,
  "fs-sandbox": `export const assertAllowedReadPathResolved = async () => {};`,
  "workspace-status": `export const callerWorkspace = async () => ({ workspaceId: "w", by: { label: "Claude" } });`,
};

async function build() {
  const { outputFiles } = await esbuild.build({
    stdin: { resolveDir: SRC, loader: "ts", contents: `
      export { secretTools } from "./main/preview-tools/secret";
      export { requestSecret } from "./main/secret-request/requests";
      export { keepKeysFromFrames, setSecretHeld } from "./main/secret-request/open";
      export { setEnvValue, secretValueProblem } from "./main/secret-request/env-text";
      export { registerChatVisualsIpc } from "./main/chat-visuals/ipc";
      export { listVisuals } from "./main/chat-visuals/store";
      export { forPhone } from "./main/remote-access/engine-chats";` },
    bundle: true, write: false, platform: "node", format: "cjs", logLevel: "error", external: ["electron"],
    alias: { "@shared": path.join(SRC, "shared") },
    plugins: [{ name: "stand-ins", setup(builder) {
      builder.onResolve({ filter: /^\.\.?\// }, ({ path: name }) => {
        const key = name.split("/").pop();
        return Object.hasOwn(STUBS, key) ? { path: key, namespace: "stand-in" } : undefined;
      });
      builder.onLoad({ filter: /.*/, namespace: "stand-in" }, ({ path: key }) => ({ contents: STUBS[key], loader: "js" }));
    } }],
  });
  const compiled = { exports: {} };
  new Function("module", "exports", "require", "world", outputFiles[0].text)(compiled, compiled.exports, require, world);
  return compiled.exports;
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });

function everyFile(folder) {
  return fs.readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

function envText({ setEnvValue, secretValueProblem }) {
  const old = "# keys\r\nexport API_KEY = 'old' # mine\r\nOTHER=1\r\nAPI_KEY_2=x\r\nAPI_KEY=abc#def\r\n";
  assert.equal(setEnvValue(old, "API_KEY", "FAKE_new"),
    "# keys\r\nexport API_KEY = FAKE_new # mine\r\nOTHER=1\r\nAPI_KEY_2=x\r\nAPI_KEY=FAKE_new\r\n", "only NAME changes, all of its old value goes");
  const spaces = `A=x${" ".repeat(80_000)}y\n`;
  const began = performance.now();
  assert.equal(setEnvValue(spaces, "K", "FAKE_1"), `${spaces}K=FAKE_1\n`);
  assert.ok(performance.now() - began < 1_000, "a long run of spaces does not hold main up");
  const pem = "PEM=\"a\nAPI_KEY=inside\nb\"\n";
  assert.equal(setEnvValue(pem, "API_KEY", "FAKE_1"), `${pem}API_KEY=FAKE_1\n`, "a line inside another value is not an assignment");
  assert.equal(setEnvValue("# API_KEY=x\nA=1", "API_KEY", "FAKE_1"), "# API_KEY=x\nA=1\nAPI_KEY=FAKE_1\n");
  assert.equal(setEnvValue("API_KEY=\nB=2\n", "API_KEY", "FAKE_$&$1"), "API_KEY='FAKE_$&$1'\nB=2\n");

  for (const [before, after] of [["K= # c", "K=FAKE_1 # c"], ["K='a'#c", "K=FAKE_1 #c"], ["K=\"a\" # c", "K=FAKE_1 # c"], ["K=#c", "K=FAKE_1 #c"]]) {
    assert.equal(setEnvValue(`${before}\nB=2\n`, "K", "FAKE_1"), `${after}\nB=2\n`, "the comment stays a comment");
  }

  for (const value of ["FAKE_plain-1./+=", "FAKE a b", "FAKE_#$`\"!*", "FAKE_it's", "FAKE_\\n", " FAKE_edge "]) {
    assert.equal(secretValueProblem(value), null, value);
    const line = setEnvValue("", "K", value);
    if (process.platform === "win32") continue;
    assert.equal(execFileSync("sh", ["-c", `${line}printf %s "$K"`], { encoding: "utf8" }), value, "a shell reads back the same value");
  }
  for (const value of ["", "  ", "FAKE_a\nB=1", "FAKE_\0", "FAKE_'$x", "FAKE_end\\", 7]) assert.ok(secretValueProblem(value), String(value));
}

// A frame learns nothing even before the window has handled the click on the box.
function frameKeys({ keepKeysFromFrames, setSecretHeld }) {
  const contents = Object.assign(new EventEmitter(), { focusedFrame: { parent: {} } });
  keepKeysFromFrames(contents);
  const kept = () => {
    let prevented = false;
    contents.emit("before-input-event", { preventDefault: () => { prevented = true; } });
    return prevented;
  };
  assert.equal(kept(), false, "a page gets its keys while no secret is asked for");
  for (const held of ["shown", "typed"]) {
    setSecretHeld(held);
    assert.equal(kept(), true, held);
  }
  contents.focusedFrame = { parent: null };
  assert.equal(kept(), false, "Studio itself gets its keys");
  contents.focusedFrame = { parent: {} };
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(kept(), false, "a reloaded window has no box");
}

async function main() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-secret-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "work");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  process.env.CODARA_HOME_DIR = home;
  world.workspaces = [{ id: "w", cwd: workspace }];
  const printed = [];
  for (const method of ["log", "info", "warn", "error"]) {
    const real = console[method];
    console[method] = (...args) => { printed.push(args); real(...args); };
  }
  try {
    const main = await build();
    envText(main);
    frameKeys(main);

    const handlers = new Map();
    main.registerChatVisualsIpc((channel, listener) => handlers.set(channel, listener));
    const answer = (id, value) => handlers.get("chatVisuals:answerSecret")({}, id, value);
    const results = [];
    const ask = async (params, signal) => {
      const seen = world.sent.length;
      const result = main.secretTools["secret.request"].run(
        { name: "API_KEY", reason: "To call the API.", callerPaneId: "p", ...params }, "secret.request", { signal });
      result.catch(() => {});
      let over = false;
      result.finally(() => { over = true; }).catch(() => {});
      await waitUntil(() => over || world.sent.length > seen);
      return { result: result.then((value) => { results.push(value); return value; }), visual: world.sent[seen]?.[1].visual };
    };
    const refused = async (params, message) => {
      const before = world.sent.length;
      const { result } = await ask(params);
      assert.equal(world.sent.length, before, `a refused request shows no card: ${JSON.stringify(params)}`);
      await assert.rejects(result, message);
    };

    const forged = await ask({ file: path.join(workspace, ".env"), runId: "another" });
    assert.equal((await forged.result).reason, "not_in_codara", "a run has no pane of its own to ask in");
    assert.equal(world.sent.length, 0);
    git(workspace, "init", "-q");
    fs.writeFileSync(path.join(workspace, ".gitignore"), ".env\n.env.link\n.env.held\n.env.ours\n");
    const env = path.join(workspace, ".env");
    fs.writeFileSync(env, "A=1\nAPI_KEY=old\n", { mode: 0o644 });

    // Saved: the value is in the file, and the agent waited for it.
    const saved = await ask({ file: env, link: "https://example.com/keys" });
    assert.deepEqual([saved.visual.card.file, saved.visual.card.shown], [env, ".env"]);
    const open = () => handlers.get("chatVisuals:openSecrets")({});
    assert.deepEqual(await open(), [saved.visual.id]);
    assert.deepEqual(await answer(saved.visual.id, "FAKE_sk_canary\nB=2"), { ok: false, error: "Only a value on one line can be saved here." });
    assert.deepEqual(await answer(saved.visual.id, VALUE), { ok: true });
    assert.equal((await saved.result).saved, true);
    assert.equal(fs.readFileSync(env, "utf8"), `A=1\nAPI_KEY='${VALUE}'\n`);
    if (process.platform !== "win32") assert.equal(fs.statSync(env).mode & 0o777, 0o600);
    assert.equal((await answer(saved.visual.id, VALUE)).gone, true, "a second answer writes nothing");
    assert.deepEqual(await open(), []);

    // A write that fails answers without the value, and the card stays open.
    if (process.platform !== "win32" && process.getuid() !== 0) {
      const closed = await ask({ file: env });
      fs.chmodSync(workspace, 0o500);
      const failure = await answer(closed.visual.id, VALUE);
      fs.chmodSync(workspace, 0o700);
      assert.match(failure.error, /could not be written/);
      assert.deepEqual(await answer(closed.visual.id, null), { ok: true });
      assert.equal((await closed.result).reason, "skipped");
    }

    // Skip, and an agent that stops waiting: the file stays as it is.
    const before = fs.readFileSync(env);
    const skipped = await ask({ file: env });
    await answer(skipped.visual.id, null);
    assert.equal((await skipped.result).reason, "skipped");
    const stop = new AbortController();
    const left = await ask({ file: env, reason: "To test \u{1f469}\u200d\u{1f4bb}\u2764\ufe0f \u845b\u{e0100}." }, stop.signal);
    stop.abort();
    assert.equal((await left.result).reason, "no_answer");
    assert.equal((await answer(left.visual.id, VALUE)).gone, true);
    assert.deepEqual(fs.readFileSync(env), before);

    // Git: tracked although ignored, and not ignored at all.
    fs.writeFileSync(path.join(workspace, ".env.held"), "A=1\n");
    git(workspace, "add", "-f", ".env.held");
    await refused({ file: path.join(workspace, ".env.held") }, /Git tracks/);
    await refused({ file: path.join(workspace, ".env.local") }, /Git tracks .* or would upload it/);
    await refused({ file: path.join(workspace, "run.sh") }, /not an env file/);
    await refused({ file: path.join(workspace, "none", ".env") }, /does not exist/);
    await refused({ file: env, reason: "To send\u200e mail." }, /cannot be seen/);
    await refused({ file: path.join(workspace, "\u200b.env") }, /hide what it is/);
    for (const mark of ["\u3164", "\u2800", "\ufe0f", "\u{e0100}"]) {
      await refused({ file: path.join(workspace, `a${mark}.env`) }, /hide what it is/);
      await refused({ file: env, link: `https://example.com/${mark}` }, /https/);
    }
    await refused({ file: env, reason: "To send\u3164 mail." }, /cannot be seen/);
    await refused({ file: env, name: "A=B" }, /variable name/);
    await refused({ file: env, link: "file:///etc/passwd" }, /https/);

    // A link: the card names the real file and says it is outside.
    if (process.platform !== "win32") {
      const shared = path.join(root, "shared.env");
      const link = path.join(workspace, ".env.link");
      fs.symlinkSync(shared, link);
      await refused({ file: link }, /link to nothing/);
      for (const [at, mark] of [..."\u202e\u200e\u200f\u061c\u200b"].entries()) {
        const disguised = path.join(root, `${mark}folder`);
        fs.mkdirSync(disguised);
        fs.symlinkSync(disguised, path.join(workspace, `plain${at}`));
        await refused({ file: path.join(workspace, `plain${at}`, ".env") }, /hide what it is/);
      }
      fs.writeFileSync(shared, "");
      const linked = await ask({ file: link });
      assert.deepEqual([linked.visual.card.file, linked.visual.card.shown, linked.visual.card.outside], [shared, shared, true]);
      // Turned around after the card was shown.
      fs.unlinkSync(link);
      fs.symlinkSync(env, link);
      assert.match((await answer(linked.visual.id, VALUE)).error, /another file/);
      fs.unlinkSync(link);
      fs.symlinkSync(shared, link);
      assert.deepEqual(await answer(linked.visual.id, VALUE), { ok: true });
      await linked.result;
      assert.equal(fs.readFileSync(shared, "utf8"), `API_KEY='${VALUE}'\n`);
      assert.ok(fs.lstatSync(link).isSymbolicLink(), "the link stays a link");
      fs.unlinkSync(shared);
    }

    // A card whose agent is gone after a restart.
    const dead = { ...saved.visual, id: "before-restart" };
    assert.match(main.forPhone({ id: "i", turnId: null, at: 1, type: "visual", visual: dead }).text, /was not saved/);

    // Everywhere else. The names prove each record was really looked at.
    const visuals = await main.listVisuals({ paneId: "p" });
    const phone = visuals.map((visual) => main.forPhone({ id: "i", turnId: null, at: 1, type: "visual", visual }));
    assert.ok(phone.every((item) => item.type === "notice" && !JSON.stringify(item).includes(workspace)), "the phone gets a line of text, no card and no path");
    const records = { results, visuals, phone, sent: world.sent, logs: world.logs, published: world.published, printed };
    for (const [name, record] of Object.entries(records)) {
      const text = JSON.stringify(record);
      if (name !== "printed") assert.match(text, /API_KEY/, `${name} recorded the request`);
      assert.doesNotMatch(text, /sk_canary/, `${name} holds the value`);
    }
    const holders = everyFile(root).filter((file) => fs.readFileSync(file).includes("sk_canary"));
    assert.deepEqual(holders, [env], "one file on disk holds the value, and no temporary one is left");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  process.stdout.write("secret request passed\n");
}

main().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exit(1); });
