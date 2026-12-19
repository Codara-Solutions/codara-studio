// Process census for agent hibernation (src/main/agent-hibernation-census.ts):
// may an idle agent pane's process tree be stopped without taking anything
// but the agent with it? A dev server, a tool command or any process that
// shows up after the agent booted keeps the pane awake; unknown start times
// keep it awake too.
//
//   node scripts/test-agent-hibernation-census.cjs
//
// esbuild-bundles the REAL module; the listing side is only parsed here,
// never run.

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const ENTRY = path.join(ROOT, "src", "main", "agent-hibernation-census.ts");

const sharedAlias = {
  name: "shared-alias",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
  },
};

const T0 = Date.parse("2026-10-15T10:00:00Z");
const proc = (pid, parentPid, startOffsetMs, command) => ({
  pid,
  parentPid,
  startMs: startOffsetMs === null ? null : T0 + startOffsetMs,
  command,
});

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-hibernation-census-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  const outfile = path.join(dir, "census.cjs");
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    plugins: [sharedAlias],
    logLevel: "silent",
  });
  const {
    classifyPaneProcessTree,
    commandRunsAgent,
    isBareShellCommand,
    normalizeCommandForMatch,
    parseWindowsCensusList,
    parseWindowsCreationDate,
    listTerminalPids,
    listPaneTerminalPids,
    listConsolePids,
    consolePidsFromAgentMessage,
    procKbField,
    parsePsRss,
    readTreeMemoryBytes,
    readStandardInputFifos,
    withStandardInputs,
    readExecutables,
    withExecutables,
    codexHelperProbePids,
    PROMPT_HELPER_START_WINDOW_MS,
  } = require(outfile);

  let failures = 0;
  const check = (name, cond, detail) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail ? `: ${JSON.stringify(detail)}` : ""}`);
  };

  // The pane's shell as Codara starts an agent pane, the agent, and the MCP
  // servers Claude Code starts within its first seconds.
  const root = proc(100, 1, -2_000, "/usr/bin/zsh -f -ic claude --resume abc; exec zsh -i");
  const claude = proc(101, 100, 0, "node /usr/local/bin/claude --resume abc");
  const mcp = [
    proc(102, 101, 1_000, "npm exec @modelcontextprotocol/server-github"),
    proc(103, 102, 1_000, "sh -c mcp-server-github"),
    proc(104, 103, 2_000, "node /home/u/.npm/_npx/1/node_modules/.bin/mcp-server-github"),
    proc(105, 101, 2_000, "/home/u/.local/bin/uv run mcp-hetzner"),
  ];
  const unrelated = proc(900, 1, -60_000, "node /srv/other/server.js");
  const base = [root, claude, ...mcp, unrelated];

  let verdict = classifyPaneProcessTree(base, 100, "claude");
  check("claude with its boot MCP servers may sleep", verdict.ok === true && verdict.agentPid === 101, verdict);

  verdict = classifyPaneProcessTree(base, 100, "codex");
  check("a different runtime than expected finds no agent", !verdict.ok && verdict.reason === "no-agent-process", verdict);

  verdict = classifyPaneProcessTree([root], 100, "claude");
  check("a bare shell has no agent to stop", !verdict.ok && verdict.reason === "no-agent-process", verdict);

  verdict = classifyPaneProcessTree(base, 4242, "claude");
  check("an unlisted pane shell is unknown, not empty", !verdict.ok && verdict.reason === "process-list-unavailable", verdict);

  const toolShell = proc(
    110,
    101,
    5_000,
    "/usr/bin/zsh -c source /home/u/.claude/shell-snapshots/snapshot-zsh-1760.sh && eval 'npm run dev' < /dev/null",
  );
  verdict = classifyPaneProcessTree([...base, toolShell, proc(111, 110, 5_500, "node vite")], 100, "claude");
  check("a command Claude's Bash tool runs keeps the pane awake, even early", !verdict.ok && verdict.reason === "other-processes", verdict);

  verdict = classifyPaneProcessTree([...base, proc(120, 101, 10 * 60_000, "node server.js")], 100, "claude");
  check("a process the agent started after booting keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);

  verdict = classifyPaneProcessTree([...base, proc(121, 104, 15 * 60_000, "node worker.js")], 100, "claude");
  check("a late grandchild under an MCP server keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);

  verdict = classifyPaneProcessTree([...base, proc(130, 100, -1_000, "node /home/u/app/node_modules/.bin/vite")], 100, "claude");
  check("a dev server the user backgrounded before the agent keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);

  verdict = classifyPaneProcessTree([...base, proc(131, 100, -1_500, "gitstatusd-linux-x86_64 -G v1.5.4 -s -1 -u -1")], 100, "claude");
  check("the prompt's git status daemon beside the agent is harmless", verdict.ok === true, verdict);

  verdict = classifyPaneProcessTree([...base.map((p) => (p.pid === 104 ? { ...p, startMs: null } : p))], 100, "claude");
  check("an unknown start time keeps the pane awake", !verdict.ok && verdict.reason === "process-list-unavailable", verdict);

  verdict = classifyPaneProcessTree(base, 100, "claude", { terminalPids: [100, 101, 102, 103, 104, 105] });
  check("every terminal holder inside the tree is fine", verdict.ok === true, verdict);

  verdict = classifyPaneProcessTree(base, 100, "claude", { terminalPids: [100, 101, 777] });
  check("a terminal holder outside the tree (a job the shell let go of) keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);

  // ── Prompt theme workers holding the terminal ──
  // A Claude typed into a plain zsh pane (Codara starts it `zsh -l`) whose
  // prompt theme, powerlevel10k, started its git status workers while the
  // shell loaded: copies of the pane's shell that disowned themselves (parent
  // 1), in the shell's session and on its terminal, one running gitstatusd.
  // gitstatus forks them from one subshell that then exits (1009), so they
  // are all in its process group; a job is in a group of its own.
  {
    const SID = 1000;
    const GITSTATUS_GROUP = 1009;
    const s = (entry, sessionId = SID, processGroupId = entry.pid) => ({ ...entry, sessionId, processGroupId });
    const g = (entry, processGroupId = GITSTATUS_GROUP) => s(entry, SID, processGroupId);
    const pShell = s(proc(1000, 1, -5 * 60_000, "/usr/bin/zsh -l"));
    const pTree = [
      pShell,
      s(proc(1001, 1000, 0, "node /usr/local/bin/claude")),
      s(proc(1002, 1001, 1_000, "npm exec @modelcontextprotocol/server-github"), SID, 1001),
      s(proc(1003, 1002, 1_000, "sh -c mcp-server-github"), SID, 1001),
      s(proc(1004, 1001, 2_000, "/home/u/.local/bin/uv run mcp-hetzner"), SID, 1001),
    ];
    const workers = [
      g(proc(1010, 1, -5 * 60_000 + 400, "/usr/bin/zsh -l")),
      g(proc(1011, 1, -5 * 60_000 + 400, "/usr/bin/zsh -l")),
      g(proc(1012, 1, -5 * 60_000 + 900, "/usr/bin/zsh -l")),
      g(proc(1013, 1012, -5 * 60_000 + 900, "/home/u/.cache/gitstatus/gitstatusd-linux-x86_64 -G v1.5.4 -s -1 -u -1 -t 16")),
    ];
    const holders = (...extra) => [...pTree, ...workers, ...extra].map((entry) => entry.pid);
    const prompt = (extra = [], options = {}) =>
      classifyPaneProcessTree([...pTree, ...workers, unrelated, ...extra], 1000, "claude", {
        terminalPids: options.terminalPids ?? holders(...extra),
      });
    const refusedFor = (v, re) => !v.ok && v.reason === "other-processes" && re.test(v.detail ?? "");

    verdict = prompt();
    check(
      "the prompt theme's workers on the terminal let the pane sleep, and the verdict says which",
      verdict.ok === true &&
        verdict.agentPid === 1001 &&
        verdict.note === "prompt helpers 1010 zsh, 1011 zsh, 1012 zsh, 1013 gitstatusd-linux-x86_64" &&
        JSON.stringify([...verdict.pids].sort((a, b) => a - b)) === "[1000,1001,1002,1003,1004]",
      verdict,
    );
    verdict = classifyPaneProcessTree([...pTree, unrelated], 1000, "claude", { terminalPids: pTree.map((entry) => entry.pid) });
    check("a pane with no holder outside its tree is judged as before, with no note", verdict.ok === true && verdict.note === undefined, verdict);

    verdict = prompt([s(proc(1020, 1, 10 * 60_000, "sleep 3600"))]);
    check(
      "a disowned job beside the workers keeps the pane awake, named by program and age only",
      refusedFor(verdict, /^terminal holder 1020 sleep \+900s: not the pane's shell$/),
      verdict,
    );
    verdict = prompt([s(proc(1021, 1, -5 * 60_000 + 2_000, "node /home/u/app/node_modules/.bin/vite --port 5173"))]);
    check(
      "a `nohup npm run dev &` started as the shell loaded keeps the pane awake",
      refusedFor(verdict, /^terminal holder 1021 node \+2s: not the pane's shell$/),
      verdict,
    );
    verdict = prompt([s(proc(1022, 1, 3 * 60_000, "/usr/bin/zsh -l"))]);
    check("a copy of the shell started well after it (a subshell typed later) keeps the pane awake", refusedFor(verdict, /^terminal holder 1022 zsh \+480s: started apart/), verdict);
    verdict = prompt([g(proc(1023, 1, -5 * 60_000 + 25_000, "/usr/bin/zsh -l"), 1035), g(proc(1024, 1023, -5 * 60_000 + 25_000, "gitstatusd-linux-x86_64"), 1035)]);
    check("a copy of the shell started inside the stated window passes", verdict.ok === true, verdict);
    verdict = prompt([s(proc(1032, 1, -5 * 60_000 + 10_000, "/usr/bin/zsh -l"))]);
    check(
      "a childless copy that did not start with gitstatus's workers (an rc file's background loop of builtins) keeps the pane awake",
      refusedFor(verdict, /^terminal holder 1032 zsh \+10s: not in the git status daemon's process group$/),
      verdict,
    );
    // Start times are read in whole seconds: a loop the rc file put in the
    // background just before the first prompt reads as starting with them.
    verdict = prompt([s(proc(1034, 1, -5 * 60_000 + 400, "/usr/bin/zsh -l"))]);
    check(
      "a childless copy that started with gitstatus's workers but in a group of its own keeps the pane awake",
      refusedFor(verdict, /^terminal holder 1034 zsh \+0s: not in the git status daemon's process group$/),
      verdict,
    );
    verdict = prompt([s(proc(1034, 1, -5 * 60_000 + 400, "/usr/bin/zsh -l"), SID, 1000)]);
    check(
      "a childless copy in the pane shell's group (a loop started without job control) keeps the pane awake",
      refusedFor(verdict, /^terminal holder 1034 zsh \+0s: not in the git status daemon's process group$/),
      verdict,
    );
    verdict = prompt([s(proc(1034, 1, -5 * 60_000 + 400, "/usr/bin/zsh -l"), SID, null)]);
    check("a copy whose process group cannot be read keeps the pane awake", refusedFor(verdict, /^terminal holder 1034 zsh \+0s: not in the git status daemon's process group$/), verdict);
    verdict = classifyPaneProcessTree([...pTree, ...workers, unrelated].map((entry) => ({ ...entry, processGroupId: null })), 1000, "claude", { terminalPids: holders() });
    check("a listing without process groups refuses", refusedFor(verdict, /not in the git status daemon's process group$/), verdict);
    verdict = prompt([g(proc(1036, 1, 60_000, "node /home/u/watcher.js"))], { terminalPids: holders() });
    check(
      "anything else in gitstatus's process group keeps the pane awake, even off the terminal and outside the copies",
      refusedFor(verdict, /^terminal holder 1036 node \+360s: in the git status daemon's process group$/),
      verdict,
    );
    {
      const inShellGroup = (entry) => (entry.processGroupId === GITSTATUS_GROUP ? { ...entry, processGroupId: 1000 } : entry);
      verdict = classifyPaneProcessTree([...pTree, ...workers, unrelated].map(inShellGroup), 1000, "claude", { terminalPids: holders() });
      check("workers and daemon in the pane shell's own group keep the pane awake", refusedFor(verdict, /not in the git status daemon's process group$/), verdict);
    }
    verdict = classifyPaneProcessTree(
      [...pTree, unrelated, ...workers.slice(0, 2), g(proc(1033, 1011, -5 * 60_000 + 400, "conhost.exe 0x4"))],
      1000,
      "claude",
      { terminalPids: [...pTree.map((entry) => entry.pid), 1010, 1011, 1033] },
    );
    check("another known helper under a copy does not stand in for gitstatusd", refusedFor(verdict, /no git status daemon/), verdict);
    verdict = prompt([g(proc(1025, 1011, 60_000, "node /home/u/watcher.js"))], { terminalPids: holders() });
    check(
      "a worker with a child that is not a known helper keeps the pane awake, even when the child left the terminal",
      refusedFor(verdict, /^terminal holder 1025 node \+360s: under a prompt helper$/),
      verdict,
    );
    verdict = prompt([g(proc(1026, 1011, -5 * 60_000 + 400, "/usr/bin/zsh -l")), g(proc(1027, 1026, -5 * 60_000 + 400, "uname -sm"))]);
    check("anything under a nested copy is judged too", refusedFor(verdict, /^terminal holder 1027 uname \+0s: under a prompt helper$/), verdict);
    verdict = prompt([g(proc(1026, 1011, -5 * 60_000 + 400, "/usr/bin/zsh -l"))]);
    check("a nested copy of the shell under a worker passes", verdict.ok === true, verdict);
    verdict = prompt([s(proc(1028, 1, -5 * 60_000 + 400, "/usr/bin/zsh -l"), 2000)]);
    check("a copy of the shell in another session keeps the pane awake", refusedFor(verdict, /^terminal holder 1028 zsh \+0s: another session$/), verdict);
    verdict = prompt([s(proc(1029, 1, null, "/usr/bin/zsh -l"))]);
    check("a holder whose start time cannot be read keeps the pane awake", refusedFor(verdict, /^terminal holder 1029 zsh: start unknown$/), verdict);
    verdict = prompt([s(proc(1030, 1, -5 * 60_000 + 400, ""))]);
    check("a holder whose command cannot be read keeps the pane awake", refusedFor(verdict, /^terminal holder 1030 \? \+0s: not the pane's shell$/), verdict);
    verdict = prompt([], { terminalPids: [...holders(), 4_000_001] });
    check("a holder the listing does not have keeps the pane awake", refusedFor(verdict, /^terminal holder 4000001: not listed$/), verdict);
    const noSession = (entry) => ({ ...entry, sessionId: null });
    verdict = classifyPaneProcessTree([...pTree, ...workers].map(noSession), 1000, "claude", { terminalPids: holders() });
    check(
      "a listing without sessions (ps: macOS, or Linux without /proc) refuses as before",
      refusedFor(verdict, /^terminal holder 1010 zsh \+0s: session unknown$/),
      verdict,
    );
    verdict = classifyPaneProcessTree([...pTree, ...workers.slice(0, 2), unrelated], 1000, "claude", { terminalPids: holders().filter((pid) => pid < 1012) });
    check("copies of the shell with no git status daemon among them keep the pane awake", refusedFor(verdict, /no git status daemon/), verdict);
    verdict = classifyPaneProcessTree([...pTree, unrelated, g(proc(1031, 1, -5 * 60_000 + 400, "gitstatusd-linux-x86_64 -G v1.5.4"))], 1000, "claude", {
      terminalPids: [...pTree.map((entry) => entry.pid), 1031],
    });
    check("a git status daemon no worker shell owns keeps the pane awake", refusedFor(verdict, /^terminal holder 1031 gitstatusd-linux-x86_64 \+0s: not the pane's shell$/), verdict);

    // A pane whose shell runs a command: its copies run it too.
    const icShell = "/usr/bin/zsh -ic claude --resume abc; exec zsh -i";
    const icTree = [{ ...pTree[0], command: icShell }, ...pTree.slice(1)];
    const icWorkers = workers.map((entry) => (entry.pid === 1013 ? entry : { ...entry, command: icShell }));
    verdict = classifyPaneProcessTree([...icTree, ...icWorkers], 1000, "claude", { terminalPids: holders() });
    check("copies of a shell that runs a command keep the pane awake", refusedFor(verdict, /^terminal holder 1010 zsh \+0s: the pane's shell runs a command$/), verdict);

    // Codara's bash integration: `bash --rcfile <its rc> -i`.
    const bashShell = "/bin/bash --rcfile /home/u/.cache/spark/shell-integration/bash/bashrc -i";
    const asBash = (entry) => (entry.command === "/usr/bin/zsh -l" ? { ...entry, command: bashShell } : entry);
    verdict = classifyPaneProcessTree([...pTree, ...workers].map(asBash), 1000, "claude", { terminalPids: holders() });
    check("bash with Codara's rc file and the same workers may sleep", verdict.ok === true && /1010 bash/.test(verdict.note ?? ""), verdict);
  }

  // ── powerlevel10k's async worker holding the terminal ──
  // internal/worker.zsh, _p9k_worker_start: a process substitution the theme
  // put in a group of its own (4104) forks the worker (4102), which reads its
  // requests from a named pipe called after the pane's shell (4101), and a
  // keepalive (4103), then execs `true` and exits. Both are copies of the
  // shell, disowned to init, in its session and on its terminal. gitstatus's
  // copies (4106, 4107) and daemon (4108) share the group of their own
  // subshell (4105), as above.
  {
    const SID = 4101;
    const at = (offsetMs) => -5 * 60_000 + offsetMs;
    const s = (entry, processGroupId = entry.pid, extra = {}) => ({ ...entry, sessionId: SID, processGroupId, ...extra });
    const ZSH = "/usr/bin/zsh -l";
    const FIFO = "/tmp/p10k.worker.1000.4101.1792000000.fifo (deleted)";
    const pTree = [
      s(proc(4101, 1, at(0), ZSH)),
      s(proc(4110, 4101, 0, "node /usr/local/bin/claude")),
      s(proc(4111, 4110, 1_000, "npm exec @modelcontextprotocol/server-github"), 4110),
    ];
    const gitstatus = [
      s(proc(4106, 1, at(400), ZSH), 4105),
      s(proc(4107, 1, at(900), ZSH), 4105),
      s(proc(4108, 4107, at(900), "/home/u/.cache/gitstatus/gitstatusd-linux-x86_64 -G v1.5.4 -s -1 -u -1 -t 16"), 4105),
    ];
    const worker = s(proc(4102, 1, at(600), ZSH), 4104, { stdinFifo: FIFO });
    const keepalive = s(proc(4103, 1, at(600), ZSH), 4104);
    const theme = [...gitstatus, worker, keepalive];
    const census = (list, options = {}) =>
      classifyPaneProcessTree([...pTree, ...list, unrelated], 4101, "claude", {
        terminalPids: options.terminalPids ?? [...pTree, ...list].map((entry) => entry.pid),
      });
    const refusedFor = (v, re) => !v.ok && v.reason === "other-processes" && re.test(v.detail ?? "");
    const NOT_IN_GROUP = /not in the git status daemon's process group$/;

    verdict = census(theme);
    check(
      "the theme's async worker and keepalive, beside gitstatus, let the pane sleep and are named among the helpers that end with it",
      verdict.ok === true &&
        verdict.agentPid === 4110 &&
        verdict.note === "prompt helpers 4102 zsh, 4103 zsh, 4106 zsh, 4107 zsh, 4108 gitstatusd-linux-x86_64" &&
        JSON.stringify(verdict.pids) === "[4101,4110,4111]",
      verdict,
    );
    verdict = census([worker, keepalive]);
    check("the async worker alone (gitstatus turned off) lets the pane sleep", verdict.ok === true && verdict.note === "prompt helpers 4102 zsh, 4103 zsh", verdict);
    verdict = census([...gitstatus, { ...worker, stdinFifo: "/tmp/p10k.worker.1000.4101.1792000000.fifo" }, keepalive]);
    check("the worker's pipe still under its name passes too", verdict.ok === true, verdict);
    // The worker leaves its last request's process substitution unreaped.
    const lastRequest = s(proc(4131, 4102, 4 * 60_000, "[zsh]"), 4104, { zombie: true });
    verdict = census([...theme, lastRequest]);
    check("a childless zombie under the worker passes, whenever it started", verdict.ok === true && /4131 \[zsh\]$/.test(verdict.note ?? ""), verdict);
    verdict = census([...theme, { ...lastRequest, zombie: undefined }]);
    check("the same process not known to be a zombie keeps the pane awake", refusedFor(verdict, /^terminal holder 4131 \[zsh\] \+\d+s: under a prompt helper$/), verdict);
    verdict = census([...theme, lastRequest, s(proc(4132, 4131, 4 * 60_000, "sleep 600"), 4104)]);
    check("a zombie with a child still under it keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);
    verdict = census([...theme, s(proc(4133, 1, at(600), "[zsh]"), 4104, { zombie: true })]);
    check("a zombie outside the copies is not let through", refusedFor(verdict, /^terminal holder 4133 \[zsh\] \+1s: not the pane's shell$/), verdict);

    // Negative controls: each must keep the pane awake.
    verdict = census([...theme, s(proc(4120, 1, at(400), ZSH))]);
    check(
      "a loop of the same shell in a group of its own, without the worker's pipe, keeps the pane awake",
      refusedFor(verdict, /^terminal holder 4120 zsh \+0s: not in the git status daemon's process group$/),
      verdict,
    );
    verdict = census([...gitstatus, s(proc(4120, 1, at(400), ZSH), 4120, { stdinFifo: FIFO })]);
    check("a copy reading the worker's pipe that leads its own group (a job, not the theme's subshell) keeps the pane awake", refusedFor(verdict, NOT_IN_GROUP), verdict);
    verdict = census([...gitstatus, { ...worker, stdinFifo: "/tmp/p10k.worker.1000.4201.1792000000.fifo (deleted)" }, keepalive]);
    check("a worker whose pipe names another shell's pid keeps the pane awake", refusedFor(verdict, /^terminal holder 4102 zsh \+1s: not in the git status daemon's process group$/), verdict);
    verdict = census([...gitstatus, { ...worker, stdinFifo: "/tmp/build-queue.fifo" }, keepalive]);
    check("a copy reading some other named pipe keeps the pane awake", refusedFor(verdict, NOT_IN_GROUP), verdict);
    verdict = census([...gitstatus, worker, { ...keepalive, stdinFifo: FIFO }]);
    check("two copies reading the worker's pipe in one group keep the pane awake", refusedFor(verdict, NOT_IN_GROUP), verdict);
    verdict = census([...theme, s(proc(4130, 4102, 10 * 60_000, "node /home/u/app/node_modules/.bin/vite build --watch"), 4104)]);
    check("a worker with a real child under it (a build) keeps the pane awake", refusedFor(verdict, /^terminal holder 4130 node \+\d+s: under a prompt helper$/), verdict);
    verdict = census([...theme, s(proc(4130, 4103, at(600), "df -P ."), 4104)]);
    check("even a child started with the worker keeps the pane awake when it is not a copy of the shell", refusedFor(verdict, /^terminal holder 4130 df \+1s: under a prompt helper$/), verdict);
    verdict = census([...gitstatus, { ...worker, startMs: T0 + at(PROMPT_HELPER_START_WINDOW_MS + 5_000) }, keepalive]);
    check("a worker-shaped copy started outside the window keeps the pane awake", refusedFor(verdict, /^terminal holder 4102 zsh \+35s: started apart from the pane's shell$/), verdict);
    verdict = classifyPaneProcessTree([...pTree, ...theme, unrelated, s(proc(4140, 1, 60_000, "node /home/u/watcher.js"), 4104)], 4101, "claude", {
      terminalPids: [...pTree, ...theme].map((entry) => entry.pid),
    });
    check("anything else in the worker's group keeps the pane awake, even off the terminal", refusedFor(verdict, /^terminal holder 4140 node \+\d+s: in the prompt worker's process group$/), verdict);
    verdict = census([...gitstatus, s(proc(4104, 1, at(600), ZSH), 4104), worker, keepalive], { terminalPids: [...pTree, ...gitstatus, worker, keepalive].map((entry) => entry.pid) });
    check("a worker group whose leader is still alive keeps the pane awake", refusedFor(verdict, /^terminal holder 4102 zsh \+1s: not in the git status daemon's process group$/), verdict);
    verdict = census([...gitstatus, { ...worker, processGroupId: 4101 }, { ...keepalive, processGroupId: 4101 }]);
    check("a worker in the pane shell's own group keeps the pane awake", refusedFor(verdict, NOT_IN_GROUP), verdict);
    verdict = census([...gitstatus, { ...worker, processGroupId: 4105 }, { ...keepalive, processGroupId: 4105 }]);
    check("a pipe reader in gitstatus's group is judged as gitstatus's copy", verdict.ok === true, verdict);
    verdict = census([...gitstatus, worker, keepalive].map((entry) => ({ ...entry, sessionId: null })));
    check("a listing without sessions refuses", refusedFor(verdict, /session unknown$/), verdict);
    verdict = census([...gitstatus, worker, keepalive].map((entry) => ({ ...entry, processGroupId: null })));
    check("a listing without process groups refuses", refusedFor(verdict, NOT_IN_GROUP), verdict);
    verdict = census([...gitstatus, { ...worker, stdinFifo: undefined }, keepalive]);
    check("a listing without standard inputs (ps: macOS, or an unreadable /proc) refuses", refusedFor(verdict, /^terminal holder 4102 zsh \+1s: not in the git status daemon's process group$/), verdict);
    verdict = census([{ ...worker, stdinFifo: null }, keepalive]);
    check("without gitstatus and without the pipe, the copies keep the pane awake", refusedFor(verdict, /no git status daemon/), verdict);
  }

  // ── Reading the standard-input pipes (Linux /proc) ──
  {
    const links = {
      "/proc/4102/fd/0": ["/tmp/p10k.worker.1000.4101.1792000000.fifo (deleted)", true],
      "/proc/4103/fd/0": ["/dev/null", false],
      "/proc/4106/fd/0": ["pipe:[90210]", true],
    };
    const readlink = async (p) => {
      if (!links[p]) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return links[p][0];
    };
    links["/proc/4107/fd/0"] = ["/mnt/share/input.txt", false];
    links["/proc/4108/fd/0"] = ["/tmp/p10k.worker.1000.4101.1792000000.fifo", false];
    const followed = [];
    const isFifo = async (p) => {
      followed.push(p);
      if (!links[p]) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return links[p][1];
    };
    const read = await readStandardInputFifos([4102, 4103, 4106, 4107, 4108, 4199, 4102], { platform: "linux", readlink, isFifo });
    check(
      "only named pipes are read as evidence, by path",
      JSON.stringify([...read]) === JSON.stringify([[4102, "/tmp/p10k.worker.1000.4101.1792000000.fifo (deleted)"]]),
      [...read],
    );
    check(
      "only an input named like a worker pipe is followed (a file on a hung mount could block)",
      JSON.stringify(followed.sort()) === JSON.stringify(["/proc/4102/fd/0", "/proc/4108/fd/0"]),
      followed,
    );
    const elsewhere = await readStandardInputFifos([4102], { platform: "darwin", readlink, isFifo });
    check("other platforms read no pipes", elsewhere.size === 0, [...elsewhere]);
    const marked = withStandardInputs([proc(4102, 1, 0, "/usr/bin/zsh -l"), proc(4103, 1, 0, "/usr/bin/zsh -l")], read);
    check("the pipes join the listing", marked[0].stdinFifo === read.get(4102) && marked[1].stdinFifo === undefined, marked);
  }
  for (const [command, bare] of [
    ["/usr/bin/zsh -l", true],
    ["-zsh", true],
    ["zsh", true],
    ["/bin/bash --login -i", true],
    ["bash -il", true],
    ["/bin/bash --rcfile /home/u/.cache/spark/shell-integration/bash/bashrc -i", true],
    ["fish --interactive", true],
    ["/usr/bin/zsh -ic claude", false],
    ["/usr/bin/zsh -l -c npm run dev", false],
    ["bash -lc npm test", false],
    ["bash /home/u/watch.sh", false],
    ["bash --rcfile", false],
    ["bash --rcfile /home/u/My Files/rc -i", false],
    ["zsh -s", false],
    ["pwsh -NoLogo", false],
    ["node /usr/local/bin/claude", false],
    ["/opt/zsh tools/run", false],
  ]) {
    check(`${bare ? "a bare shell" : "not a bare shell"}: ${command}`, isBareShellCommand(command) === bare, command);
  }

  // Launcher chain: the shell runs npx, npx runs sh -c, that runs the CLI.
  const chain = [
    proc(200, 1, -3_000, "/bin/bash --noprofile --norc -ic npx @anthropic-ai/claude-code; exec bash -i"),
    proc(201, 200, -2_000, "npm exec @anthropic-ai/claude-code"),
    proc(202, 201, -1_000, "sh -c claude"),
    proc(203, 202, 0, "node /home/u/.npm/_npx/9/node_modules/.bin/claude"),
    proc(204, 203, 1_000, "npm exec claude-mcp-helper"),
  ];
  verdict = classifyPaneProcessTree(chain, 200, "claude");
  // `npm exec @anthropic-ai/claude-code` already names the CLI, so the
  // launcher counts as the agent and everything below it as its boot.
  check("a launcher chain around the agent is part of it", verdict.ok === true && [201, 203].includes(verdict.agentPid), verdict);

  // Codex: the node wrapper and its native binary, then a tool command.
  const codex = [
    proc(300, 1, -1_000, "/usr/bin/zsh -f -ic codex resume abc; exec zsh -i"),
    proc(301, 300, 0, "node /usr/lib/node_modules/@openai/codex/bin/codex.js resume abc"),
    proc(302, 301, 300, "/usr/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex resume abc"),
  ];
  verdict = classifyPaneProcessTree(codex, 300, "codex");
  check("codex's wrapper and native binary may sleep", verdict.ok === true && verdict.agentPid === 301, verdict);
  verdict = classifyPaneProcessTree([...codex, proc(303, 302, 4_000, "/bin/bash -lc 'npm test'")], 300, "codex");
  check("a login shell running a codex tool command keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);

  // Codex's own code mode host, as a real pane showed it: Codex (started by
  // Codara with `-c` overrides, so not on the shared app-server daemon) runs
  // its MCP servers at boot and the host at its first turn, 83 s later, and
  // keeps it after the turn.
  {
    const bin = "/opt/fake-codex/releases/1.0.0/bin";
    const exe = (entry, path) => ({ ...entry, executable: path });
    const shell = proc(600, 1, -1_000, "/bin/bash --noprofile --norc -ic codex -c mcp_servers.x={} resume abc --yolo");
    const agent = exe(proc(601, 600, 0, `${bin}/codex -c mcp_servers.x={} resume abc --yolo`), `${bin}/codex`);
    const mcpServer = proc(602, 601, 8_000, "python3 /opt/fake-mcp/server.py");
    const host = exe(proc(603, 601, 83_000, `${bin}/codex-code-mode-host --listen grpc+stdio://`), `${bin}/codex-code-mode-host`);
    const pane = [shell, agent, mcpServer, host];
    verdict = classifyPaneProcessTree(pane, 600, "codex");
    check(
      "codex: an idle pane with only its MCP servers and its own code mode host may sleep",
      verdict.ok === true && verdict.agentPid === 601 && verdict.pids.includes(603) && /codex helpers 603 codex-code-mode-host \+83s/.test(verdict.note ?? ""),
      verdict,
    );
    check(
      "codex: the probe asks for the host's and its parent's executables only",
      JSON.stringify(codexHelperProbePids(pane.map(({ executable, ...rest }) => rest), 600, "codex")) === JSON.stringify([601, 603]) &&
        codexHelperProbePids(pane, 600, "claude").length === 0,
      codexHelperProbePids(pane, 600, "codex"),
    );
    check(
      "codex: the probe looks only in the pane's tree",
      codexHelperProbePids([...pane, proc(700, 1, 0, `${bin}/codex-code-mode-host --listen grpc+stdio://`)], 600, "codex").includes(700) === false,
    );
    verdict = classifyPaneProcessTree([...pane, proc(604, 601, 120_000, "sleep 913")], 600, "codex");
    check(
      "codex: the host plus a command the agent left running stays awake, naming the command",
      !verdict.ok && verdict.reason === "other-processes" && /^late child 604 sleep \+120s$/.test(verdict.detail ?? ""),
      verdict,
    );
    verdict = classifyPaneProcessTree([...pane, proc(604, 601, 120_000, "/usr/bin/zsh -lc 'npm run dev'")], 600, "codex");
    check("codex: the host plus a tool shell stays awake", !verdict.ok && /^tool shell 604/.test(verdict.detail ?? ""), verdict);
    verdict = classifyPaneProcessTree([...pane, proc(604, 603, 90_000, "node /tmp/fake-work.js")], 600, "codex");
    check(
      "codex: a process under the host is judged on its own",
      !verdict.ok && /^late child 604 node \+90s$/.test(verdict.detail ?? ""),
      verdict,
    );
    const lookalikes = [
      ["no executable read (macOS, Windows, unreadable /proc)", proc(603, 601, 83_000, `${bin}/codex-code-mode-host --listen grpc+stdio://`), agent],
      ["its file in another folder", exe({ ...host }, "/tmp/fake-elsewhere/codex-code-mode-host"), agent],
      ["another program under the name (exec -a)", exe({ ...host }, "/usr/bin/sleep"), agent],
      ["the name only in its arguments", exe(proc(603, 601, 83_000, `/usr/bin/sleep 900 ${bin}/codex-code-mode-host`), `${bin}/codex-code-mode-host`), agent],
      ["its parent's executable unknown", host, proc(601, 600, 0, `${bin}/codex -c mcp_servers.x={} resume abc --yolo`)],
      ["its parent not Codex's executable", host, exe({ ...agent }, `${bin}/node`)],
    ];
    for (const [name, candidate, parent] of lookalikes) {
      verdict = classifyPaneProcessTree([shell, parent, mcpServer, candidate], 600, "codex");
      check(`codex: a look-alike host stays a late child: ${name}`, !verdict.ok && /^late child 603 /.test(verdict.detail ?? ""), verdict);
    }
    // Run by a shell the agent used: its parent is no Codex.
    verdict = classifyPaneProcessTree(
      [shell, agent, mcpServer, proc(604, 601, 82_000, "/bin/sh -c fake"), exe({ ...host, parentPid: 604 }, `${bin}/codex-code-mode-host`)],
      600,
      "codex",
    );
    check("codex: a host started by another process under Codex stays awake", !verdict.ok && verdict.reason === "other-processes", verdict);
    // npm's Codex: the wrapper is the agent, the native binary starts the host.
    const vendor = "/opt/fake-npm/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex";
    verdict = classifyPaneProcessTree(
      [
        proc(300, 1, -1_000, "/usr/bin/zsh -f -ic codex resume abc; exec zsh -i"),
        exe(proc(301, 300, 0, "node /opt/fake-npm/lib/node_modules/@openai/codex/bin/codex.js resume abc"), "/usr/bin/node"),
        exe(proc(302, 301, 300, `${vendor}/codex resume abc`), `${vendor}/codex`),
        exe(proc(303, 302, 95_000, `${vendor}/codex-code-mode-host --listen grpc+stdio://`), `${vendor}/codex-code-mode-host (deleted)`),
      ],
      300,
      "codex",
    );
    check("codex: under npm's wrapper the native binary's host may sleep too", verdict.ok === true && verdict.agentPid === 301, verdict);

    const links = new Map([
      ["/proc/601/exe", `${bin}/codex`],
      ["/proc/603/exe", `${bin}/codex-code-mode-host`],
      ["/proc/605/exe", "pipe:[1]"],
    ]);
    const readlink = async (path) => {
      if (!links.has(path)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return links.get(path);
    };
    const read = await readExecutables([601, 603, 604, 605, 603], { platform: "linux", readlink });
    check(
      "readExecutables: each readable /proc/<pid>/exe path, nothing for the rest",
      read.size === 2 && read.get(601) === `${bin}/codex` && read.get(603) === `${bin}/codex-code-mode-host`,
      [...read],
    );
    check("readExecutables: nothing outside Linux", (await readExecutables([601], { platform: "darwin", readlink })).size === 0);
    const withExe = withExecutables(pane.map(({ executable, ...rest }) => rest), read);
    verdict = classifyPaneProcessTree(withExe, 600, "codex");
    check("readExecutables + withExecutables: the read paths prove the host", verdict.ok === true, verdict);
  }

  // Codex can open its MCP servers with the session's first message, long
  // after boot, as a real pane showed. It starts them in its own session, each
  // in a group of its own; its tool commands, background terminals and `!`
  // commands each get a session of their own.
  {
    const at = (entry, sessionId, processGroupId) => ({ ...entry, sessionId, processGroupId });
    const shell = at(proc(620, 1, -1_000, "/bin/bash --noprofile --norc -ic codex resume abc --yolo"), 620, 620);
    const agent = at(proc(621, 620, 0, "/opt/fake-codex/bin/codex resume abc --yolo"), 620, 620);
    const servers = [
      at(proc(622, 621, 78_000, "python3 /opt/fake-mcp/server.py"), 620, 622),
      at(proc(623, 621, 78_000, "npm exec @fake/mcp-server@latest"), 620, 623),
      at(proc(624, 623, 78_500, "sh -c fake-mcp"), 620, 623),
      at(proc(625, 624, 78_600, "node /opt/fake-npx/node_modules/.bin/fake-mcp"), 620, 623),
      // The code mode host, without its executable: proved by where it runs.
      at(proc(626, 621, 83_000, "/opt/fake-codex/bin/codex-code-mode-host --listen grpc+stdio://"), 620, 626),
    ];
    const pane = [shell, agent, ...servers];
    verdict = classifyPaneProcessTree(pane, 620, "codex");
    check(
      "codex: MCP servers opened with the first message, and what they started with themselves, may sleep",
      verdict.ok === true && /codex helpers 622 python3 \+78s, 623 npm \+78s, 626 codex-code-mode-host \+83s, 624 sh \+79s, 625 node \+79s$/.test(verdict.note ?? ""),
      verdict,
    );
    verdict = classifyPaneProcessTree([shell, agent, ...servers.map((entry) => ({ ...entry, startMs: entry.startMs - 75_000 }))], 620, "codex");
    check("codex: servers opened at boot sleep without a note", verdict.ok === true && verdict.note === undefined, verdict);
    // Start times are whole seconds: a worker the server starts at once can read a second later.
    verdict = classifyPaneProcessTree([...pane, at(proc(627, 622, 79_000, "node /opt/fake-mcp/worker.js"), 620, 622)], 620, "codex");
    check("codex: a worker a server started with itself, one tick later, sleeps with it", verdict.ok === true && /627 node \+79s/.test(verdict.note ?? ""), verdict);
    const refused = [
      ["a background terminal started at boot", at(proc(627, 621, 1_000, "sleep 913"), 627, 627), /^background command 627 sleep \+1s$/],
      ["a background terminal (its own session)", at(proc(627, 621, 120_000, "sleep 913"), 627, 627), /^late child 627 sleep \+120s$/],
      ["a tool command (its own session)", at(proc(627, 621, 120_000, "/usr/bin/zsh -c 'npm run dev'"), 627, 627), /^late child 627 zsh \+120s$/],
      ["a late child in Codex's own group", at(proc(627, 621, 120_000, "node /tmp/fake-work.js"), 620, 620), /^late child 627 node/],
      ["a late child whose session is unknown", proc(627, 621, 120_000, "node /tmp/fake-work.js"), /^late child 627 node/],
      ["a shell in Codex's session, in a group of its own", at(proc(627, 621, 120_000, "/bin/sh -c fake"), 620, 627), /^late child 627 sh/],
      ["a process a server started later", at(proc(627, 622, 200_000, "node /tmp/fake-browser.js"), 620, 622), /^late child 627 node \+200s$/],
      // A turn calling a command-running tool of a server opened with the same
      // message: the command runs in the server's group and session.
      ["a command a server ran in its group during the turn", at(proc(627, 622, 98_000, "/bin/sh -c 'npm run dev'"), 620, 622), /^late child 627 sh \+98s$/],
      ["a process a server started a few seconds after itself", at(proc(627, 622, 84_000, "node /tmp/fake-work.js"), 620, 622), /^late child 627 node \+84s$/],
      // A fast server asked by a quick model to run a command 3 s after it
      // started: inside the server's start window, not within a second of it.
      ["a command a fast server ran 3 s after itself", at(proc(627, 622, 81_000, "/bin/sh -c 'npm run dev'"), 620, 622), /^late child 627 sh \+81s$/],
      ["a process started under a server's start-up chain seconds after its parent", at(proc(627, 625, 81_500, "node /tmp/fake-work.js"), 620, 623), /^late child 627 node \+82s$/],
      ["a process a server started outside its group", at(proc(627, 622, 78_500, "node /tmp/fake-work.js"), 620, 627), /^late child 627 node \+79s$/],
      ["a process a server started in another session", at(proc(627, 622, 78_500, "node /tmp/fake-work.js"), 627, 622), /^late child 627 node \+79s$/],
    ];
    for (const [name, extra, detail] of refused) {
      verdict = classifyPaneProcessTree([...pane, extra], 620, "codex");
      check(`codex: with its servers, ${name} stays awake`, !verdict.ok && verdict.reason === "other-processes" && detail.test(verdict.detail ?? ""), verdict);
    }
    // Run by a command Codex ran: in its session and group, but its parent is no Codex.
    verdict = classifyPaneProcessTree(
      [...pane, at(proc(627, 621, 120_000, "/opt/fake-tool"), 627, 627), at(proc(628, 627, 121_000, "python3 /opt/fake-mcp/server.py"), 620, 628)],
      620,
      "codex",
    );
    check("codex: a server-like process under a tool command stays awake", !verdict.ok && verdict.reason === "other-processes", verdict);

    // Codex layout (Codex 0.174, Linux), what isCodexOwnServer rests on:
    // servers get no session of their own, commands do. The same program
    // under Codex an hour after boot, told apart only by its session. If a
    // Codex release leaves a command in Codex's session, in a group of its
    // own, that command reads as the second case and sleeps: these two
    // checks and the proof then change together.
    const layout = (sessionId) => at(proc(627, 621, 3_600_000, "/opt/fake-tool/serve --port 3000"), sessionId, 627);
    verdict = classifyPaneProcessTree([...pane, layout(627)], 620, "codex");
    check(
      "codex layout: a command Codex ran (a session of its own) stays awake at any age",
      !verdict.ok && verdict.reason === "other-processes" && /^late child 627 serve \+3600s$/.test(verdict.detail ?? ""),
      verdict,
    );
    verdict = classifyPaneProcessTree([...pane, layout(620)], 620, "codex");
    check(
      "codex layout: a non-shell child in Codex's session leading its own group is taken for a server at any age",
      verdict.ok === true && /627 serve \+3600s/.test(verdict.note ?? ""),
      verdict,
    );
  }

  // Pi, by package path and by its bare name.
  verdict = classifyPaneProcessTree(
    [proc(400, 1, -1_000, "/bin/zsh -ic pi"), proc(401, 400, 0, "node /home/u/.npm-global/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js")],
    400,
    "pi",
  );
  check("pi by package path", verdict.ok === true, verdict);
  verdict = classifyPaneProcessTree([proc(410, 1, -1_000, "/bin/zsh -ic pi"), proc(411, 410, 0, "pi --session abc")], 410, "pi");
  check("pi by name", verdict.ok === true, verdict);

  // Windows: quoted paths with spaces, the console host beside the shell.
  const windows = [
    proc(500, 4, -2_000, "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -NoLogo -NoProfile -NoExit -Command claude --resume abc"),
    proc(501, 500, -1_900, "\\??\\C:\\Windows\\system32\\conhost.exe 0x4"),
    proc(
      502,
      500,
      0,
      "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Users\\Me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" --resume abc",
    ),
  ];
  verdict = classifyPaneProcessTree(windows, 500, "claude");
  check("windows npm claude with quoted paths may sleep", verdict.ok === true && verdict.agentPid === 502, verdict);
  verdict = classifyPaneProcessTree([...windows, proc(503, 502, 9 * 60_000, "C:\\Windows\\system32\\cmd.exe /d /s /c npm run dev")], 500, "claude");
  check("windows: a later child keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);
  // `npm run dev &` from a Git Bash tool call: bash exits, the server keeps
  // the pane's console but its parent is gone, so the tree cannot see it.
  // node-pty's kill takes every console process down, so it must count.
  const orphan = proc(504, 9_999, 5 * 60_000, "\"C:\\Program Files\\nodejs\\node.exe\" node_modules\\vite\\bin\\vite.js");
  verdict = classifyPaneProcessTree([...windows, orphan], 500, "claude", { terminalPids: [500, 502, 504] });
  check("windows: a server whose parent exited but still holds the console keeps the pane awake", !verdict.ok && verdict.reason === "other-processes" && /504/.test(verdict.detail ?? ""), verdict);
  verdict = classifyPaneProcessTree(windows, 500, "claude", { terminalPids: [500, 502] });
  check("windows: a console holding only the shell and the agent may sleep", verdict.ok === true, verdict);
  verdict = classifyPaneProcessTree(windows, 500, "claude", { terminalPids: [502] });
  check("a holder list without the pane's shell is not an answer", !verdict.ok && verdict.reason === "process-list-unavailable", verdict);

  check("quoted tokens collapse to one", normalizeCommandForMatch("\"C:\\Program Files\\x.exe\" 'a b' c") === "C:\\Program_Files\\x.exe a_b c");
  check("the root shell that names the agent is not the agent", commandRunsAgent("/usr/bin/zsh -f -ic claude; exec zsh -i", "claude") === false);
  check("current npm Pi package", commandRunsAgent("node /u/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", "pi"));
  check("native claude binary", commandRunsAgent("/home/u/.local/share/claude/versions/2.1.170 --resume x", "claude"));
  check("grok binary", commandRunsAgent("/home/u/.grok/downloads/grok-1.2.3 --resume x", "grok"));
  check("an MCP server is not codex", commandRunsAgent("node /srv/mcp/index.js", "codex") === false);

  // ── Antigravity: `agy` is one native binary, recognised by its exact name ──
  check("the agy binary is antigravity", commandRunsAgent("/home/u/.local/bin/agy --continue", "antigravity"));
  check("a bare agy is antigravity", commandRunsAgent("agy", "antigravity"));
  check("agy.exe is antigravity", commandRunsAgent("\"C:\\Users\\u\\AppData\\Local\\agy\\agy.exe\" --conversation c1", "antigravity"));
  for (const [name, command] of [
    ["the shell that typed it", "/usr/bin/zsh -f -ic agy; exec zsh -i"],
    ["a bash -c wrapper", "bash -c agy --continue"],
    ["a script named like it", "node /home/u/tools/agy.js"],
    ["a script under python", "python3 /home/u/bin/agy"],
    ["a program with agy in its name", "/usr/bin/agy-helper"],
    ["a program that only mentions it", "grep agy notes.txt"],
  ]) {
    check(`${name} is not antigravity`, commandRunsAgent(command, "antigravity") === false, command);
  }
  check("agy is not claude", commandRunsAgent("/home/u/.local/bin/agy", "claude") === false);
  const agyShell = proc(700, 1, -2_000, "/usr/bin/zsh -f -ic agy --continue; exec zsh -i");
  const agy = proc(701, 700, 0, "/home/u/.local/bin/agy --continue");
  const agyMcp = proc(702, 701, 1_000, "node /home/u/.local/bin/codara-mcp.cjs");
  verdict = classifyPaneProcessTree([agyShell, agy, agyMcp], 700, "antigravity");
  check("agy with the MCP servers it started at boot may sleep", verdict.ok === true && verdict.agentPid === 701, verdict);
  verdict = classifyPaneProcessTree([agyShell, agy, agyMcp, proc(703, 701, 10 * 60_000, "bash -c npm test")], 700, "antigravity");
  check("a command agy ran after boot keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);
  verdict = classifyPaneProcessTree([agyShell, agy, agyMcp, proc(705, 701, 500, "/home/u/.local/bin/agy -r other")], 700, "antigravity");
  check(
    "a second agy under the first, even at boot, keeps the pane awake",
    !verdict.ok && verdict.reason === "other-processes" && /second agy/.test(verdict.detail ?? ""),
    verdict,
  );
  verdict = classifyPaneProcessTree([agyShell, agy, agyMcp, proc(706, 701, 500, "/opt/Agent Tools/agy --continue")], 700, "antigravity");
  check("a second agy under a path with spaces keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);
  verdict = classifyPaneProcessTree(
    [proc(700, 1, -2_000, "/home/u/.local/bin/agy"), proc(707, 700, 0, "/home/u/.local/bin/agy -r other")],
    700,
    "antigravity",
  );
  check("an agy that replaced the pane's shell keeps the pane awake", !verdict.ok && verdict.reason === "other-processes", verdict);
  verdict = classifyPaneProcessTree(
    [proc(700, 1, -2_000, "/opt/Agent Tools/agy"), proc(708, 700, 0, "/home/u/.local/bin/agy")],
    700,
    "antigravity",
  );
  check("an agy under a path with spaces as the pane's process keeps it awake", !verdict.ok && verdict.reason === "other-processes", verdict);
  verdict = classifyPaneProcessTree(
    [agyShell, proc(709, 700, -1_000, "/opt/Agent Tools/agy --continue"), proc(710, 709, 0, "/home/u/.local/bin/agy")],
    700,
    "antigravity",
  );
  check("an agy under a path with spaces in the launcher chain keeps it awake", !verdict.ok && verdict.reason === "other-processes", verdict);
  verdict = classifyPaneProcessTree([proc(700, 1, -2_000, "/opt/bash tools/agy"), proc(713, 700, 0, "/home/u/.local/bin/agy")], 700, "antigravity");
  check("an agy under a folder named like a shell, as the pane's process, keeps it awake", !verdict.ok && verdict.reason === "other-processes", verdict);
  verdict = classifyPaneProcessTree(
    [agyShell, proc(714, 700, -1_000, "/opt/bash tools/agy --continue"), proc(715, 714, 0, "/home/u/.local/bin/agy")],
    700,
    "antigravity",
  );
  check("an agy under a folder named like a shell, in the launcher chain, keeps it awake", !verdict.ok && verdict.reason === "other-processes", verdict);
  verdict = classifyPaneProcessTree([agyShell, proc(711, 700, -1_000, "bash -c agy --continue"), proc(712, 711, 0, "/home/u/.local/bin/agy")], 700, "antigravity");
  check("a shell in the launcher chain that names agy is fine", verdict.ok === true && verdict.agentPid === 712, verdict);
  verdict = classifyPaneProcessTree([agyShell, proc(704, 700, 0, "node /home/u/tools/agy.js")], 700, "antigravity");
  check("a pane running only something named like agy has no agent", !verdict.ok && verdict.reason === "no-agent-process", verdict);

  check("legacy PowerShell date", parseWindowsCreationDate("/Date(1760000000000)/") === 1760000000000);
  check("ISO date", parseWindowsCreationDate("2026-10-15T10:00:00.000+02:00") === Date.parse("2026-10-15T08:00:00.000Z"));
  check("missing date is unknown", parseWindowsCreationDate(undefined) === null && parseWindowsCreationDate("") === null);
  const parsed = parseWindowsCensusList(
    JSON.stringify([
      { ProcessId: 10, ParentProcessId: 4, CreationDate: "/Date(1760000000000)/", CommandLine: "pwsh.exe", Name: "pwsh.exe" },
      { ProcessId: 11, ParentProcessId: 10, CreationDate: null, CommandLine: null, Name: "conhost.exe" },
      { ProcessId: "x", ParentProcessId: 1 },
    ]),
  );
  check(
    "windows listing parses rows and keeps unknowns unknown",
    Array.isArray(parsed) && parsed.length === 2 && parsed[1].startMs === null && parsed[1].command === "conhost.exe",
    parsed,
  );
  // ── Freed memory ──
  const withMemory = windows.map((p, i) => ({ ...p, memoryBytes: (i + 1) * 1024 * 1024 }));
  verdict = classifyPaneProcessTree(withMemory, 500, "claude");
  check("the verdict sums the memory of the pane's whole tree", verdict.ok === true && verdict.memoryBytes === 6 * 1024 * 1024, verdict);
  verdict = classifyPaneProcessTree(windows, 500, "claude");
  check("no memory column means no memory figure", verdict.ok === true && verdict.memoryBytes === null, verdict);
  verdict = classifyPaneProcessTree([withMemory[0], windows[1], withMemory[2]], 500, "claude");
  check("one process without a figure means no total, never a partial one", verdict.ok === true && verdict.memoryBytes === null, verdict);
  const parsedMemory = parseWindowsCensusList(
    JSON.stringify([
      { ProcessId: 10, ParentProcessId: 4, CommandLine: "pwsh.exe", WorkingSetSize: 4096 },
      { ProcessId: 11, ParentProcessId: 10, WorkingSetSize: null },
    ]),
  );
  check(
    "the Windows listing carries each process's working set",
    parsedMemory?.[0].memoryBytes === 4096 && parsedMemory?.[1].memoryBytes === null,
    parsedMemory,
  );
  check("a single row object parses too",parseWindowsCensusList(JSON.stringify({ ProcessId: 5, ParentProcessId: 4 }))?.length === 1);
  check("garbage is unknown, not empty", parseWindowsCensusList("not json") === null);

  // ── Terminal holders ──
  check("an unknown terminal on POSIX is unknown, not empty", (await listTerminalPids(null, "linux")) === null);
  check("an unknown terminal on macOS is unknown too", (await listPaneTerminalPids({ pid: 100, ttyPath: null }, "darwin")) === null);
  check(
    "the console list drops node-pty's own agent",
    JSON.stringify(consolePidsFromAgentMessage({ consoleProcessList: [500, 502, 9001] }, 9001)) === JSON.stringify([500, 502]),
  );
  check("an empty console list is unknown", consolePidsFromAgentMessage({ consoleProcessList: [] }, 1) === null);
  check("a malformed console list is unknown", consolePidsFromAgentMessage({ consoleProcessList: [500, "x"] }, 1) === null);
  check("no console list at all is unknown", consolePidsFromAgentMessage(null, 1) === null);
  check("a console that cannot be read is unknown", (await listConsolePids(process.pid)) === null);
  // node-pty's console-list agent answers and exits in the same tick, so its
  // exit can be seen before its message: the answer must still count. A
  // stand-in agent does the same here (forked like the real one).
  {
    // The shell and holder pids are above any pid Linux (2^22) or macOS
    // (99,999) hands out: if a forked stand-in got one of them as its pid,
    // listConsolePids would rightly drop it, so small made-up pids made this
    // check fail by chance.
    const shellPid = 5_000_001;
    const holderPid = 5_000_003;
    const answering = path.join(dir, "console-agent-answers.js");
    fs.writeFileSync(
      answering,
      "const shell = Number(process.argv[2]);\n" +
        `process.send({ consoleProcessList: [shell, ${holderPid}, process.pid] });\n` +
        "process.exit(0);\n",
    );
    const silent = path.join(dir, "console-agent-silent.js");
    fs.writeFileSync(silent, "process.exit(0);\n");
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push(await listConsolePids(shellPid, answering));
    check(
      "an agent that answers and exits at once is heard, minus its own pid",
      answers.every((pids) => JSON.stringify(pids) === JSON.stringify([shellPid, holderPid])),
      answers,
    );
    check("an agent that exits without answering is unknown", (await listConsolePids(shellPid, silent)) === null);
  }

  // ── Boot window, Codara's own MCP server, Windows tool shells ──
  const { AGENT_BOOT_WINDOW_MS, isToolShell } = require(outfile);
  check("the boot window is one minute", AGENT_BOOT_WINDOW_MS === 60_000, AGENT_BOOT_WINDOW_MS);
  const codaraMcp = (pid, parentPid, offset) =>
    proc(
      pid,
      parentPid,
      offset,
      "\"C:\\Users\\me\\AppData\\Local\\Programs\\spark-agent\\Codara Studio.exe\" C:\\Users\\me\\AppData\\Local\\Programs\\spark-agent\\resources\\codara-studio-mcp\\server.js",
    );
  verdict = classifyPaneProcessTree([...windows, codaraMcp(510, 502, 96_000)], 500, "claude");
  check("Codara's own MCP server connected a minute and a half late may sleep", verdict.ok === true, verdict);
  verdict = classifyPaneProcessTree(
    [...windows, codaraMcp(510, 502, 96_000), proc(511, 510, 20 * 60_000, "node worker.js")],
    500,
    "claude",
  );
  check("a late process under Codara's MCP server still keeps the pane awake", !verdict.ok && /late child 511/.test(verdict.detail ?? ""), verdict);
  verdict = classifyPaneProcessTree([...windows, codaraMcp(510, 500, 96_000)], 500, "claude");
  check("Codara's MCP server beside the agent instead of under it is a sibling", !verdict.ok && /sibling 510/.test(verdict.detail ?? ""), verdict);
  verdict = classifyPaneProcessTree(
    [...base, proc(140, 101, 90_000, "/Applications/Codara Studio.app/Contents/MacOS/Codara Studio /Applications/Codara Studio.app/Contents/Resources/codara-studio-mcp/server.js")],
    100,
    "claude",
  );
  check("macOS: Codara's MCP server with unquoted spaces is recognized", verdict.ok === true, verdict);
  verdict = classifyPaneProcessTree([...base, proc(141, 101, 90_000, "node /home/u/my-codara-studio-mcp-fork/server.js")], 100, "claude");
  check("a folder that only contains the name is not Codara's server", !verdict.ok && verdict.reason === "other-processes", verdict);
  verdict = classifyPaneProcessTree([...windows, proc(512, 502, 32_000, "pipx run analytics-mcp")], 500, "claude");
  check("a user MCP server 32 s after the agent is boot", verdict.ok === true, verdict);
  verdict = classifyPaneProcessTree([...windows, proc(513, 502, 61_000, "node C:\\srv\\mcp\\index.js --token=secret")], 500, "claude");
  check(
    "a child past the boot window keeps the pane awake, named without its arguments",
    !verdict.ok && verdict.detail === "late child 513 node +61s",
    verdict,
  );
  const psTool =
    "C:\\WINDOWS\\system32\\cmd.exe /d /s /c \"\"C:\\WINDOWS\\System32\\chcp.com\" 65001 >nul & \"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -NoProfile -Command \"npm run dev\"\"";
  verdict = classifyPaneProcessTree([...windows, proc(514, 502, 2_000, psTool)], 500, "claude");
  check("Claude's PowerShell tool on Windows keeps the pane awake, even at boot", !verdict.ok && /^tool shell 514/.test(verdict.detail ?? ""), verdict);
  check(
    "the PowerShell tool with Windows PowerShell 5 and lower case is a tool shell",
    isToolShell("c:\\windows\\system32\\cmd.exe /d /s /c \"\"c:\\windows\\system32\\chcp.com\" 65001 >nul & \"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Command x\""),
  );
  check(
    "an MCP server started through cmd /c npx is not a tool shell",
    !isToolShell("C:\\WINDOWS\\system32\\cmd.exe /d /s /c \"npx ^\"-y^\" ^\"@upstash/context7-mcp@latest^\"\""),
  );
  check(
    "Claude's Git Bash tool shell with Windows paths is a tool shell",
    isToolShell("\"C:\\Program Files\\Git\\bin\\bash.exe\" -c \"source /c/Users/me/.claude/shell-snapshots/snapshot-bash-1.sh && eval 'npm test'\""),
  );
  verdict = classifyPaneProcessTree([...windows, proc(515, 502, 9 * 60_000, "C:\\Windows\\system32\\cmd.exe /d /s /c npm run dev")], 500, "claude");
  check("a late cmd.exe is a late child, not a tool shell", !verdict.ok && /^late child 515/.test(verdict.detail ?? ""), verdict);

  // ── Real trees from a Windows 11 machine (scripts/fixtures/agent-hibernation) ──
  const golden = JSON.parse(
    fs.readFileSync(path.join(__dirname, "fixtures", "agent-hibernation", "win11-claude-panes.json"), "utf8"),
  );
  const fromFixture = (rows) => rows.map((row) => proc(row.pid, row.parentPid, row.startOffsetMs, row.command));
  const rich = fromFixture(golden.withMcpServers);
  const richRoot = golden.withMcpServers[0].pid;
  const richAgent = golden.withMcpServers[1].pid;
  verdict = classifyPaneProcessTree(rich, richRoot, "claude");
  check(
    "real tree: claude.exe with npx, pipx, uv and Codara MCP servers may sleep",
    verdict.ok === true && verdict.agentPid === richAgent,
    verdict,
  );
  verdict = classifyPaneProcessTree(rich, richRoot, "claude", { bootWindowMs: 20_000 });
  check("real tree: the old 20 s window refused it as a late child", !verdict.ok && /^late child/.test(verdict.detail ?? ""), verdict);
  verdict = classifyPaneProcessTree([...rich, proc(99_001, richAgent, 5 * 60_000, psTool)], richRoot, "claude");
  check("real tree plus a PowerShell tool command stays awake", !verdict.ok && /^tool shell/.test(verdict.detail ?? ""), verdict);
  verdict = classifyPaneProcessTree(
    [...rich, proc(99_002, richAgent, 10 * 60_000, "\"C:\\Program Files\\nodejs\\node.exe\" node_modules\\vite\\bin\\vite.js")],
    richRoot,
    "claude",
  );
  check("real tree plus a late dev server stays awake", !verdict.ok && /^late child 99002 node\.exe/.test(verdict.detail ?? ""), verdict);
  const late = fromFixture(golden.lateCodaraMcp);
  verdict = classifyPaneProcessTree(late, golden.lateCodaraMcp[0].pid, "claude");
  check("real tree: Codara's MCP server at +95 s may sleep", verdict.ok === true, verdict);

  // ── What the pane's tree holds (POSIX) ──
  verdict = classifyPaneProcessTree(base, 100, "claude");
  check(
    "a tree that may sleep names every pid the stop ends, and nothing else",
    verdict.ok === true && JSON.stringify([...verdict.pids].sort((a, b) => a - b)) === "[100,101,102,103,104,105]" && verdict.memoryBytes === null,
    verdict,
  );
  check("a /proc kB field is read", procKbField("Rss:  2048 kB\nPss:   1536 kB\n", "Pss") === 1536);
  check("a missing /proc field is null", procKbField("Rss:  2048 kB\n", "Pss") === null);
  check("ps rss rows are summed in bytes", parsePsRss("  100  2048\n  101 409600\n") === (2048 + 409600) * 1024);
  check("an odd ps row is unreadable, not skipped", parsePsRss("100 2048\nzombie\n") === null);
  const procFiles = {
    "/proc/100/smaps_rollup": "Rss: 5000 kB\nPss: 4000 kB\n",
    "/proc/101/smaps_rollup": "Rss: 300000 kB\nPss: 290000 kB\nPss_Anon: 250000 kB\nPss_File: 39000 kB\nPss_Shmem: 1000 kB\n",
    "/proc/102/status": "Name: node\nVmRSS: 50000 kB\n",
    "/proc/105/status": "Name: node\nVmRSS: 70000 kB\nRssAnon: 60000 kB\nRssFile: 10000 kB\nRssShmem: 0 kB\n",
    "/proc/104/status": "Name: kworker\n",
  };
  const fakeRead = (errors = {}) => async (file) => {
    if (errors[file]) {
      const error = new Error(errors[file]);
      error.code = errors[file];
      throw error;
    }
    if (file in procFiles) return procFiles[file];
    const error = new Error("ENOENT");
    error.code = file.endsWith("smaps_rollup") ? "EACCES" : "ENOENT";
    throw error;
  };
  let bytes = await readTreeMemoryBytes([100, 101, 102, 103, 104, 105, 101], { platform: "linux", read: fakeRead() });
  check(
    "Linux: anonymous + shared Pss (not the page cache's file pages), the whole Pss on an older kernel, RssAnon + RssShmem or VmRSS where the rollup cannot be read, gone or kernel-only processes hold nothing",
    bytes === (4000 + 250000 + 1000 + 50000 + 60000) * 1024,
    bytes,
  );
  bytes = await readTreeMemoryBytes([100, 102], { platform: "linux", read: fakeRead({ "/proc/102/status": "EACCES" }) });
  check("Linux: one unreadable process makes the figure unknown, never a partial sum", bytes === null, bytes);
  check("Windows reads its figure from the listing instead", (await readTreeMemoryBytes([100], { platform: "win32" })) === null);
  check("no pids, no figure", (await readTreeMemoryBytes([], { platform: "linux", read: fakeRead() })) === null);
  if (process.platform === "linux") {
    const own = await readTreeMemoryBytes([process.pid]);
    check("this process's own memory reads as a real figure", typeof own === "number" && own > 10 * 1024 * 1024, own);
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall agent hibernation census checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
