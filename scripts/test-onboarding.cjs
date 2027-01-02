const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

// Every command Studio may run for an agent, by platform. A change here is a
// change to what runs on people's computers: check the vendor's own docs.
const POSIX = {
  claude: "curl -fsSL https://claude.ai/install.sh | bash",
  codex: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
  grok: "curl -fsSL https://x.ai/cli/unified/install.sh | bash",
  antigravity: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  pi: "curl -fsSL https://pi.dev/install.sh | sh",
  omp: "curl -fsSL https://omp.sh/install | sh",
};
const WINDOWS = {
  claude: "irm https://claude.ai/install.ps1 | iex",
  codex: "irm https://chatgpt.com/codex/install.ps1 | iex",
  grok: "irm https://x.ai/cli/unified/install.ps1 | iex",
  antigravity: "irm https://antigravity.google/cli/install.ps1 | iex",
  pi: "irm https://pi.dev/install.ps1 | iex",
  omp: "irm https://omp.sh/install.ps1 | iex",
};

/** The real shell line in an empty home, where `curl` can only be the fake below. */
async function realShell(createSetupService, bundle) {
  const home = mkdtempSync(path.join(tmpdir(), "codara-install-"));
  try {
    const bin = path.join(home, "fake-bin");
    const local = path.join(home, ".local", "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "curl"), `#!/bin/sh
echo "$@" >> "$HOME/requests"
if [ ! -e "$HOME/online" ]; then echo "curl: (6) Could not resolve host" >&2; exit 6; fi
echo 'mkdir -p "$HOME/.local/bin"; printf "#!/bin/sh\\necho agy 9.9.9\\n" > "$HOME/.local/bin/agy"; chmod +x "$HOME/.local/bin/agy"; echo "installed agy"'
`, { mode: 0o755 });
    // /bin has the shell and file tools but, on a merged-usr Linux, curl too: the fake comes first.
    const env = { HOME: home, PATH: `${bin}:/bin` };
    const service = createSetupService({
      platform: process.platform,
      refresh: async () => {},
      realpath: async (file) => file,
      exists: async (file) => existsSync(file),
      resolve: async (name) => [bin, "/bin", local].map((dir) => path.join(dir, name)).find(existsSync) ?? null,
      run: (command, _timeout, onOutput) => new Promise((resolve, reject) => {
        const child = spawn(command.executable, command.args, { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        const append = (chunk) => { output += chunk; onOutput?.(output); };
        child.stdout.on("data", append);
        child.stderr.on("data", append);
        child.on("close", (code) => code === 0 ? resolve(output.trim()) : reject(new Error(output)));
      }),
    });
    const offline = await service.installTool("antigravity");
    assert.equal(offline.state, "failed", "A failed download must not look like a finished install");
    assert.match(offline.message, /internet connection/);
    writeFileSync(path.join(home, "online"), "");
    const online = await service.installTool("antigravity");
    assert.deepEqual([online.state, online.output.trim()], ["succeeded", "installed agy"]);
    assert.equal((await service.check()).tools.find((tool) => tool.id === "antigravity").version, "agy 9.9.9");

    // The app's own resolver sees a binary that lands in ~/.local/bin off PATH.
    const probe = spawnSync(process.execPath, ["-e", `
      const { resolveBinary, clearResolverCache } = require(${JSON.stringify(bundle)});
      const fs = require("node:fs"), path = require("node:path");
      (async () => {
        const before = await resolveBinary("codara-fake-agent");
        fs.writeFileSync(path.join(process.env.HOME, ".local/bin/codara-fake-agent"), "", { mode: 0o755 });
        clearResolverCache();
        console.log(JSON.stringify([before, await resolveBinary("codara-fake-agent")]));
      })();
    `], { env: { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    assert.deepEqual(JSON.parse(probe.stdout.trim().split("\n").at(-1)), [null, path.join(local, "codara-fake-agent")], probe.stderr);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The app's PATH over a login shell that works, then hangs, then works again. */
async function pathRefresh(bundle) {
  const home = mkdtempSync(path.join(tmpdir(), "codara-path-"));
  try {
    const shell = path.join(home, "login-shell");
    writeFileSync(shell, `#!/bin/sh
case "$(cat "$HOME/mode")" in
  slow) exec sleep 5 ;;
esac
PATH="$(cat "$HOME/mode"):/usr/bin:/bin"
eval "$2"
`, { mode: 0o755 });
    writeFileSync(path.join(home, "mode"), "/first/bin");
    const probe = spawnSync(process.execPath, ["-e", `
      const { getEnrichedPath, getCachedEnrichedPath, refreshEnrichedPath } = require(${JSON.stringify(bundle)});
      const mode = (value) => require("node:fs").writeFileSync(process.env.HOME + "/mode", value);
      (async () => {
        const seen = [await getEnrichedPath()];
        mode("slow");
        const slow = refreshEnrichedPath();
        await new Promise((resolve) => setTimeout(resolve, 100));
        seen.push(getCachedEnrichedPath());
        await slow;
        seen.push(getCachedEnrichedPath());
        mode("/second/bin");
        await Promise.all([refreshEnrichedPath(), refreshEnrichedPath()]);
        seen.push(getCachedEnrichedPath());
        console.log(JSON.stringify(seen));
      })();
    `], { env: { HOME: home, SHELL: shell, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    const good = "/first/bin:/usr/bin:/bin";
    assert.deepEqual(JSON.parse(probe.stdout.trim().split("\n").at(-1)), [good, good, good, "/second/bin:/usr/bin:/bin"],
      `A launch during a refresh, or after one that timed out, keeps the good PATH. ${probe.stderr}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** What the window asks main for: a full check when a view opens, a quiet one on every focus. */
async function windowFocus(root) {
  const built = await esbuild.build({
    entryPoints: [path.join(root, "src/renderer/src/components/agent-install/setupToolsStore.ts")],
    bundle: true, write: false, platform: "node", format: "cjs", logLevel: "silent",
    alias: { "@shared": path.join(root, "src/shared") },
    plugins: [{ name: "stubs", setup(build) {
      build.onResolve({ filter: /^react$|agentCliUpdatesStore$/ }, (args) => ({ path: args.path, namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: `
        exports.useEffect = (run) => { run(); };
        exports.useSyncExternalStore = (_subscribe, read) => read();
        exports.checkAgentCliUpdates = async () => {};
      ` }));
    } }],
  });
  const calls = [];
  const pending = [];
  const window = new EventTarget();
  window.spark = { onboarding: { check: (rebuildPath) => {
    calls.push(rebuildPath);
    return new Promise((resolve) => pending.push(() => resolve({ tools: [], install: null })));
  } } };
  const module = { exports: {} };
  new Function("module", "exports", "require", "window", built.outputFiles[0].text)(module, module.exports, require, window);
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const answer = async () => { pending.shift()(); await tick(); };
  const { useSetupTools, checkSetupTools } = module.exports;

  assert.equal(useSetupTools().checking, false);
  await answer();
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  await tick();
  assert.deepEqual(calls, [true, false], "Returning to the window must not start a login shell");
  // The click that brings the window back can be the one on Recheck.
  const recheck = checkSetupTools();
  await answer();
  assert.deepEqual(calls, [true, false, true]);
  await answer();
  await recheck;
}

async function main() {
  const root = path.resolve(__dirname, "..");
  const cache = path.join(root, "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  const outfile = path.join(cache, `onboarding-test-${process.pid}.cjs`);
  await esbuild.build({
    stdin: {
      contents:
        'export * from "./src/main/onboarding"; export * from "./src/shared/onboarding"; export * from "./src/main/binary-resolver"; export * from "./src/main/path-reconstruction";',
      resolveDir: root,
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    alias: { "@shared": path.join(root, "src/shared") },
    external: ["electron"],
    logLevel: "silent",
  });
  try {
    const { createSetupService, explainInstallFailure, normalizeOnboardingProgress, runSetupCommand, isOnboardingServiceUnavailable } = require(
      outfile,
    );
    assert.equal(isOnboardingServiceUnavailable(new Error("Error invoking remote method 'onboarding:save': Error: No handler registered for 'onboarding:save'")), true);
    assert.equal(isOnboardingServiceUnavailable(new Error('No handler registered for "onboarding:check"')), true);
    assert.equal(isOnboardingServiceUnavailable(new Error("No handler registered for 'settings:save'")), false);
    assert.equal(isOnboardingServiceUnavailable(new Error("EACCES: permission denied")), false);
    if (process.platform === "win32") {
      const probe = path.join(cache, `onboarding version probe ${process.pid}.cmd`);
      writeFileSync(probe, "@echo off\r\necho probe-version\r\n");
      try {
        assert.equal(await runSetupCommand({
          executable: "cmd.exe", args: ["/d", "/s", "/c", '""' + probe + '" --version"'], display: "version probe",
        }, 5_000), "probe-version", "Quoted npm shims must launch from paths containing spaces");
      } finally { rmSync(probe, { force: true }); }
    }
    const fixture = (platform = "win32") => {
      const installed = new Set();
      const available = new Set(["winget", "brew", "bash", "curl"]);
      const commands = [];
      let fail = false;
      let lands = "git";
      let release;
      let blocked = false;
      let installs = 0;
      let refreshes = 0;
      const rebuilds = [];
      const broken = new Set();
      const service = createSetupService({
        platform,
        resolve: async (name) =>
          available.has(name) || installed.has(name) ? name : null,
        realpath: async (file) => file,
        exists: async () => false,
        refresh: async (rebuildPath) => {
          refreshes++;
          rebuilds.push(rebuildPath);
        },
        run: async (command, _timeout, output) => {
          commands.push(command);
          if (command.args.includes("--version")) {
            if (broken.has(command.executable)) throw new Error("env: node: No such file or directory");
            if (command.executable === "python") return "Python 2.7.18";
            return command.executable === "node"
              ? "v22.0.0"
              : `${command.executable} 1.2.3`;
          }
          installs++;
          output?.("Downloading package");
          if (blocked)
            await new Promise((resolve) => {
              release = resolve;
            });
          if (fail) throw new Error(typeof fail === "string" ? fail : "Network unavailable");
          installed.add(lands);
          return "Done";
        },
      });
      return {
        service,
        installed,
        available,
        commands,
        fail: (value = true) => {
          fail = value;
        },
        lands: (name) => {
          lands = name;
        },
        block: () => {
          blocked = true;
        },
        release: () => release(),
        installs: () => installs,
        refreshes: () => refreshes,
        rebuilds,
        broken,
      };
    };

    assert.deepEqual(normalizeOnboardingProgress(null), {
      version: 1,
      step: "welcome",
      dismissed: false,
    });
    const step = (value) => normalizeOnboardingProgress({ version: 1, dismissed: false, ...value }).step;
    assert.equal(step({ step: "setup" }), "setup");
    // Left halfway in the older, longer guide: not asked again.
    for (const old of ["tools", "account", "workspace", "tour", "ready", "malformed"]) assert.equal(step({ step: old }), "welcome");
    assert.equal(normalizeOnboardingProgress({ version: 1, step: "ready", dismissed: true }).dismissed, true);
    assert.equal(normalizeOnboardingProgress({ version: 2, dismissed: true }).dismissed, false);

    const fresh = fixture();
    let snapshot = await fresh.service.check();
    assert.equal(snapshot.tools.filter((tool) => tool.installed).length, 0);
    const planned = (from) => Object.fromEntries(from.tools.filter((tool) => tool.id in POSIX).map((tool) => [tool.id, tool.installCommand]));
    assert.deepEqual(planned(snapshot), WINDOWS);
    assert.equal(snapshot.tools.find((tool) => tool.id === "claude").source, "Anthropic's official installer, from claude.ai");
    await assert.rejects(
      fresh.service.installTool("git && whoami"),
      /Unknown setup tool/,
    );
    // A command, an object or an inherited key from the window never runs.
    for (const value of [POSIX.claude, { id: "claude", installCommand: "whoami" }, "constructor", null])
      await assert.rejects(fresh.service.installTool(value), /Unknown setup tool/);
    assert.equal(fresh.installs(), 0);

    fresh.installed.add("python");
    snapshot = await fresh.service.check();
    assert.equal(
      snapshot.tools.find((tool) => tool.id === "python").installed,
      false,
      "Python 2 is not a usable hook runtime",
    );
    assert.equal((await fresh.service.installTool("git")).state, "succeeded");
    assert.ok(fresh.refreshes() >= 2);
    assert.equal(
      (await fresh.service.check()).tools.find((tool) => tool.id === "git")
        .installed,
      true,
    );
    await fresh.service.installTool("git");
    assert.equal(fresh.installs(), 1, "Do not reinstall a working tool");

    const failed = fixture();
    failed.fail();
    assert.deepEqual(await failed.service.installTool("git"), {
      tool: "git",
      state: "failed",
      message: "Studio could not download the installer. Check your internet connection, then try again.",
      output: "Network unavailable",
    });
    assert.equal(failed.service.installStatus().state, "failed");
    failed.fail(false);
    assert.equal((await failed.service.installTool("git")).state, "succeeded", "Retry after a failure");

    const hung = fixture();
    hung.fail("The command took too long. Check the installer, then recheck your tools.");
    const timedOut = await hung.service.installTool("git");
    assert.match(timedOut.message, /took too long/);
    assert.equal(timedOut.output, "Downloading package", "Details show where a stopped installer was");

    const concurrent = fixture();
    concurrent.block();
    const first = concurrent.service.installTool("git");
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(
      concurrent.service.installTool("node"),
      /already running/,
    );
    assert.equal(
      concurrent.service.installStatus().output,
      "Downloading package",
    );
    concurrent.release();
    await first;
    assert.equal(concurrent.installs(), 1);

    const notDetected = fixture();
    const missing = await notDetected.service.installTool("claude");
    assert.equal(missing.state, "failed", "A successful installer exit is insufficient without a working CLI");
    assert.match(missing.message, /cannot start Claude Code yet/);
    // Found once it is there, with no restart.
    notDetected.installed.add("claude");
    assert.equal((await notDetected.service.check()).tools.find((tool) => tool.id === "claude").installed, true);

    // An agent that is there but fails its version check is not a missing one.
    const stuck = fixture("darwin");
    stuck.installed.add("codex").add("git");
    stuck.broken.add("codex").add("git");
    snapshot = await stuck.service.check();
    const codex = snapshot.tools.find((tool) => tool.id === "codex");
    assert.deepEqual([codex.installed, codex.notStarting, codex.installCommand], [false, "codex", null]);
    assert.match(codex.help, /already installed at codex, but it does not start/);
    const refused = await stuck.service.installTool("codex");
    assert.equal(refused.state, "failed");
    assert.match(refused.message, /already installed at codex/);
    assert.equal(stuck.installs(), 0, "Never install over an agent that is there");
    // The Mac's git stand-in fails the same way, and an install replaces it.
    assert.equal(snapshot.tools.find((tool) => tool.id === "git").installCommand, "brew install git");

    // Running a Mac stand-in without developer tools opens a system dialog.
    for (const selected of [false, true]) {
      const ran = [];
      const standIns = createSetupService({
        platform: "darwin",
        refresh: async () => {},
        resolve: async (name) => ["git", "python3"].includes(name) ? `/usr/bin/${name}` : null,
        realpath: async (file) => file,
        exists: async () => false,
        run: async (command) => {
          ran.push(command.executable);
          if (command.executable === "/usr/bin/xcode-select") {
            assert.deepEqual(command.args, ["-p"]);
            if (!selected) throw new Error("xcode-select: error: unable to get active developer directory");
            return "/Library/Developer/CommandLineTools";
          }
          return command.executable === "/usr/bin/git" ? "git version 2.50.1" : "Python 3.9.6";
        },
      });
      const { tools } = await standIns.check(false);
      assert.deepEqual(tools.filter((tool) => tool.installed).map((tool) => tool.id), selected ? ["git", "python"] : []);
      assert.equal(ran.some((file) => file !== "/usr/bin/xcode-select"), selected, "A stand-in must not run without developer tools");
    }

    // Codex under an nvm version whose node is not on PATH starts with that node.
    const nvm = "/home/u/.nvm/versions/node/v24.0.0";
    const sibling = createSetupService({
      platform: "linux",
      refresh: async () => {},
      resolve: async (name) => name === "codex" ? `${nvm}/bin/codex` : null,
      realpath: async () => `${nvm}/lib/node_modules/@openai/codex/bin/codex.js`,
      exists: async (file) => file === `${nvm}/bin/node`,
      run: async (command, timeout) => {
        assert.ok(timeout >= 15_000, "A cold start gets as long as the updater allows");
        if (command.executable !== `${nvm}/bin/node`) throw new Error("env: node: No such file or directory");
        assert.deepEqual(command.args, [`${nvm}/bin/codex`, "--version"]);
        return "codex-cli 0.169.0";
      },
    });
    assert.equal((await sibling.check()).tools.find((tool) => tool.id === "codex").version, "codex-cli 0.169.0");

    // A window focus reads no PATH; a Recheck during that check still does.
    const focus = fixture();
    await focus.service.check(false);
    assert.deepEqual(focus.rebuilds, [false]);
    await Promise.all([focus.service.check(false), focus.service.check(), focus.service.check(false)]);
    assert.deepEqual(focus.rebuilds, [false, false, true]);

    const agy = fixture("darwin");
    agy.lands("agy");
    assert.deepEqual(await agy.service.installTool("antigravity"), {
      tool: "antigravity", state: "succeeded", message: "Antigravity is installed.", output: "Downloading package",
    });
    const ran = agy.commands.find((command) => !command.args.includes("--version"));
    assert.deepEqual([ran.executable, ...ran.args], ["bash", "-o", "pipefail", "-c", POSIX.antigravity]);

    const windows = fixture();
    windows.lands("grok");
    assert.equal((await windows.service.installTool("grok")).state, "succeeded");
    const powershell = windows.commands.find((command) => !command.args.includes("--version"));
    assert.match(powershell.executable, /^[A-Z]:\\.*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    assert.equal(powershell.args.at(-1), WINDOWS.grok);

    for (const [raw, expected] of [
      ["curl: (6) Could not resolve host: claude.ai", /internet connection/],
      ["Write Error: Permission denied when attempting to write binary", /not allowed to change a folder/],
      ["cp: No space left on device", /disk space/],
      ["Fatal: Unsupported architecture: i386.", /does not support this computer/],
      ["Security Halt: The downloaded payload checksum does not match the manifest.", /security check/],
      ["The command took too long. Check the installer, then recheck your tools.", /took too long/],
      ["Downloading checksums...\ncurl: (22) The requested URL returned error: 503\nfailed", /internet connection/],
      ["Unsupported architecture: i386\ncurl: (23) Failed writing body", /does not support this computer/],
      ["Segmentation fault", /stopped before it finished/],
    ]) assert.match(explainInstallFailure("Codex", raw), expected, raw);

    const mac = fixture("darwin");
    snapshot = await mac.service.check();
    assert.equal(
      snapshot.tools.find((tool) => tool.id === "python").installCommand,
      "brew install python",
    );
    mac.available.delete("brew");
    snapshot = await mac.service.check();
    assert.deepEqual(planned(snapshot), POSIX, "Agents install on a Mac without Homebrew or npm");
    assert.equal(
      snapshot.tools.find((tool) => tool.id === "git").installCommand,
      null,
    );

    const linux = fixture("linux");
    snapshot = await linux.service.check();
    assert.equal(
      snapshot.tools.find((tool) => tool.id === "git").installCommand,
      null,
    );
    assert.deepEqual(planned(snapshot), POSIX);
    linux.available.delete("curl");
    snapshot = await linux.service.check();
    assert.equal(planned(snapshot).claude, null);
    assert.match(snapshot.tools.find((tool) => tool.id === "claude").help, /needs curl and bash/);
    assert.equal((await linux.service.installTool("claude")).state, "failed");
    assert.equal(linux.installs(), 0);

    await windowFocus(root);
    if (process.platform !== "win32") await Promise.all([realShell(createSetupService, outfile), pathRefresh(outfile)]);
    console.log(
      "Onboarding progress, dependency checks, installer routing, verification, failures, and concurrency passed.",
    );
  } finally {
    rmSync(outfile, { force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
