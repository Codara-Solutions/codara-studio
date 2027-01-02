// Verifies the process-tree half of the terminal notifier's background-task
// hold: a child started after a moment is found under its root, is reported
// alive while it runs, and disappears once it exits. POSIX only (the helper
// returns null where `ps` is unavailable, which is asserted on win32).
//
//   node scripts/test-owned-process-tree-descendants.cjs

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const assert = require("node:assert");
const { spawn, spawnSync } = require("node:child_process");
const esbuild = require("esbuild");
const { waitUntil } = require("./wait-until.cjs");

const ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(ROOT, "src", "main", "owned-process-tree.ts");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codara-optree-")), "tree.cjs");
  await esbuild.build({ entryPoints: [ENTRY], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent" });
  const mod = require(outfile);
  let pass = 0;
  const check = (name, cond) => {
    if (!cond) { console.error(`FAIL ${name}`); process.exit(1); }
    pass += 1; console.log(`PASS ${name}`);
  };

  if (process.platform === "win32") {
    check("no process list on win32 reports null", mod.descendantsStartedAfter(process.pid, 0) === null);
    console.log(`\nAll ${pass} owned-process-tree checks passed.`);
    return;
  }

  check("ps start stamps parse", mod.processStartMs("Tue Sep  1 23:48:34 2026") !== null);

  // The root is a shell (the helper refuses this process as a root on
  // purpose). It runs two sleeps in sequence; the second starts after the
  // anchor, so only that one counts as launched work.
  // lstart has one-second resolution, and on a VM its stamp (boot time plus
  // jiffies) can sit a second off the wall clock, so the second sleep starts
  // well over a second after the anchor.
  const root = spawn("sh", ["-c", "sleep 2.5; sleep 4; exit 0"], { stdio: "ignore" });
  await sleep(300);
  const anchor = Date.now();
  let found = null;
  await waitUntil(() => (found = mod.descendantsStartedAfter(root.pid, anchor))?.length, "the second sleep", 6_000).catch(() => undefined);
  if (!(Array.isArray(found) && found.length === 1)) {
    const all = mod.captureOwnedProcessTree(root.pid);
    console.error(
      `anchor ${new Date(anchor).toISOString()}; found ${JSON.stringify(found)}; tree ${JSON.stringify(
        all?.members.map((m) => ({ ...m, startedMs: mod.processStartMs(m.startedAt) })),
      )}`,
    );
  }
  check("descendants started after the anchor are listed", Array.isArray(found) && found.length === 1);
  check("the root itself is never listed", found.every((m) => m.pid !== root.pid));
  const laterAnchor = mod.descendantsStartedAfter(root.pid, Date.now() + 60_000);
  check("a future anchor lists nothing", Array.isArray(laterAnchor) && laterAnchor.length === 0);
  check("listed processes are alive while running", mod.aliveProcesses(found).length === 1);
  check("the narrow listing leaves the command line empty", found[0].command === "");
  const below = await mod.descendantProcessesWithCommands(root.pid);
  check("descendantProcessesWithCommands lists the sleep and not the root", Array.isArray(below) && below.length === 1 && below[0].pid !== root.pid);
  check("the async listing carries the command line", /sleep/.test(below[0].command));
  const cachedBelow = await mod.descendantProcessesWithCommands(root.pid, 5_000);
  check("a cached listing within the window answers the same", Array.isArray(cachedBelow) && cachedBelow.length === 1);
  if (process.platform === "darwin") {
    // The parent sleeps in the foreground, so the child it started is not reaped.
    const holder = spawn("perl", ["-e", "if (!fork) { exit 0 } sleep 30"], { stdio: "ignore" });
    try {
      const under = await waitUntil(async () => {
        const rows = (await mod.listProcessesWithCommands(0)).filter((entry) => entry.parentPid === holder.pid || entry.pid === holder.pid);
        return rows.some((entry) => entry.zombie) && rows;
      }, "the child's exit");
      check("the macOS listing marks an unreaped child as a zombie and nothing else",
        under.length === 2 && under.every((entry) => (entry.zombie === true) === (entry.pid !== holder.pid)));
    } finally {
      holder.kill("SIGKILL");
    }
  }
  // A quiet pane is answered from the last listing past the caller's window;
  // output, an unknown pane or an exact read (0) lists again. Linux reads
  // the pane's own subtree each time.
  if (process.platform !== "linux") {
    const quiet = spawn("sh", ["-c", "sleep 60; sleep 30 & wait"], { stdio: "ignore", detached: true });
    const names = async (maxAgeMs) => (await mod.descendantProcessesWithCommands(quiet.pid, maxAgeMs))?.map((m) => m.command) ?? [];
    // Read apart from the module, whose last listing is what this checks.
    const psRow = (command) => spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).stdout.split("\n")
      .map((line) => line.trim().split(/\s+/)).find(([, ppid, ...args]) => ppid === String(quiet.pid) && args.join(" ") === command);
    try {
      const [firstPid] = await waitUntil(() => psRow("sleep 60"), "the pane's first command");
      let activeAt = Date.now() - 60_000;
      mod.setPaneActivityReader(() => activeAt);
      const first = await names(0);
      process.kill(Number(firstPid), "SIGKILL");
      await waitUntil(() => psRow("sleep 30"), "the pane's second command");
      check("a quiet pane reuses the last listing", assert.deepEqual(await names(1), first) === undefined && first.includes("sleep 60"));
      activeAt = null;
      check("an unknown pane is listed again", (await names(1)).includes("sleep 30"));
      const child = (await mod.descendantProcessesWithCommands(quiet.pid, 0)).find((m) => m.command === "sleep 30");
      process.kill(child.pid, "SIGKILL");
      await waitUntil(() => !psRow("sleep 30"), "the second command's end");
      activeAt = Date.now();
      check("a pane that just printed is listed again", !(await names(1)).includes("sleep 30"));
    } finally {
      mod.setPaneActivityReader(null);
      try { process.kill(-quiet.pid, "SIGKILL"); } catch { /* it ended with its child */ }
    }
  }
  await new Promise((r) => (root.exitCode === null ? root.on("exit", r) : r()));
  await waitUntil(() => mod.aliveProcesses(found).length === 0, "the sleep's exit").catch(() => undefined);
  check("exited processes drop out of the alive set", mod.aliveProcesses(found).length === 0);

  // `lstart` follows the locale's time format; the listing pins it to C so
  // every row parses whatever language the user runs.
  const env = mod.psTimeEnvironment({ LANG: "es_ES.UTF-8", LC_ALL: "fr_FR.UTF-8", PATH: "/bin" });
  check(
    "the ps environment keeps a C time stamp and the user's character set",
    env.LC_TIME === "C" && env.LC_ALL === undefined && env.LC_CTYPE === "fr_FR.UTF-8" && env.LANG === "es_ES.UTF-8" && env.PATH === "/bin",
  );
  check("a ps environment without LC_ALL only gains LC_TIME", mod.psTimeEnvironment({ LANG: "de_DE.UTF-8" }).LC_CTYPE === undefined);
  const localized = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "fr_FR.UTF-8" },
  });
  if (localized.status === 0 && !/^\s*[A-Z][a-z]{2} [A-Z][a-z]{2} /.test(localized.stdout)) {
    const savedAll = process.env.LC_ALL;
    process.env.LC_ALL = "fr_FR.UTF-8";
    const probe = spawn("sleep", ["5"], { stdio: "ignore" });
    try {
      await sleep(200);
      const listed = await mod.listProcessesWithCommands(0);
      const entry = listed?.find((p) => p.pid === probe.pid);
      check(
        "a French locale still lists every process with a readable start time",
        Boolean(entry) && mod.processStartMs(entry.startedAt) !== null && Math.abs(mod.processStartMs(entry.startedAt) - Date.now()) < 60_000,
      );
      const shell = spawn("sh", ["-c", "sleep 5; exit 0"], { stdio: "ignore" });
      try {
        const anchor = Date.now() - 60_000;
        let below = null;
        await waitUntil(() => (below = mod.descendantsStartedAfter(shell.pid, anchor))?.length, "the shell's child", 4_000).catch(() => undefined);
        check("a French locale still finds what started under a process", below?.length === 1);
        check("both listings name a process by the same start stamp", mod.aliveProcesses([entry]).length === 1);
      } finally {
        spawnSync("pkill", ["-KILL", "-P", String(shell.pid)]);
        shell.kill("SIGKILL");
      }
    } finally {
      probe.kill("SIGKILL");
      if (savedAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = savedAll;
    }
  } else {
    console.log("SKIP localized listing: this machine has no French locale for ps");
  }

  // Linux reads /proc instead of forking ps; what it reports must match ps.
  if (process.platform === "linux") {
    check(
      "a /proc stat line parses past a name with spaces and parentheses",
      JSON.stringify(mod.parseProcStat("42 (a (b) c) S 7 41 42 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 12345 0 0")) ===
        JSON.stringify({ parentPid: 7, processGroupId: 41, sessionId: 42, startTicks: 12345, name: "a (b) c" }),
    );
    // The census proves a prompt theme's worker shell is in the pane shell's
    // session; ps rows have no session, so only /proc says.
    const listed = await mod.listProcessesWithCommands(0);
    // The listing leaves this process out; its parent is there.
    const parent = listed?.find((entry) => entry.pid === process.ppid);
    const parentStat = require("node:fs").readFileSync(`/proc/${process.ppid}/stat`, "utf8");
    // 0 (outside this pid namespace, as in a sandbox) is no id: left out.
    const parentField = (index) => {
      const value = Number(parentStat.slice(parentStat.lastIndexOf(")") + 2).split(" ")[index]);
      return value > 0 ? value : undefined;
    };
    check("the /proc listing carries each process's session", parent !== undefined && parent.sessionId === parentField(3), parent);
    check("the /proc listing carries each process's group", parent !== undefined && parent.processGroupId === parentField(2), parent);
    check(
      "a session or group of 0 (outside the pid namespace) is unknown",
      JSON.stringify(mod.parseProcStat("42 (x) S 7 0 0 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 12345 0 0")) ===
        JSON.stringify({ parentPid: 7, startTicks: 12345, name: "x" }),
    );
    check("a mangled stat line is refused", mod.parseProcStat("42 no parens") === null);
    check(
      "a lone exited process reads as a zombie",
      mod.parseProcStat("42 (x) Z 7 41 42 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 12345 0 0")?.zombie === true,
    );
    check(
      "a main thread that exited while other threads run is not a zombie",
      mod.parseProcStat("42 (x) Z 7 41 42 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 3 0 12345 0 0")?.zombie === undefined,
    );
    {
      // A child that exited under a parent that never waits: `sh` forks one
      // and becomes a `sleep` that never reaps it. The census lets a prompt
      // worker's zombie through, so only a real zombie may read as one.
      const holder = spawn("sh", ["-c", "true & exec sleep 60"], { stdio: "ignore" });
      try {
        const listed = await waitUntil(async () => {
          const rows = await mod.listProcessesWithCommands(0);
          return rows?.some((entry) => entry.parentPid === holder.pid && entry.zombie) && rows;
        }, "the child's exit");
        const parent = listed?.find((entry) => entry.pid === holder.pid);
        const dead = listed?.filter((entry) => entry.parentPid === holder.pid) ?? [];
        check(
          "the /proc listing marks an unreaped child as a zombie and nothing else",
          parent !== undefined && parent.zombie === undefined && dead.length === 1 && dead[0].zombie === true,
          { parent, dead },
        );
      } finally {
        holder.kill("SIGKILL");
      }
    }
    {
      // The small-buffer reader: a size-0 /proc file and a file longer than
      // its first buffer both come back whole.
      const cmdline = await mod.readProcFile("/proc/self/cmdline");
      check("a /proc file reads whole", cmdline.equals(require("node:fs").readFileSync("/proc/self/cmdline")));
      // The census reads ~1,000 processes x 2 files: fs.promises.readFile
      // gave each a 64 KiB buffer and left ~150 MB of them in main until a
      // garbage collection. A short file keeps its small first buffer.
      check("a short /proc file costs one small buffer, not 64 KiB", cmdline.buffer.byteLength <= 4096, cmdline.buffer.byteLength);
      const long = await mod.readProcFile(path.join(__dirname, "..", "package.json"));
      check("a file longer than the first buffer reads whole", long.equals(require("node:fs").readFileSync(path.join(__dirname, "..", "package.json"))));
    }
    const tree = spawn("sh", ["-c", "sleep 6 & sleep 6; wait"], { stdio: "ignore" });
    try {
      await waitUntil(async () => (await mod.listProcessesWithCommands(0)).filter((row) => row.parentPid === tree.pid && /^sleep/.test(row.command)).length === 2, "both sleeps");
      const ps = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,lstart=,args="], { encoding: "utf8", env: mod.psTimeEnvironment() });
      const psRows = new Map();
      for (const line of ps.stdout.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+[\d:]{8}\s+\d{4})\s*(.*?)\s*$/.exec(line);
        if (match) psRows.set(Number(match[1]), { parentPid: Number(match[2]), startedAt: match[3], command: match[4] });
      }
      const listed = await mod.listProcessesWithCommands(0);
      const mine = listed.filter((row) => row.pid === tree.pid || row.parentPid === tree.pid);
      check("the /proc listing holds the shell and both sleeps", mine.length === 3);
      check(
        "the /proc listing agrees with ps on parent, command and start second",
        mine.every((row) => {
          const twin = psRows.get(row.pid);
          return twin && twin.parentPid === row.parentPid && twin.command === row.command &&
            Math.abs(mod.processStartMs(twin.startedAt) - mod.processStartMs(row.startedAt)) <= 1_000;
        }),
      );
      const under = await mod.processesUnder([tree.pid]);
      check(
        "processesUnder reads the root and its subtree only",
        under.length === 3 && under.some((row) => row.pid === tree.pid) && under.filter((row) => /^sleep 6$/.test(row.command)).length === 2,
      );
      const below = await mod.descendantProcessesWithCommands(tree.pid);
      check("descendants from /proc carry depth and leave out the root", below.length === 2 && below.every((row) => row.depth === 1));
      check("a gone root lists nothing", (await mod.descendantProcessesWithCommands(2 ** 22 + 7)) === null);
      // Stored identities are "pid + start stamp"; the stamp from /proc must
      // be the one ps prints for the same process, byte for byte (both are
      // btime plus whole seconds of start ticks), not a second off.
      const btime = () => require("node:fs").readFileSync("/proc/stat", "utf8").match(/^btime\s+(\d+)$/m)[1];
      const btimeBefore = btime();
      const everyPs = spawnSync("ps", ["-axo", "pid=,lstart="], { encoding: "utf8", env: mod.psTimeEnvironment() });
      const everyProc = await mod.listProcessesWithCommands(0);
      if (btime() === btimeBefore) {
        const stamps = new Map();
        for (const line of everyPs.stdout.split("\n")) {
          const match = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+[\d:]{8}\s+\d{4})\s*$/.exec(line);
          if (match) stamps.set(Number(match[1]), match[2]);
        }
        const both = everyProc.filter((row) => stamps.has(row.pid));
        const differ = both.filter((row) => stamps.get(row.pid) !== row.startedAt);
        check(
          `every process's /proc start stamp is byte-identical to ps lstart (${both.length} compared)`,
          both.length > 10 && differ.length === 0,
        );
        if (differ.length) console.error(differ.slice(0, 5).map((row) => [row.pid, stamps.get(row.pid), row.startedAt]));
      } else {
        console.log("SKIP stamp identity: the boot time moved during the read (clock step)");
      }

      // A read that fails for any reason but "the process exited" is not a
      // missing process: an incomplete /proc answer is never returned. The
      // listing falls back to ps (what ran before /proc), null when ps fails.
      const sleeper = mine.find((row) => row.parentPid === tree.pid).pid;
      const failing = (code, match) => (path) => {
        if (match(path)) return Promise.reject(Object.assign(new Error(code), { code }));
        return require("node:fs").promises.readFile(path, "utf8");
      };
      const statOf = (pid) => (path) => path === `/proc/${pid}/stat`;
      const childrenOf = (pid) => (path) => path.startsWith(`/proc/${pid}/task/`) && path.endsWith("/children");
      const holds = (list, pid) => Array.isArray(list) && list.some((row) => row.pid === pid && /^sleep 6$/.test(row.command));
      const withoutPs = async (fn) => {
        const saved = process.env.PATH;
        process.env.PATH = "";
        try {
          return await fn();
        } finally {
          process.env.PATH = saved;
        }
      };
      try {
        mod.setProcReaderForTests({ readText: failing("ENOENT", statOf(sleeper)) });
        const goneWhole = await mod.listProcessesWithCommands(0);
        const goneUnder = await mod.processesUnder([tree.pid]);
        check(
          "a process that exits while read is left out of both listings",
          goneWhole && !goneWhole.some((row) => row.pid === sleeper) && goneWhole.some((row) => row.pid === tree.pid) &&
            goneUnder && goneUnder.length === 2 && !goneUnder.some((row) => row.pid === sleeper),
        );
        for (const code of ["EACCES", "EMFILE", "EIO"]) {
          mod.setProcReaderForTests({ readText: failing(code, statOf(sleeper)) });
          check(`${code} on a live child: the machine listing comes from ps and holds it`, holds(await mod.listProcessesWithCommands(0), sleeper));
          check(`${code} on a live child: its subtree falls back to the full listing and holds it`, holds(await mod.processesUnder([tree.pid]), sleeper));
          check(`${code} on a live child: descendants still hold it`, holds(await mod.descendantProcessesWithCommands(tree.pid), sleeper));
          await withoutPs(async () => {
            check(`${code} and no ps: the machine listing is unknown`, (await mod.listProcessesWithCommands(0)) === null);
            check(`${code} and no ps: descendants are unknown, not empty`, (await mod.descendantProcessesWithCommands(tree.pid)) === null);
          });
        }
        mod.setProcReaderForTests({ readText: failing("EACCES", childrenOf(tree.pid)) });
        check("an unreadable children file: the subtree comes from the full listing", holds(await mod.processesUnder([tree.pid]), sleeper));
        mod.setProcReaderForTests({ readText: failing("ESRCH", childrenOf(tree.pid)) });
        const threadGone = await mod.processesUnder([tree.pid]);
        check("a thread that ended while read lists no children and no error", Array.isArray(threadGone) && threadGone.length === 1);
      } finally {
        mod.setProcReaderForTests(null);
      }

      check("the lstart stamp is the C ctime form", /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(mod.lstartStamp(1_788_000_000)));
    } finally {
      tree.kill("SIGKILL");
    }
  }
  // Through the hibernation classifier: a pane whose shell runs an agent and,
  // a moment later, a detached job (setsid: off the tty, still in the tree).
  // When that job's /proc entry cannot be read, the pane must stay awake,
  // whatever the failure, and never because the job went missing.
  if (process.platform === "linux") {
    const bundle = path.join(path.dirname(outfile), "census.cjs");
    await esbuild.build({
      stdin: {
        contents: `export * from "./src/main/owned-process-tree";
          export { listCensusProcesses, classifyPaneProcessTree } from "./src/main/agent-hibernation-census";`,
        resolveDir: ROOT,
        sourcefile: "census-entry.ts",
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: bundle,
      logLevel: "silent",
      plugins: [{
        name: "shared-alias",
        setup(build) {
          build.onResolve({ filter: /^@shared\// }, (args) => ({ path: path.join(ROOT, "src", "shared", `${args.path.slice(8)}.ts`) }));
        },
      }],
    });
    const census = require(bundle);
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "codara-census-agent-"));
    const agentPath = path.join(bin, "codex");
    fs.writeFileSync(agentPath, `#!${process.execPath}\nsetInterval(() => {}, 1 << 30);\n`);
    fs.chmodSync(agentPath, 0o755);
    const pane = spawn("sh", ["-c", `"${agentPath}" & sleep 2; setsid sleep 30 & wait`], { stdio: "ignore" });
    try {
      const listed = await waitUntil(async () => {
        const rows = await census.listCensusProcesses();
        return rows?.some((row) => row.parentPid === pane.pid && /^sleep 30$/.test(row.command)) && rows;
      }, "the detached job");
      const job = listed.find((row) => row.parentPid === pane.pid && /^sleep 30$/.test(row.command));
      check("the census sees the pane's agent and its detached job", Boolean(job) && listed.some((row) => row.parentPid === pane.pid && /codex/.test(row.command)));
      check(
        "without the job the pane could be stopped (the job alone decides)",
        census.classifyPaneProcessTree(listed.filter((row) => row.pid !== job.pid), pane.pid, "codex").ok === true,
      );
      check("with the job it stays awake", census.classifyPaneProcessTree(listed, pane.pid, "codex").ok === false);
      const failing = (code) => (file) =>
        file === `/proc/${job.pid}/stat` || file === `/proc/${job.pid}/cmdline`
          ? Promise.reject(Object.assign(new Error(code), { code }))
          : require("node:fs").promises.readFile(file, file.endsWith("/cmdline") ? undefined : "utf8");
      try {
        for (const code of ["EACCES", "EMFILE", "EIO"]) {
          census.setProcReaderForTests({ readText: failing(code), readBytes: failing(code) });
          const read = await census.listCensusProcesses();
          const verdict = read ? census.classifyPaneProcessTree(read, pane.pid, "codex") : { ok: false, reason: "process-list-unavailable" };
          check(`${code} on the job's /proc entry: the pane stays awake (${verdict.reason})`, verdict.ok === false);
          const saved = process.env.PATH;
          process.env.PATH = "";
          try {
            check(`${code} and no ps: no listing, so no stop`, (await census.listCensusProcesses()) === null);
          } finally {
            process.env.PATH = saved;
          }
        }
      } finally {
        census.setProcReaderForTests(null);
      }
    } finally {
      // Its children first: once the shell is gone they belong to init.
      spawnSync("pkill", ["-KILL", "-P", String(pane.pid)]);
      pane.kill("SIGKILL");
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }
  console.log(`\nAll ${pass} owned-process-tree checks passed.`);
}

main().catch((err) => { console.error(err); process.exit(1); });
