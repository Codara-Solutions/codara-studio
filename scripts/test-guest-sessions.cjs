#!/usr/bin/env node
"use strict";

// Past sessions of an SSH workspace (src/main/remote/guest-sessions.ts). The
// real guest program runs through sh and python3 under a private HOME that
// stands in for the guest. Guards:
//
//   - every agent's transcripts are listed, searched and previewed, only for
//     the workspace's own folder, and reads never write on the guest
//   - only an unchanged, closed, unlinked Pi or Oh My Pi transcript on the
//     original host can be removed, and an uncertain result is not retried
//   - a folder writable by the user's private group alone still counts as
//     private, and a process that hides its open files blocks no delete
//   - links, other folders, subagents and pages out of range are left out
//   - the search text never appears in a command line, and no session id or
//     guest path reaches the renderer
//   - a Codex session in several files is one session, and neither its files
//     nor other folders' sessions keep it from being resumed
//   - credentials are masked before a snippet is cut, by main's own rules
//   - a resume opens the exact session once, on the same workspace and host
//     key, and fails closed when anything changed

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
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
  let clock = Math.floor(Date.now() / 1000) - 24 * 3600;
  const write = (file, rows) => {
    const full = path.join(home, file);
    fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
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
  let accounts = "";
  let now = 1000;
  // Stands in front of the guest's Python so a test can choose its accounts.
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "python3"),
    '#!/bin/sh\nPATH="${PATH#*:}"\nexec python3 "$1" "$2" "$3" "$FAKE_ACCOUNTS\n$4"\n', { mode: 0o755 });
  const conn = {
    host: { id: "one" },
    verifiedHostKey: "key-1",
    exec(command, opts) {
      commands.push(command);
      assert.ok(opts.quiet && opts.stillAttached());
      if (fake) return Promise.resolve(fake);
      return new Promise((resolve) => {
        const child = spawn("sh", ["-c", command], { cwd: home, env: {
          HOME: home, PATH: `${bin}:${process.env.PATH}`, LC_ALL: "C", FAKE_ACCOUNTS: accounts,
        } });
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
    const filtered = async (agents, query = "") => (await value(guest.list("ws-1", query, 0, agents))).rows;
    assert.deepEqual((await filtered(["pi", "omp"])).map((row) => row.agent), ["omp", "pi"]);
    assert.deepEqual(await filtered(["omp"], "cafe"), []);
    for (const bad of [null, "pi", ["invalid"], ["pi", 1]]) await refused(guest.list("ws-1", "", 0, bad), "failed");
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

    if (process.platform === "linux") {
      now += 121_000;
      const file = pi(uuid(11), project, said("user", "Remove me"));
      const selected = async () => {
        const [row] = await filtered(["pi"], "remove me");
        assert.ok(row.deleteTicket);
        return row;
      };
      const deny = async (row, reason = "gone") => {
        await refused(guest.remove("ws-1", row), reason);
        assert.ok(fs.existsSync(file));
      };
      for (const row of page.rows.filter((item) => !["pi", "omp"].includes(item.agent))) {
        assert.equal(row.deleteTicket, undefined);
        await deny(row);
      }
      await deny({ ...await selected(), agent: "omp" });
      await deny({ ...await selected(), key: "a".repeat(64) });
      await deny({ ...await selected(), key: "../outside" }, "failed");
      const stale = await selected();
      now += 600_001;
      await deny(stale);
      const moved = await selected();
      ws.cwd = "ssh://one" + other;
      await deny(moved);
      ws.cwd = "ssh://one" + project;
      const replaced = await selected();
      conn.verifiedHostKey = "key-2";
      await deny(replaced);
      conn.verifiedHostKey = "key-1";
      await deny(replaced);

      const edited = await selected();
      fs.appendFileSync(file, "\n");
      await deny(edited);
      await deny(await selected(), "busy");
      fs.utimesSync(file, clock, clock);
      const hard = await selected();
      const link = path.join(home, "linked");
      fs.linkSync(file, link);
      await deny(hard);
      assert.equal((await filtered(["pi"], "remove me"))[0].deleteTicket, undefined);
      fs.unlinkSync(link);
      const swapped = await selected();
      fs.renameSync(file, link);
      fs.symlinkSync(link, file);
      await deny(swapped);
      fs.unlinkSync(file);
      fs.renameSync(link, file);
      const redirected = await selected();
      const dir = path.join(home, ".pi");
      fs.renameSync(dir, link);
      fs.symlinkSync(link, dir);
      await deny(redirected);
      assert.equal((await filtered(["pi"], "remove me"))[0].deleteTicket, undefined);
      fs.unlinkSync(dir);
      fs.renameSync(link, dir);
      const child = write(path.relative(home, file).replace(uuid(11), uuid(12)),
        [{ type: "session", id: uuid(12), cwd: project, parentSession: file }, said("user", "Fork")]);
      await deny(await selected(), "linked");
      fs.unlinkSync(child);
      fs.writeFileSync(file + ".lock", "");
      await deny(await selected(), "busy");
      fs.unlinkSync(file + ".lock");
      const open = fs.openSync(file, "r");
      try {
        await deny(await selected(), "busy");
      } finally {
        fs.closeSync(open);
      }
      const launching = await selected();
      const idle = spawn(process.execPath, ["-e", "process.stdin.resume()"], { argv0: "pi", cwd: project });
      await once(idle, "spawn");
      try {
        await deny(await selected(), "busy");
      } finally {
        idle.stdin.end();
        await once(idle, "close");
      }
      await value(guest.resume("ws-1", launching));
      await deny(launching, "busy");
      now += 121_000;
      console.log("ok: wrong host, workspace, stale version, links, forks and active transcripts are refused");

      // Ubuntu's umask 002 makes Pi's folder group-writable. That is private
      // only while the user is the group's one member.
      const bucket = path.dirname(file);
      const account = (members, others, group = "dev") => `import grp, os, pwd, types
me = types.SimpleNamespace(pw_name="dev", pw_uid=os.geteuid(), pw_gid=os.getegid())
pwd.getpwuid = lambda uid: me
pwd.getpwall = lambda: [me] + [types.SimpleNamespace(pw_name="eve", pw_uid=me.pw_uid + 1, pw_gid=me.pw_gid)] * ${others}
grp.getgrgid = lambda gid: types.SimpleNamespace(gr_name="${group}", gr_mem=${JSON.stringify(members)})
`;
      const offered = async () => Boolean((await filtered(["pi"], "remove me"))[0].deleteTicket);
      fs.chmodSync(bucket, 0o775);
      for (const [members, others, group] of [[["dev", "eve"], 0], [[], 1], [[], 0, "users"]]) {
        accounts = account(members, others, group);
        assert.equal(await offered(), false, "a shared group is not private");
      }
      accounts = account([], 0);
      fs.chmodSync(bucket, 0o777);
      assert.equal(await offered(), false);
      fs.chmodSync(bucket, 0o775);
      const acl = accounts;
      accounts += 'os.listxattr = lambda target: ["system.posix_acl_access"]\n';
      assert.equal(await offered(), false, "an ACL can let others in behind the group bits");
      accounts = acl;
      const shared = await selected();
      accounts = account(["eve"], 0);
      await deny(shared);
      accounts = acl;

      // Another session cut short by a crash could be a fork of this one.
      const broken = file.replace(uuid(11), uuid(13));
      fs.writeFileSync(broken, "");
      await deny(await selected(), "unreadable");
      fs.writeFileSync(broken, '{"type":"sess');
      await deny(await selected(), "unreadable");
      fs.unlinkSync(broken);

      // sshd serves each request from a process of the user whose open files
      // the kernel hides, as it does for any non-dumpable process.
      const hide = "import ctypes, sys; ctypes.CDLL(None).prctl(4, 0); print(1, flush=True); sys.stdin.read()";
      const hidden = async (argv0, run) => {
        const proc = spawn("python3", ["-c", hide], { argv0, stdio: ["pipe", "pipe", "inherit"] });
        await once(proc.stdout, "data");
        try {
          if (process.geteuid() !== 0) assert.throws(() => fs.readdirSync(`/proc/${proc.pid}/fd`), { code: "EACCES" });
          await run();
        } finally {
          proc.stdin.end();
          await once(proc, "close");
        }
      };
      await hidden("pi", async () => deny(await selected(), "busy"));
      const ready = await selected();
      await hidden("sshd: dev@notty", async () => assert.equal(await value(guest.remove("ws-1", { ...ready, path: other })), true));
      accounts = "";
      assert.ok(!fs.existsSync(file) && fs.existsSync(other));
      await refused(guest.remove("ws-1", ready), "gone");
      const ompFile = omp("omp13", project, said("user", "Disposable"));
      const [ompRow] = await filtered(["omp"], "Disposable");
      assert.equal(await value(guest.remove("ws-1", ompRow)), true);
      assert.ok(!fs.existsSync(ompFile));
      const lost = omp("omp14", project, said("user", "Lost receipt"));
      const [unknown] = await filtered(["omp"], "Lost receipt");
      after = () => { conn.verifiedHostKey = undefined; };
      const prior = commands.length;
      await refused(guest.remove("ws-1", unknown), "unknown");
      after = () => {};
      conn.verifiedHostKey = "key-1";
      await refused(guest.remove("ws-1", unknown), "gone");
      assert.equal(commands.length, prior + 1);
      assert.ok(!fs.existsSync(lost));
      assert.equal((await filtered(["omp"])).length, 1);
      console.log("ok: removes only the chosen transcript, once, even when the answer is lost");
    }

    const large = "x".repeat(5 * 1024 * 1024);
    for (let i = 100; i < 125; i++) pi(uuid(i), project, ...(i === 124 ? [said("assistant", large)] : []), said("user", `Page ${i}`));
    const first = await value(guest.list("ws-1", "page", 0));
    const second = await value(guest.list("ws-1", "page", 20));
    assert.deepEqual([first.rows.length, first.more, second.rows.length, second.more], [20, true, 5, false]);
    assert.equal(first.rows[0].title, "Page 124", "an oversized record is skipped, not fatal");
    assert.equal(new Set([...first.rows, ...second.rows].map((row) => row.key)).size, 25);
    assert.equal((await filtered(["omp"]))[0].title, "Omp title", "agent filtering runs before pagination");
    console.log("ok: pages are bounded and do not overlap");

    pi(uuid(125), project, "[".repeat(1500) + "]".repeat(1500), said("user", "Before the gap"),
      ...Array.from({ length: 32 }, () => ({ tool: "x".repeat(100_000) })), said("assistant", "Newest reply"));
    const [gapped] = await search("before the gap");
    const excerpt = await value(guest.preview("ws-1", gapped));
    assert.equal(excerpt.earlier, true);
    assert.deepEqual(excerpt.messages.map((m) => m.text), ["Newest reply"]);

    // Codex 0.157+ continues a long conversation in <session>_<segment> files.
    const codexSaid = (role, text) => ({
      type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
    });
    const rollout = (id, segment, meta, ...rows) => write(
      `.codex/sessions/2026/02/0${segment ? 2 : 1}/rollout-2026-02-01T00-00-00-${id}${segment ? `_${uuid(segment)}` : ""}.jsonl`,
      [{ type: "session_meta", payload: { id, cwd: project, source: "vscode", originator: "codex-tui", ...meta } }, ...rows],
    );
    const long = uuid(200);
    rollout(long, 0, {}, codexSaid("user", "Segmented quokka plan"), codexSaid("assistant", "Base reply"));
    const [beforeSegment] = await search("quokka");
    rollout(long, 201, { cwd: other }, codexSaid("user", "Elsewhere numbat"));
    rollout(long, 202, {}, codexSaid("user", "Later capybara turn"));
    const segmented = await search("quokka CAPYBARA");
    assert.deepEqual(segmented.map((row) => [row.agent, row.title]), [["codex", "Segmented quokka plan"]], "words in different files find one session");
    assert.equal(segmented[0].key, beforeSegment.key, "a new file leaves the listed row usable");
    assert.deepEqual(await search("numbat"), [], "a file of another folder adds nothing");
    assert.equal((await value(guest.list("ws-1", "", 0))).rows.filter((row) => row.title === "Segmented quokka plan").length, 1);
    const whole = await value(guest.preview("ws-1", segmented[0]));
    assert.deepEqual(whole.messages.map((message) => message.text), ["Segmented quokka plan", "Base reply", "Later capybara turn"]);
    assert.equal(whole.earlier, false);
    const resumes = async (row, command) =>
      assert.equal(guest.claim(await value(guest.resume("ws-1", row)), "ws-1", ws.cwd, "key-1").command, command);
    await resumes(segmented[0], `codex resume ${long} --yolo`);
    rollout(long, 203, {}, ...Array.from({ length: 12 }, (_, i) => codexSaid("user", `Turn ${i}`)));
    const newest = await value(guest.preview("ws-1", segmented[0]));
    assert.deepEqual([newest.messages.length, newest.messages[0].text, newest.earlier], [12, "Turn 0", true]);
    rollout(long, 204, { cwd: other }, codexSaid("user", "Moved"));
    await refused(guest.resume("ws-1", segmented[0]), "gone");
    console.log("ok: a Codex session in several files is listed, searched, previewed and resumed as one");

    const cutKey = `sk-ant-api03-${"Zq7".repeat(30)}`;
    const pem = `-----BEGIN RSA PRIVATE KEY-----\n${"Zq7k".repeat(40)}\nsnippet-pem\n-----END RSA PRIVATE KEY-----`;
    for (const [i, text] of [
      `${cutKey} snippet-token`, `caf\u00e9${cutKey} snippet-accent`, `password=${"Zq7+".repeat(30)} snippet-name`,
      `${pem} snippet-block`, `Bearer ${"Zq7.".repeat(30)} snippet-bearer`,
    ].entries()) {
      pi(uuid(300 + i), project, said("user", `Credential case ${i}`), said("assistant", text));
      const word = /snippet-\w+$/.exec(text)[0];
      const [row] = await search(word);
      assert.ok(row.snippet.includes(word) && !row.snippet.includes("Zq7"), row.snippet);
    }
    const [inside] = await search("snippet-pem");
    assert.ok(!inside.snippet.includes("Zq7"), "a match inside a key block shows none of it");
    pi(uuid(310), project, said("user", `${"word ".repeat(20)}ghp_${"Zq7k".repeat(9)}`));
    assert.ok(!(await search("word"))[0].title.includes("Zq7"), "a title is masked before it is cut");
    pi(uuid(311), project, said("user", "<user_query>\nTagged wombat\n</user_query>"));
    assert.equal((await search("wombat"))[0].title, "Tagged wombat");
    pi(uuid(312), project, said("user", "  Mixed   CASE\tand\u0007café  "));
    assert.equal((await search("mixed case AND cafe"))[0].title, "Mixed CASE and café");
    console.log("ok: credentials are masked before a title or snippet is cut");

    // Keep the resume target before a large, unrelated transcript can use
    // the search time budget and leave older matches out of a partial page.
    const [older] = await search("codex work");
    assert.equal(older?.agent, "codex", "the old Codex session is searchable before crowding");
    const filler = said("assistant", "y".repeat(1024 * 1024));
    pi(uuid(320), project, said("user", "Huge transcript"), ...Array(70).fill(filler), said("user", "Final platypus"));
    const started = performance.now();
    const huge = await value(guest.list("ws-1", "PLATYPUS", 0));
    console.log("70 MiB guest search took", Math.round(performance.now() - started), "ms");
    assert.deepEqual([huge.rows.map((row) => row.title), huge.partial], [["Huge transcript"], true], "the end of a huge transcript is searched");

    for (let i = 0; i < 1501; i++) rollout(uuid(10_000 + i), 0, { cwd: other });
    const crowded = await value(guest.list("ws-1", "", 0));
    assert.ok(crowded.partial && crowded.rows.length === 20 && crowded.rows.every((row) => row.agent === "pi"), "other folders' Codex files hide no other agent");
    await resumes(older, `codex resume ${uuid(4)} --yolo`);
    console.log("ok: a crowded Codex home hides no other agent and blocks no resume");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
