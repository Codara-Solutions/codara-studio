#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

async function main(home) {
  const outfile = path.join(home, "checkpoint.cjs");
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, "../src/main/git-discard-checkpoints.ts")],
    outfile, bundle: true, platform: "node", format: "cjs", external: ["./git-ops"],
  });
  fs.writeFileSync(path.join(home, "git-ops.js"), "exports.invalidateGitCache = (cwd) => exports.invalidated = cwd;");
  const { hasDiscardCheckpointTool, listDiscardCheckpoints, restoreDiscardCheckpoint } = require(outfile);
  const repo = path.join(home, "repo $with spaces");
  const bin = path.join(home, ".local", "bin");
  const tool = path.join(bin, "discard-checkpoint");
  const script = path.join(home, "helper");
  const calls = path.join(home, "calls");
  const rows = path.join(home, "rows");
  const id = "ab".repeat(16);
  const row = { id, createdAt: 1797050000000, files: ["src/a b.txt"], restorable: true };
  const workspaces = [{ cwd: repo }];
  const list = () => listDiscardCheckpoints(repo, workspaces);
  const restore = (token) => restoreDiscardCheckpoint(repo, token, workspaces);
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, "discard-checkpoint"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  Object.assign(process.env, { HOME: home, PATH: repo, GIT_DIR: repo, PYTHONPATH: repo, FAKE_VARIABLE: "test" });

  assert.equal(await hasDiscardCheckpointTool(), false, "never found on PATH");
  assert.equal(await list(), null);
  fs.writeFileSync(script, `#!/bin/sh
set -eu
test "$PWD" = "$HOME"
test "$PATH" = "/usr/bin:/bin"
test -z "\${GIT_DIR:-}\${PYTHONPATH:-}\${FAKE_VARIABLE:-}"
printf '%s\\n' "$@" >> "$HOME/calls"
case "$1" in
  list) cat "$HOME/rows" ;;
  restore) [ ! -f "$HOME/refused" ] || { echo private-error >&2; exit 1; } ;;
  *) exit 1 ;;
esac
`, { mode: 0o600 });
  fs.symlinkSync(script, tool);
  assert.equal(await hasDiscardCheckpointTool(), false, "requires an executable");
  fs.chmodSync(script, 0o777);
  assert.equal(await hasDiscardCheckpointTool(), false, "world-writable");
  fs.chmodSync(script, 0o755);
  assert.equal(await hasDiscardCheckpointTool(), true, "user-owned symlink target");
  for (const other of [null, 1, "ssh://example/repo", "relative", home, path.join(repo, ".git"), repo + "/.."]) {
    assert.equal(await listDiscardCheckpoints(other, workspaces), null);
    assert.equal((await restoreDiscardCheckpoint(other, id, workspaces)).ok, false);
  }
  assert.equal(await listDiscardCheckpoints(repo, [{ cwd: repo, remote: {} }]), null);
  assert.equal(await listDiscardCheckpoints(home, [{ cwd: home }]), null, "must have a checkout");
  for (const bad of [null, [id], "--help", id.toUpperCase(), id + "\n", id + ";"]) {
    assert.equal((await restore(bad)).ok, false);
  }
  assert.equal(fs.existsSync(calls), false, "invalid requests never launch the helper");

  fs.writeFileSync(rows, JSON.stringify([{ ...row, privateData: "do not forward" }]));
  assert.deepEqual(await list(), [row]);
  assert.equal(fs.readFileSync(calls, "utf8"), `list\n--repo\n${repo}\n--json\n`);
  assert.equal((await restore("0".repeat(32))).ok, false, "a valid ID must belong to this list");
  fs.writeFileSync(rows, JSON.stringify([{ ...row, restorable: false }]));
  assert.equal((await restore(id)).ok, false, "a checkpoint went stale after display");
  for (const malformed of [
    "bad", "null", "{}", JSON.stringify([row, row]),
    ...[{ restorable: 1 }, { id: "?" }, { createdAt: 1e17 }, { files: [] }, { files: ["/outside"] },
      { files: ["src/../file"] }, { files: ["a\nb"] }].map((fields) => JSON.stringify([{ ...row, ...fields }])),
  ]) {
    fs.writeFileSync(rows, malformed);
    assert.equal(await list(), null);
  }
  assert.ok(!fs.readFileSync(calls, "utf8").includes("restore"));
  fs.writeFileSync(rows, JSON.stringify([row]));
  const results = await Promise.all([restore(id), restore(id)]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(require(path.join(home, "git-ops.js")).invalidated, repo);
  const log = fs.readFileSync(calls, "utf8");
  assert.ok(log.endsWith(`restore\n${id}\n--repo\n${repo}\n`));
  assert.equal(log.match(/restore\n/g).length, 1);
  fs.writeFileSync(path.join(home, "refused"), "");
  const refused = await restore(id);
  assert.equal(refused.ok, false);
  assert.doesNotMatch(refused.error, /private-error/);
  console.log("PASS discard checkpoint tool, workspace, metadata and restore safeguards");
}

if (process.platform !== "win32") {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-checkpoints-")));
  main(home).finally(() => fs.rmSync(home, { recursive: true, force: true }));
}
