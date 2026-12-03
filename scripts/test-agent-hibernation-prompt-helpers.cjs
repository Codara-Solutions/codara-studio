// Agent hibernation's census on a real terminal (src/main/agent-hibernation-
// census.ts): a prompt theme's own workers that hold the pane's terminal from
// outside its tree let an idle agent sleep, and a job the shell let go of
// still keeps it awake.
//
//   node scripts/test-agent-hibernation-prompt-helpers.cjs
//
// Linux only: the proof needs each process's session, which only /proc gives
// (macOS and Windows keep refusing such holders). A real pane: bash on a
// node-pty terminal, as pty-manager starts one (`bash --rcfile <rc> -i`, the
// shape of Codara's bash integration). Its rc file does what powerlevel10k's
// gitstatus does while zsh loads: one subshell forks copies of the shell that
// disown themselves, one waiting on a pipe, one running a stand-in
// `gitstatusd`, and exits, so they keep its process group. In one run it also
// stages powerlevel10k's async worker: a copy reading a named pipe called
// after the shell's pid, and a keepalive, from a subshell that exits.
// Then it starts a stand-in agent (a Node script named `claude`, with one
// MCP-like child) the way a user types `claude`. The census reads the real
// process list and the real terminal holders. The Electron end to end cannot
// stage this: its panes run `bash --noprofile --norc`, which reads no rc file
// that could fork such workers. Every process it starts is in the pane's own
// session; the end, or a SIGTERM from the runner, kills every process in those
// sessions, found in /proc.

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== "linux") {
    console.log("SKIP prompt helpers on a real terminal: only Linux lists sessions");
    return;
  }
  const nodePty = require("node-pty");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-prompt-helpers-"));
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
  const { classifyPaneProcessTree, listCensusProcesses, listPaneTerminalPids, readStandardInputFifos, withStandardInputs } = require(outfile);

  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "claude"),
    `#!${process.execPath}\n` +
      'const { spawn } = require("node:child_process");\n' +
      'spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)", "mcp-stand-in"], { stdio: "ignore" });\n' +
      "setInterval(() => {}, 60000);\n",
    { mode: 0o755 },
  );
  const fifo = path.join(dir, "hold");
  if (spawnSync("mkfifo", [fifo]).status !== 0) throw new Error("mkfifo failed");
  const rc = path.join(dir, "rc");
  fs.writeFileSync(
    rc,
    [
      "PS1='$ '",
      "unset PROMPT_COMMAND",
      // gitstatus's shape: copies of this shell that leave its tree, forked
      // by one subshell that job control (bash leaves it off while it reads
      // the rc file; gitstatus turns it on) put in a group of its own.
      "set -m",
      '( ( exec 9<>"$FIXTURE_DIR/hold"; read -r -t 120 -u 9 ) & ( ( exec -a gitstatusd-linux-x86_64 sleep 600 ) & wait ) & )',
      // A job the user let go of, in the run that asks for one.
      '[ -n "$STRAY_JOB" ] && ( sleep 600 & )',
      // A loop of builtins the rc file put in the background: a childless
      // copy of the shell, started in the same second as the workers, in a
      // group of its own as zsh's job control puts it.
      '[ -n "$RC_LOOP" ] && ( ( exec 8<>"$FIXTURE_DIR/hold"; read -r -t 120 -u 8 ) & )',
      // powerlevel10k's async worker's shape (internal/worker.zsh): from a
      // subshell in a group of its own, a copy that reads requests from a
      // pipe named after this shell's pid, removed once open, and a
      // keepalive copy; the subshell exits.
      '[ -n "$P10K_WORKER" ] && ( f="$FIXTURE_DIR/p10k.worker.$UID.$$.1792000000.fifo"; mkfifo "$f"; ( exec 0<>"$f"; rm -f "$f"; read -r -t 120 ) & ( exec 7<>"$FIXTURE_DIR/hold"; read -r -t 120 -u 7 ) & )',
      "set +m",
      "claude",
      "",
    ].join("\n"),
  );

  let failures = 0;
  const check = (name, cond, detail) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
  };

  const panes = [];
  // Read from /proc itself, so the cleanup needs no listing that could fail.
  const sessionOf = (pid) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
    } catch {
      return null;
    }
  };
  const inPaneSessions = () =>
    fs
      .readdirSync("/proc")
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .filter((pid) => panes.some((pane) => sessionOf(pid) === pane.pid));
  const cleanup = () => {
    for (const pid of inPaneSessions()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    for (const pane of panes) {
      try {
        pane.pty.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  };
  // The runner's timeout kills the test's process group; the panes are in
  // sessions of their own, out of its reach.
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      cleanup();
      process.exit(1);
    });
  }
  const runPane = async (extra) => {
    const pty = nodePty.spawn("/bin/bash", ["--rcfile", rc, "-i"], {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: dir,
      env: {
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: dir,
        TERM: "xterm-256color",
        FIXTURE_DIR: dir,
        ...(extra === "stray" ? { STRAY_JOB: "1" } : {}),
        ...(extra === "loop" ? { RC_LOOP: "1" } : {}),
        ...(extra === "worker" ? { P10K_WORKER: "1" } : {}),
      },
    });
    pty.onData(() => {});
    const pane = { pty, pid: pty.pid, ttyPath: pty._pty };
    panes.push(pane);
    // Until the agent, its child and every worker are up.
    const want = extra === "worker" ? 8 : extra ? 7 : 6;
    let processes = null;
    let holders = null;
    for (let tries = 0; tries < 100; tries += 1) {
      holders = await listPaneTerminalPids({ pid: pane.pid, ttyPath: pane.ttyPath });
      processes = await listCensusProcesses();
      const agent = processes?.find((entry) => entry.parentPid === pane.pid && /bin\/claude$/.test(entry.command));
      const mcp = agent && processes.find((entry) => entry.parentPid === agent.pid);
      // Holders read before the listing, so every one of them is in it.
      const listed = holders && processes && holders.every((pid) => processes.some((entry) => entry.pid === pid));
      const daemon = listed && processes.some((entry) => holders.includes(entry.pid) && /^gitstatusd-linux-x86_64 /.test(entry.command));
      if (mcp && listed && daemon && holders.length >= want) break;
      await sleep(100);
    }
    // The standard-input pipes, read as agent-hibernation reads them.
    const listed = withStandardInputs(processes ?? [], await readStandardInputFifos(holders ?? []));
    return { pane, processes: listed, holders, verdict: classifyPaneProcessTree(listed, pane.pid, "claude", { terminalPids: holders }) };
  };

  try {
    const helpers = await runPane(false);
    const shell = helpers.processes?.find((entry) => entry.pid === helpers.pane.pid);
    check(
      "the pane's shell is listed with its own session",
      shell?.sessionId === helpers.pane.pid && shell?.command === `/bin/bash --rcfile ${rc} -i`,
      shell,
    );
    const outside = (helpers.holders ?? []).filter((pid) => !helpers.verdict.pids?.includes(pid));
    console.log(`  holders outside the pane's tree: ${outside.length}; verdict ${JSON.stringify({ ...helpers.verdict, pids: undefined })}`);
    // pid, parent, group and program of every process in the pane's session.
    const sessionShape = (run) =>
      (run.processes ?? [])
        .filter((entry) => entry.sessionId === run.pane.pid)
        .map((entry) => `${entry.pid}/${entry.parentPid}/${entry.processGroupId} ${entry.command.split(" ")[0].split("/").pop()}`);
    check("three processes hold the terminal from outside the pane's tree", outside.length === 3, sessionShape(helpers));
    check(
      "the prompt workers on a real terminal let the idle agent sleep, and the verdict names them by program",
      helpers.verdict.ok === true &&
        JSON.stringify(
          (helpers.verdict.note ?? "").replace(/^prompt helpers /, "").split(", ").map((item) => item.replace(/^\d+ /, "")).sort(),
        ) === JSON.stringify(["bash", "bash", "gitstatusd-linux-x86_64"]),
      helpers.verdict,
    );

    const stray = await runPane("stray");
    console.log(`  with a job let go of: ${JSON.stringify(stray.verdict)}`);
    check(
      "a job the shell let go of, on the same terminal, still keeps it awake",
      !stray.verdict.ok && stray.verdict.reason === "other-processes" && /^terminal holder \d+ sleep \+\d+s: not the pane's shell$/.test(stray.verdict.detail ?? ""),
      stray.verdict,
    );

    const loop = await runPane("loop");
    console.log(`  with an rc file's loop: ${JSON.stringify(loop.verdict)}`);
    check(
      "a loop the rc file put in the background, started with the workers, still keeps it awake",
      !loop.verdict.ok &&
        loop.verdict.reason === "other-processes" &&
        /^terminal holder \d+ bash \+\d+s: not in the git status daemon's process group$/.test(loop.verdict.detail ?? ""),
      loop.verdict,
    );

    const worker = await runPane("worker");
    console.log(`  with powerlevel10k's async worker: ${JSON.stringify({ ...worker.verdict, pids: undefined })}`);
    const reader = (worker.processes ?? []).find((entry) => /\/p10k\.worker\.\d+\.\d+\.\d+\.fifo \(deleted\)$/.test(entry.stdinFifo ?? ""));
    check("the worker's pipe is read from /proc, removed name and all", reader !== undefined && reader.stdinFifo.includes(`.${worker.pane.pid}.`), sessionShape(worker));
    check(
      "the async worker and its keepalive, proved by the pipe, let the idle agent sleep",
      worker.verdict.ok === true &&
        JSON.stringify(
          (worker.verdict.note ?? "").replace(/^prompt helpers /, "").split(", ").map((item) => item.replace(/^\d+ /, "")).sort(),
        ) === JSON.stringify(["bash", "bash", "bash", "bash", "gitstatusd-linux-x86_64"]),
      worker.verdict,
    );
  } finally {
    // Everything the panes started is in their sessions: the workers left
    // the trees, so a kill of the shell alone would leave them running.
    const started = inPaneSessions();
    cleanup();
    await sleep(200);
    const left = inPaneSessions().filter(alive);
    check("the panes' sessions held what they started before the cleanup", started.length >= panes.length * 6, started.length);
    check("nothing the panes started is left running", left.length === 0, left);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall prompt helper census checks on a real terminal passed");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
