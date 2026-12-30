#!/usr/bin/env node
"use strict";

// The Machines page's numbers (src/main/remote/machine-probe.ts) and the
// service that lists machines (src/main/remote/machines.ts). Guards:
//
//   - the probe parses recorded output: a Linux host, a container limited to
//     1 CPU and 512 MiB (where /proc still says 24 CPUs and the host's RAM),
//     and macOS; a login profile's chatter before the markers is ignored
//   - cgroup v2 limits win over /proc when set, and the root cgroup (no
//     cpu.max or memory.max) reads as a plain host
//   - CPU share comes from two readings: /proc/stat ticks on a host, cgroup
//     usage over wall time in a container, ps' total on macOS
//   - the probe is one line, and runs for real under /bin/sh here
//   - agents are looked for on the PATH of the user's own interactive login
//     shell, where a pane starts them: Pi and Oh My Pi set up in ~/.bashrc are
//     found, a startup file that hangs is cut off, and later probes reuse the
//     PATH instead of running the startup files again
//   - a launcher gets one host's agents, or null (never another machine's)
//     when it is offline, unreadable or a refresh failed
//   - a new connection starts over: nothing read from the machine or user the
//     host pointed to before an edit is shown, reused or written back
//   - a host is probed only while connected: listing never connects one;
//     fresh readings are reused; a cut-short reading keeps the previous one
//   - agent sessions a pane shows are attached, the others are listed with
//     Stop, and Stop refuses a session a pane still shows or a foreign name
//
//   node scripts/test-machine-probe.cjs

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const FIXTURES = path.join(__dirname, "fixtures", "machine-probe");
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`  ok  ${name}`);
}

async function load(entry) {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
    plugins: [
      {
        name: "stubs",
        setup(build) {
          build.onResolve({ filter: /^@shared\// }, (args) => ({
            path: path.join(ROOT, "src", "shared", `${args.path.slice("@shared/".length)}.ts`),
          }));
          // Only shQuote is used; the real module pulls in ssh2.
          build.onResolve({ filter: /^\.\/connections$/ }, () => ({ path: "connections", namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: "exports.shQuote = (v) => `'${v.replace(/'/g, \"'\\\\''\")}'`;",
            loader: "js",
          }));
        },
      },
    ],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const GiB = 1024 ** 3;

(async () => {
  const probe = await load("src/main/remote/machine-probe.ts");
  const machinesLib = await load("src/main/remote/machines.ts");
  const { inspectMachineFolder } = await load("src/main/remote/machine-folder.ts");

  if (process.platform !== "win32") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codara-machine-folder-"));
    try {
      const cwd = path.join(root, "agent's $HOME (exact)");
      fs.mkdirSync(cwd);
      const git = (...args) => execFileSync("git", args, { cwd, env: { ...process.env, HOME: root } });
      git("init", "--initial-branch=machine-test");
      git("config", "remote.origin.url", "git@example.test:org/repo.git");
      const first = await inspectMachineFolder(cwd);
      assert.deepEqual([first.branch, first.changed], ["machine-test", false]);
      assert.match(first.repository, /^[\da-f]{64}$/);
      fs.writeFileSync(path.join(cwd, "new.txt"), "untracked");
      git("config", "remote.origin.url", "https://example.test/org/repo");
      const exec = async (id, command) => {
        assert.equal(id, "dev");
        const stdout = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", env: { HOME: root, PATH: process.env.PATH } });
        assert.ok(!stdout.includes("new.txt"));
        return { stdout, code: 0 };
      };
      const remote = await inspectMachineFolder(`ssh://dev${cwd}`, exec);
      assert.deepEqual(remote, { ...first, changed: true });
      await assert.rejects(inspectMachineFolder(cwd + "-gone"), /Folder unavailable/);
      await assert.rejects(inspectMachineFolder("ssh://dev/missing", async () => ({ code: 44, stdout: "" })), /Folder unavailable/);
      await assert.rejects(inspectMachineFolder("ssh://dev/one\ntwo", exec), /Folder unavailable/);
      const fakeHome = path.join(root, ".codex");
      fs.mkdirSync(fakeHome);
      fs.writeFileSync(path.join(fakeHome, "auth.json"), "FAKE_never_display_this");
      const output = execFileSync("/bin/sh", ["-c", probe.buildMachineProbe().replace("sh -lc", "sh -c")], {
        env: { HOME: root, PATH: process.env.PATH, ANTHROPIC_API_KEY: "FAKE_never_read_this", TMUX_TMPDIR: root },
        encoding: "utf8",
      });
      assert.ok(!output.includes("FAKE_"));
      assert.deepEqual(probe.parseMachineProbe(output).loginHints, ["claude", "codex"]);
      ok("a real Git folder, quotes, untracked work, moved folders and login hints without credential contents");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  }

  {
    const r = probe.parseMachineProbe(fixture("linux-host.txt"));
    assert.equal(r.complete, true);
    assert.equal(r.os, "linux");
    assert.equal(r.arch, "x86_64");
    assert.equal(r.hostCpus, 24);
    assert.equal(r.quotaCpus, null, "the root cgroup has no cpu.max");
    assert.equal(r.memLimited, false);
    assert.equal(r.cpuSample.kind, "proc");
    assert.equal(r.memTotalBytes, 32210644 * 1024);
    assert.equal(r.memUsedBytes, (32210644 - 10101388) * 1024, "used is total minus MemAvailable");
    assert.equal(r.diskTotalBytes, 514937084 * 1024);
    assert.equal(r.diskFreeBytes, 224524752 * 1024);
    assert.equal(r.load1, 5.35);
    assert.deepEqual(r.clis, ["claude", "codex", "grok", "tmux", "git", "node", "docker"]);
    assert.deepEqual(r.sessions, []);
    const stats = probe.machineStatsFrom(r, null, 1000);
    assert.equal(stats.cpus, 24);
    assert.equal(stats.cpuLimited, false);
    assert.equal(stats.cpuPercent, null, "one reading has no CPU share yet");
    ok("a Linux host reads /proc, df and the CLIs on its login PATH");
  }

  {
    const a = probe.parseMachineProbe(fixture("container-1cpu-512m-a.txt"));
    const b = probe.parseMachineProbe(fixture("container-1cpu-512m-b.txt"));
    assert.equal(a.hostCpus, 24, "/proc and nproc still describe the host");
    assert.equal(a.quotaCpus, 1);
    assert.equal(a.memLimited, true);
    assert.equal(a.memTotalBytes, 512 * 1024 * 1024, "memory.max wins over MemTotal");
    assert.ok(a.memUsedBytes > 0 && a.memUsedBytes <= 8638464, "memory.current minus reclaimable page cache");
    assert.equal(a.cpuSample.kind, "cgroup");
    assert.equal(a.cpuSample.usageUsec, 103568);
    assert.deepEqual(a.clis, ["claude", "tmux", "git"]);
    assert.deepEqual(a.sessions, [{ name: "codara-pane-orphan1", createdAt: 1792883114000, command: "sleep", openElsewhere: false }]);
    const withPath = fixture("container-1cpu-512m-a.txt").replace("0 sleep", "0 sleep\t/home/dev/my project");
    assert.equal(probe.parseMachineProbe(withPath).sessions[0].cwd, "/home/dev/my project");
    const first = probe.machineStatsFrom(a, null, 10_000);
    assert.equal(first.cpus, 1);
    assert.equal(first.cpuLimited, true);
    assert.equal(first.memTotalBytes, 512 * 1024 * 1024);
    // b was read after a 2 s busy loop: 2041210 us of CPU over about 2.1 s of wall time on 1 CPU.
    const second = probe.machineStatsFrom(b, { sample: a.cpuSample, at: 10_000 }, 12_100);
    assert.equal(second.cpuPercent, 97);
    ok("in a container cgroup v2 limits win: 1 CPU and 512 MiB, not the host's 24 CPUs and RAM");
  }

  {
    const r = probe.parseMachineProbe(fixture("macos.txt"));
    assert.equal(r.complete, true, "a login banner before the markers is ignored");
    assert.equal(r.os, "darwin");
    assert.equal(r.hostCpus, 10);
    assert.equal(r.memTotalBytes, 16 * GiB);
    // (anonymous - purgeable + wired + compressor) pages of 16 KiB
    assert.equal(r.memUsedBytes, (354000 - 2345 + 123456 + 60000) * 16384);
    assert.equal(r.load1, 2.31);
    assert.equal(r.diskFreeBytes, 160123456 * 1024);
    const stats = probe.machineStatsFrom(r, null, 1);
    assert.equal(stats.cpuPercent, 15, "ps' 152.4% over 10 CPUs");
    assert.deepEqual(r.sessions.map((s) => s.command), ["claude"]);
    ok("macOS reads sysctl, vm_stat and ps");
  }

  {
    const prior = { kind: "proc", times: { idle: 1000, total: 2000 } };
    const reading = { ...probe.parseMachineProbe(fixture("linux-host.txt")), cpuSample: { kind: "proc", times: { idle: 1300, total: 2400 } } };
    assert.equal(probe.machineStatsFrom(reading, { sample: prior, at: 0 }, 1).cpuPercent, 25);
    const cut = probe.parseMachineProbe(fixture("linux-host.txt").split("@@codara-probe:end")[0]);
    assert.equal(cut.complete, false);
    const junk = probe.parseMachineProbe("Welcome!\nmotd line\n");
    assert.equal(junk.complete, false);
    assert.equal(junk.memTotalBytes, null);
    ok("CPU share from two /proc readings; a cut-short reading is marked incomplete");
  }

  {
    const line = probe.buildMachineProbe();
    assert.equal(line.includes("\n"), false);
    assert.match(line, /^sh -lc '/);
    if (process.platform !== "win32") {
      const out = execFileSync("/bin/sh", ["-c", line], { encoding: "utf8", timeout: 10_000, env: { ...process.env, SHELL: "" } });
      const r = probe.parseMachineProbe(out);
      assert.equal(r.complete, true);
      assert.ok(r.hostCpus >= 1);
      assert.ok(r.memTotalBytes > 0);
    }
    ok("the probe is one line and runs under /bin/sh here");
  }

  {
    const execs = [];
    let now = 100_000;
    let status = { "box-a": "connected", "box-b": "disconnected" };
    let output = fixture("container-1cpu-512m-a.txt");
    const deps = {
      listHosts: async () => [
        { id: "box-a", host: "10.0.0.2", port: 22, username: "dev", source: "manual" },
        { id: "box-b", host: "10.0.0.3", port: 2222, username: "dev", source: "ssh-config", hidden: true },
      ],
      connectionStatus: (hostId) => ({ hostId, state: status[hostId] }),
      exec: async (hostId, command) => {
        execs.push({ hostId, command });
        return { stdout: command.includes("kill-session") ? "codara-stopped\n" : output, code: 0 };
      },
      agentActivity: () => [
        { paneId: "pane-local", workspaceId: "w1", tabId: "t1", tabTitle: "Claude", runtime: "claude", state: "working" },
        { paneId: "pane-remote", workspaceId: "w2", tabId: "t2", tabTitle: "Codex", runtime: "codex", state: "idle" },
      ],
      sessions: () => [
        { id: "pane-local", cwd: "/home/me/project" },
        { id: "pane-remote", cwd: "ssh://box-a/home/dev/project" },
      ],
      localStats: async () => ({ stats: { os: "linux", cpus: 8, clis: [], readAt: now }, cpu: { idle: 1, total: 2 } }),
      now: () => now,
      onConnected: () => {},
    };
    const service = machinesLib.createMachinesService(deps);
    output = output.replace(
      "codara-pane-orphan1 1792883114 0 sleep",
      "codara-pane-orphan1 1792883114 0 sleep\ncodara-pane-remote 1792883000 1 codex\ncodara-pane-away 1792883050 1 claude",
    );
    const snap = await service.snapshot();
    const [local, a, b] = snap.machines;
    assert.equal(local.id, "local");
    assert.deepEqual(local.agents.map((x) => x.paneId), ["pane-local"]);
    assert.equal(a.stats.cpus, 1);
    assert.equal(a.address, "dev@10.0.0.2:22");
    assert.deepEqual(a.agents.map((x) => x.paneId), ["pane-remote"]);
    assert.deepEqual(
      a.orphanSessions.map((s) => [s.name, s.openElsewhere]),
      [
        ["codara-pane-orphan1", false],
        ["codara-pane-away", true],
      ],
      "the session pane-remote shows is not listed; one another computer has open says so",
    );
    assert.equal(b.stats, null);
    assert.deepEqual([a.hidden, b.hidden], [undefined, true], "a hidden host keeps its row, marked");
    assert.deepEqual(execs.map((e) => e.hostId), ["box-a"], "a disconnected host is never probed");

    now += 1_000;
    await service.snapshot();
    assert.equal(execs.length, 1, "a reading younger than 4 s is reused");
    now += 5_000;
    output = "motd only, the probe was cut";
    const again = await service.snapshot();
    assert.equal(execs.length, 2);
    assert.equal(again.machines[1].stats.cpus, 1, "a cut-short reading keeps the previous numbers");

    assert.equal(await service.stopSession("box-a", "codara-pane-remote"), false, "a pane still shows it");
    assert.equal(await service.stopSession("box-a", "not-ours"), false);
    assert.equal(await service.stopSession("box-a", "codara-x; rm -rf ~"), false);
    assert.equal(await service.stopSession("box-b", "codara-pane-orphan1"), false, "not connected");
    const before = execs.length;
    assert.equal(await service.stopSession("box-a", "codara-pane-away"), false, "open on another computer");
    assert.equal(execs.length, before, "nothing runs for it");
    assert.equal(await service.stopSession("box-a", "codara-pane-orphan1"), true);
    const kill = execs.at(-1).command;
    assert.match(kill, /kill-session -t/);
    assert.ok(kill.includes("=codara-pane-orphan1"));
    assert.ok(kill.indexOf("list-clients") >= 0 && kill.indexOf("list-clients") < kill.indexOf("kill-session"), "and the machine checks again");
    status = { "box-a": "error", "box-b": "disconnected" };
    const offline = await service.snapshot();
    assert.equal(offline.machines[1].stats, null, "numbers go when the host does");
    ok("the service probes only connected hosts, reuses fresh readings and stops only orphaned sessions");
  }

  if (process.platform !== "win32" && fs.existsSync("/bin/bash")) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "codara-machine-shell-"));
    try {
      const AGENTS = ["claude", "codex", "grok", "pi", "omp", "agy"];
      // /etc/profile may put this computer's own agents on every login PATH
      // (Homebrew does): they are found too, whatever the user's files say.
      const own = execFileSync("/bin/sh", ["-lc", `for c in ${AGENTS.join(" ")}; do command -v "$c"; done; true`], {
        encoding: "utf8",
        env: { HOME: home, PATH: "/usr/bin:/bin" },
      }).split("\n").map((found) => path.basename(found));
      const expected = (...added) => AGENTS.filter((name) => own.includes(name) || added.includes(name));
      const tools = path.join(home, "my tools", "bin");
      fs.mkdirSync(tools, { recursive: true });
      for (const name of ["pi", "omp"]) fs.writeFileSync(path.join(tools, name), "#!/bin/sh\necho ran >> \"$HOME/ran\"\n", { mode: 0o755 });
      fs.writeFileSync(path.join(home, ".profile"), 'printf "Welcome"\n[ -z "$BASH_VERSION" ] || . "$HOME/.bashrc"\n');
      const rc = (body) => fs.writeFileSync(path.join(home, ".bashrc"), `case $- in *i*) ;; *) return ;; esac\necho rc >> "$HOME/rc"\n${body}\n`);
      const env = { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash", TMUX_TMPDIR: home };
      const run = (known) => probe.parseMachineProbe(
        execFileSync("/bin/sh", ["-c", probe.buildMachineProbe(known)], { encoding: "utf8", env, timeout: 10_000 }));
      const agents = (reading) => reading.clis.filter((cli) => AGENTS.includes(cli));
      rc('PATH="$HOME/my tools/bin:$PATH"');
      const first = run(null);
      assert.equal(first.complete, true);
      assert.deepEqual(agents(first), expected("pi", "omp"));
      assert.ok(first.shellPath.startsWith(tools));
      assert.deepEqual(agents(run(first.shellPath)), expected("pi", "omp"), "the kept PATH finds them again");
      assert.equal(fs.readFileSync(path.join(home, "rc"), "utf8"), "rc\n", "without running the startup files again");
      assert.equal(fs.existsSync(path.join(home, "ran")), false, "no agent is started to find it");
      for (const bad of ["/a\"; touch x; \"", "/a$(id)", "/a`id`", "/a\\", "/a'b", "/a\nb"]) {
        assert.equal(probe.reusableShellPath(bad), false, bad);
        assert.equal(probe.buildMachineProbe(bad), probe.buildMachineProbe(), "and such a PATH is asked for again");
      }
      rc("set -m; sleep 12");
      const hung = run(null);
      assert.equal(hung.complete, true, "the rest of the probe still arrives");
      assert.equal(hung.shellPath, "");
      assert.deepEqual(agents(hung), expected());
      if (fs.existsSync("/usr/bin/perl")) {
        const fallback = probe.buildMachineProbe().replace("command -v timeout", "false");
        const out = execFileSync("/bin/sh", ["-c", fallback], { encoding: "utf8", env, timeout: 10_000 });
        assert.equal(probe.parseMachineProbe(out).complete, true, "a child holding stdout cannot block the fallback reader");
      }
      ok("agents are found on the interactive login shell's PATH, read once, and a hung startup file is cut off");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  {
    const commands = [];
    let now = 100_000;
    let state = "connected";
    let output = () => fixture("linux-host.txt").replace(/clis .*/, "path /opt/pi/bin:/usr/bin\n@@codara-probe:clis pi omp tmux");
    const service = machinesLib.createMachinesService({
      listHosts: async () => [{ id: "box", host: "10.0.0.2", port: 22, username: "dev", source: "manual" }],
      connectionStatus: (hostId) => ({ hostId, state }),
      exec: async (_hostId, command) => { commands.push(command); return { stdout: await output(), code: 0 }; },
      agentActivity: () => [],
      sessions: () => [],
      localStats: async () => ({ stats: { clis: ["claude"] }, cpu: { idle: 1, total: 2 } }),
      now: () => now,
      onConnected: () => {},
    });
    const good = output;
    const asksShell = (command) => command.includes("printenv PATH");
    assert.deepEqual(await service.agentTools("box"), { state: "connected", tools: ["pi", "omp"] });
    await Promise.all([service.agentTools("box"), service.snapshot()]);
    assert.equal(commands.length, 1, "launchers and the Machines page share one reading");
    now += 5_000;
    await service.agentTools("box");
    assert.deepEqual(commands.map(asksShell), [true, false], "a later probe reuses the shell's PATH");
    await service.agentTools("box", true);
    assert.deepEqual(commands.map(asksShell), [true, false, true], "Refresh asks again at once");
    now += 5 * 60_000;
    await service.agentTools("box");
    assert.equal(asksShell(commands.at(-1)), true, "and so does an old one");

    output = () => "cut short";
    now += 5_000;
    assert.deepEqual((await service.agentTools("box")).tools, ["pi", "omp"], "one missed probe keeps this host's recent list");
    now += 61_000;
    assert.deepEqual(await service.agentTools("box"), { state: "connected", tools: null }, "an old list is not repeated");
    output = good;
    assert.deepEqual((await service.agentTools("box")).tools, ["pi", "omp"]);
    output = () => "cut short";
    now += 1;
    assert.deepEqual(await service.agentTools("box", true), { state: "connected", tools: null }, "a failed Refresh says so");
    assert.equal((await service.snapshot()).machines[1].stats, null, "and the Where picker does not bring the old list back");

    output = () => good().replace("clis pi omp tmux", "clis tmux");
    assert.deepEqual(await service.agentTools("box"), { state: "connected", tools: [] }, "none installed is an answer");
    output = () => good().replace("path /opt/pi/bin:/usr/bin", "path ").replace("clis pi omp tmux", "clis tmux");
    assert.deepEqual(await service.agentTools("box", true), { state: "connected", tools: null }, "none on sh's own PATH is not, when the shell was cut off");
    output = () => good().replace("path /opt/pi/bin:/usr/bin", "path ");
    assert.deepEqual((await service.agentTools("box", true)).tools, ["pi", "omp"], "what it did find still counts");

    let release;
    output = () => new Promise((resolve) => { release = () => resolve(good()); });
    now += 5_000;
    const dropped = service.agentTools("box");
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    state = "disconnected";
    release();
    assert.deepEqual(await dropped, { state: "disconnected", tools: null }, "an answer that lands after the drop is ignored");
    const before = commands.length;
    assert.deepEqual(await service.agentTools("box"), { state: "disconnected", tools: null });
    assert.equal(commands.length, before, "an offline host is never probed");
    ok("a launcher gets one host's agents, or null when they are unknown");
  }

  {
    const commands = [];
    let connected;
    const reading = (home, clis) => fixture("linux-host.txt").replace(/clis .*/, `path ${home}/bin:/usr/bin\n@@codara-probe:clis ${clis}`);
    let output = () => reading("/home/builder", "pi omp");
    const service = machinesLib.createMachinesService({
      listHosts: async () => [{ id: "prod", host: "10.0.0.2", port: 22, username: "builder", source: "manual" }],
      connectionStatus: (hostId) => ({ hostId, state: "connected" }),
      exec: async (_hostId, command) => { commands.push(command); return { stdout: await output(), code: 0 }; },
      agentActivity: () => [],
      sessions: () => [],
      localStats: async () => ({ stats: { clis: [] }, cpu: { idle: 1, total: 2 } }),
      now: () => 100_000,
      onConnected: (listener) => { connected = listener; },
    });
    // Each time the host is edited, disconnected and connected again, with no
    // snapshot while it was offline.
    assert.deepEqual((await service.agentTools("prod")).tools, ["pi", "omp"]);
    connected("prod");
    output = () => "cut short";
    assert.deepEqual(await service.agentTools("prod"), { state: "connected", tools: null }, "the old machine's agents are not offered");
    output = () => reading("/home/admin", "claude");
    assert.deepEqual((await service.agentTools("prod")).tools, ["claude"]);
    assert.equal(commands.some((command) => command.includes("/home/builder")), false, "nor is its PATH searched on the new one");

    connected("prod");
    let release;
    output = () => new Promise((resolve) => { release = () => resolve(reading("/home/admin", "claude")); });
    const late = service.agentTools("prod");
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    connected("prod");
    output = () => reading("/home/root", "codex");
    assert.deepEqual((await service.agentTools("prod")).tools, ["codex"], "a new connection does not wait for the old one's probe");
    release();
    assert.equal((await late).tools, null);
    assert.deepEqual((await service.agentTools("prod")).tools, ["codex"], "whose late answer is dropped");
    ok("a new connection never gets what was read over the one before it");
  }

  console.log(`\n${passed} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
