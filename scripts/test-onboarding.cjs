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

async function main() {
  const root = path.resolve(__dirname, "..");
  const cache = path.join(root, "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  const outfile = path.join(cache, `onboarding-test-${process.pid}.cjs`);
  await esbuild.build({
    stdin: {
      contents:
        'export * from "./src/main/onboarding"; export * from "./src/shared/onboarding"; export * from "./src/main/binary-resolver";',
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
      const service = createSetupService({
        platform,
        resolve: async (name) =>
          available.has(name) || installed.has(name) ? name : null,
        refresh: async () => {
          refreshes++;
        },
        run: async (command, _timeout, output) => {
          commands.push(command);
          if (command.args.includes("--version")) {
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
          if (fail) throw new Error("Network unavailable");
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
      };
    };

    assert.deepEqual(normalizeOnboardingProgress(null), {
      version: 1,
      step: "welcome",
      dismissed: false,
    });
    assert.equal(
      normalizeOnboardingProgress({
        version: 1,
        step: "account",
        dismissed: true,
      }).step,
      "account",
    );
    assert.equal(
      normalizeOnboardingProgress({
        version: 2,
        step: "ready",
        dismissed: true,
      }).dismissed,
      false,
    );
    assert.equal(
      normalizeOnboardingProgress({ version: 1, step: "malformed" }).step,
      "welcome",
    );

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

    if (process.platform !== "win32") await realShell(createSetupService, outfile);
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
