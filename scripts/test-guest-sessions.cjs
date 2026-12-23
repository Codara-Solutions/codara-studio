#!/usr/bin/env node
"use strict";

// Past sessions of an SSH workspace (src/main/remote/guest-sessions.ts). The
// real guest program runs through sh and python3 under a private HOME that
// stands in for the guest. Guards:
//
//   - every agent's transcripts are listed, searched and previewed, only for
//     the workspace's own folder, and nothing is written on the guest
//   - links, other folders, subagents and pages out of range are left out
//   - the search text never appears in a command line, and no session id or
//     guest path reaches the renderer
//   - a resume opens the exact session once, on the same workspace and host
//     key, and fails closed when anything changed

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const shQuote = (v) => "'" + v.replace(/'/g, "'\\''") + "'";

async function load() {
  const bundle = await esbuild.build({
    entryPoints: [path.join(__dirname, "..", "src/main/remote/guest-sessions.ts")],
    bundle: true, write: false, platform: "node", format: "cjs",
    tsconfig: path.join(__dirname, "..", "tsconfig.node.json"), external: ["./connections", "electron"],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", bundle.outputFiles[0].text)(
    mod, mod.exports, (name) => (name === "./connections" ? { shQuote } : name === "electron" ? {} : require(name)),
  );
  return mod.exports.createGuestSessions;
}

function tree(dir) {
  const hash = createHash("sha256");
  for (const name of fs.readdirSync(dir, { recursive: true }).map(String).sort()) {
    const info = fs.lstatSync(path.join(dir, name));
    hash.update(`${name} ${info.mode} ${info.size} ${info.mtimeMs}\n`);
  }
  return hash.digest("hex");
}

async function main() {
  if (process.platform === "win32") return;
  if (spawnSync("python3", ["-V"]).status !== 0) {
    console.log("skipped: python3 is not installed");
    return;
  }
  const createGuestSessions = await load();
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guest-sessions-")));
  const project = path.join(home, "work", "it's $(touch pwned) project");
  const other = path.join(home, "work", "other");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(other);
  const dashed = (dir) => dir.replace(/[/\\:]/g, "-");
  let clock = 1_790_000_000;
  const write = (file, rows) => {
    const full = path.join(home, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + "\n");
    clock += 60;
    fs.utimesSync(full, clock, clock);
    return full;
  };
  const said = (role, text) => ({ type: "message", message: { role, content: [{ type: "text", text }] } });
  const pi = (id, cwd, ...rows) => write(
    `.pi/agent/sessions/--${dashed(cwd.slice(1))}--/2026-01-01T00-00-00-000Z_${id}.jsonl`,
    [{ type: "session", id, cwd }, ...rows],
  );
  const omp = (id, cwd, ...rows) => write(
    `.omp/agent/sessions/-${dashed(path.relative(home, cwd))}/2026-01-01T00-00-00-000Z_${id}.jsonl`,
    [{ type: "session", id, cwd, title: "Omp title" }, ...rows],
  );

  const fakeKey = "FAKE_sk-ant-api03-" + "a".repeat(40);
  const piFile = pi(uuid(1), project, said("user", "Fix the Café parser"), "not json",
    said("assistant", `Done \u001b[31mred\u001b[0m ${fakeKey.slice(5)}`));
  omp("omp1", project, said("user", "Tune the harness"));
  write(`.claude/projects/${project.replace(/[^A-Za-z0-9]/g, "-")}/${uuid(3)}.jsonl`, [
    { type: "user", sessionId: uuid(3), cwd: project, isMeta: true, message: { content: "hidden meta" } },
    { type: "user", sessionId: uuid(3), cwd: project, message: { content: "<system-reminder>secret</system-reminder>Claude work" } },
    { type: "assistant", sessionId: uuid(3), isSidechain: true, message: { content: [{ type: "text", text: "sidechain text" }] } },
    { type: "ai-title", aiTitle: "Claude title" },
  ]);
  const codex = (id, meta) => write(`.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-${id}.jsonl`, [
    { type: "session_meta", payload: { id, cwd: project, source: "cli", ...meta } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex work" }] } },
  ]);
  codex(uuid(4));
  codex(uuid(5), { source: { subagent: "review" } });
  codex(uuid(6), { source: "exec" });
  const grok = `.grok/sessions/${encodeURIComponent(project)}/${uuid(7)}`;
  write(`${grok}/summary.json`, [{ info: { id: uuid(7), cwd: project }, generated_title: "Grok title" }]);
  write(`${grok}/chat_history.jsonl`, [{ type: "user", content: "Grok work" }]);
  pi(uuid(8), other, said("user", "Another folder"));
  // The bucket is the workspace's, the recorded folder is not.
  write(`.pi/agent/sessions/--${dashed(project.slice(1))}--/2026-01-01T00-00-00-000Z_${uuid(9)}.jsonl`,
    [{ type: "session", id: uuid(9), cwd: other }, said("user", "Misfiled")]);
  fs.symlinkSync(piFile, path.join(path.dirname(piFile), `2026-01-01T00-00-00-000Z_${uuid(10)}.jsonl`));

  const ws = { id: "ws-1", cwd: `ssh://one${project}`, remote: { hostId: "one" } };
  const commands = [];
  let connected = true;
  let after = () => {};
  let fake = null;
  let now = 1000;
  const conn = {
    host: { id: "one" },
    verifiedHostKey: "key-1",
    exec(command, opts) {
      commands.push(command);
      assert.ok(opts.quiet && opts.stillAttached());
      if (fake) return Promise.resolve(fake);
      return new Promise((resolve) => {
        const child = spawn("sh", ["-c", command], { cwd: home, env: { HOME: home, PATH: process.env.PATH, LC_ALL: "C" } });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (data) => { stdout += data; });
        child.stderr.on("data", (data) => { stderr += data; });
        child.on("close", (code) => {
          assert.equal(stderr, "");
          after();
          resolve({ code, stdout, stderr });
        });
        child.stdin.end(opts.stdin);
      });
    },
  };
  const guest = createGuestSessions({
    workspace: (id) => (id === ws.id ? ws : undefined),
    connection: async () => (connected ? conn : null),
    now: () => now,
  });
  const value = async (promise) => {
    const result = await promise;
    assert.ok(result.ok, JSON.stringify(result));
    return result.value;
  };
  const refused = async (promise, reason) => assert.deepEqual(await promise, { ok: false, reason });

  try {
    const before = tree(home);
    const page = await value(guest.list("ws-1", "", 0));
    assert.deepEqual(page.rows.map((row) => [row.agent, row.title]), [
      ["grok", "Grok title"], ["codex", "Codex work"], ["claude", "Claude title"],
      ["omp", "Omp title"], ["pi", "Fix the Café parser"],
    ]);
    assert.equal(page.more, false);
    assert.equal(page.partial, false);
    const wire = JSON.stringify(page);
    assert.ok(!wire.includes(home) && !/00000000-0000-4000|omp1/.test(wire), "no guest path or session id leaves main");
    console.log("ok: lists every agent's sessions of this folder only");

    const search = async (text) => (await value(guest.list("ws-1", text, 0))).rows;
    const hit = await search("cafe PARSER");
    assert.deepEqual(hit.map((row) => row.agent), ["pi"]);
    assert.match(hit[0].snippet, /Café parser/);
    assert.deepEqual((await search("grok title")).map((row) => row.agent), ["grok"]);
    for (const absent of ["zzz-absent", "misfiled", "sidechain", "hidden", "secret"]) assert.deepEqual(await search(absent), []);
    assert.ok(commands.every((command) => !/cafe|zzz|project/i.test(command)), "requests travel on stdin only");
    console.log("ok: searches names and messages without putting the text in a command");

    const [piRow] = hit;
    const shown = await value(guest.preview("ws-1", piRow));
    assert.deepEqual(shown.messages.map((message) => message.role), ["user", "assistant"]);
    assert.ok(!shown.messages[1].text.includes("\u001b") && !shown.messages[1].text.includes("a".repeat(40)));
    assert.equal(shown.earlier, false);
    assert.equal(tree(home), before, "the guest is unchanged");
    assert.ok(!fs.existsSync(path.join(home, "pwned")));
    console.log("ok: previews on demand, strips controls and keys, writes nothing on the guest");

    const expected = {
      pi: `pi --session ${uuid(1)}`, omp: "omp --resume omp1",
      claude: `claude --dangerously-skip-permissions --resume ${uuid(3)}`,
      codex: `codex resume ${uuid(4)} --yolo`, grok: `grok --yolo --resume ${uuid(7)}`,
    };
    for (const row of page.rows) {
      const ticket = await value(guest.resume("ws-1", row));
      assert.deepEqual(guest.claim(ticket, "ws-1", ws.cwd, "key-1"), { command: expected[row.agent], hostKey: "key-1" });
      assert.throws(() => guest.claim(ticket, "ws-1", ws.cwd, "key-1"), /again/, "a ticket works once");
    }
    for (const wrong of [["ws-2", ws.cwd, "key-1"], ["ws-1", "ssh://two/x", "key-1"], ["ws-1", ws.cwd, "key-2"], ["ws-1", ws.cwd, undefined]]) {
      const ticket = await value(guest.resume("ws-1", piRow));
      assert.throws(() => guest.claim(ticket, ...wrong), /again/);
      assert.throws(() => guest.claim(ticket, "ws-1", ws.cwd, "key-1"), /again/, "a refused claim spends the ticket");
    }
    const late = await value(guest.resume("ws-1", piRow));
    now += 60_001;
    assert.throws(() => guest.claim(late, "ws-1", ws.cwd, "key-1"), /again/);
    console.log("ok: resumes the exact session once, on its own workspace, folder and host key");

    await refused(guest.resume("ws-1", { agent: "omp", key: piRow.key }), "gone");
    await refused(guest.resume("ws-1", { agent: "pi", key: "0".repeat(64) }), "gone");
    const calls = commands.length;
    for (const bad of [{ agent: "pi", key: "$(id)" }, { agent: "sh", key: piRow.key }, null]) {
      await refused(guest.resume("ws-1", bad), "failed");
      await refused(guest.preview("ws-1", bad), "failed");
    }
    for (const args of [["ws-2", "", 0], [null, "", 0], ["ws-1", "x".repeat(201), 0], ["ws-1", "", -1], ["ws-1", "", 1e6], ["ws-1", {}, 0]]) {
      await refused(guest.list(...args), "failed");
    }
    ws.remote.hostId = "two";
    await refused(guest.list("ws-1", "", 0), "failed");
    ws.remote.hostId = "one";
    connected = false;
    await refused(guest.list("ws-1", "", 0), "offline");
    connected = true;
    conn.verifiedHostKey = undefined;
    await refused(guest.list("ws-1", "", 0), "offline");
    conn.verifiedHostKey = "key-1";
    assert.equal(commands.length, calls, "a refused request never reaches the guest");
    after = () => { conn.verifiedHostKey = "key-2"; };
    await refused(guest.list("ws-1", "", 0), "offline");
    after = () => {};
    conn.verifiedHostKey = "key-1";
    for (const [answer, reason] of [
      [{ code: 127, stdout: "" }, "python"], [{ code: 1, stdout: "" }, "failed"], [{ code: 0, stdout: "motd" }, "failed"],
      [{ code: 0, stdout: "\n@@codara-sessions\n{\"rows\":[{\"agent\":\"pi\",\"key\":\"x\"}]}" }, "failed"],
    ]) {
      fake = { stderr: "", ...answer };
      await refused(guest.list("ws-1", "", 0), reason);
    }
    fake = { code: 0, stdout: `\n@@codara-sessions\n${JSON.stringify({ agent: "pi", id: "x; rm -rf /tmp/fake" })}`, stderr: "" };
    await refused(guest.resume("ws-1", piRow), "failed");
    fake = null;
    console.log("ok: bad input, a lost or replaced host and a malformed answer fail closed");

    // Another transcript whose id starts with this one could open instead.
    const twin = pi(`${uuid(1)}-more`, project, said("user", "Twin"));
    await refused(guest.resume("ws-1", piRow), "gone");
    fs.unlinkSync(twin);
    fs.writeFileSync(piFile, JSON.stringify({ type: "session", id: uuid(1), cwd: other }) + "\n");
    await refused(guest.resume("ws-1", piRow), "gone");
    fs.unlinkSync(piFile);
    await refused(guest.preview("ws-1", piRow), "gone");
    console.log("ok: a moved, removed or ambiguous session is refused");

    const large = "x".repeat(5 * 1024 * 1024);
    for (let i = 100; i < 125; i++) pi(uuid(i), project, ...(i === 124 ? [said("assistant", large)] : []), said("user", `Page ${i}`));
    const first = await value(guest.list("ws-1", "page", 0));
    const second = await value(guest.list("ws-1", "page", 20));
    assert.deepEqual([first.rows.length, first.more, second.rows.length, second.more], [20, true, 5, false]);
    assert.equal(first.rows[0].title, "Page 124", "an oversized record is skipped, not fatal");
    assert.equal(new Set([...first.rows, ...second.rows].map((row) => row.key)).size, 25);
    console.log("ok: pages are bounded and do not overlap");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
