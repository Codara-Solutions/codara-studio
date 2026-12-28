// Focused concurrency harness for src/main/pty-manager.ts.
//
// The SSH transport is stubbed at the process-creation boundary so the test
// can hold a spawn inside its awaited connection setup. That deterministically
// exercises the race where two same-id callers used to both observe a missing
// session and open separate remote shells.
//
//   node scripts/test-pty-spawn-serialization.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MODULE_TS = path.join(ROOT, "src", "main", "pty-manager.ts");
const CACHE_ROOT = path.join(ROOT, "node_modules", ".cache");

function createController() {
  const controller = {
    connectionCalls: [],
    shellCalls: [],
    localSpawnCalls: [],
    binaryCalls: [],
    missingBinary: false,
    activeProfileLeases: new Map(),
    currentDefaultProfileId: "00000000-0000-4000-8000-000000000001",
    codexStateHome: path.resolve(os.homedir(), ".codex"),
    currentDefaultClaudeProfileId: "10000000-0000-4000-8000-000000000001",
    currentDefaultGrokProfileId: "20000000-0000-4000-8000-000000000001",
    failNextLocalSpawn: false,
    gates: [],
    channels: [],
    spawnLocal(exe, args, options) {
      if (controller.failNextLocalSpawn) {
        controller.failNextLocalSpawn = false;
        throw new Error("synthetic local spawn failure");
      }
      const pid = 10_000 + controller.localSpawnCalls.length;
      const dataListeners = [];
      const exitListeners = [];
      let exited = false;
      const handle = {
        pid,
        // OS-level flow control, recorded so the backpressure suite can assert
        // when pty-manager pauses and resumes the child.
        paused: false,
        pauseCalls: 0,
        resumeCalls: 0,
        pause: () => {
          handle.paused = true;
          handle.pauseCalls += 1;
        },
        resume: () => {
          handle.paused = false;
          handle.resumeCalls += 1;
        },
        // Push bytes through onData as the child would.
        emit: (data) => {
          for (const listener of [...dataListeners]) listener(data);
        },
        write: () => undefined,
        resize: () => undefined,
        kill: () => {
          if (exited) return;
          exited = true;
          for (const listener of exitListeners) listener({ exitCode: 0 });
        },
        onData: (listener) => {
          dataListeners.push(listener);
          // Release pty-manager's distinct PowerShell family/profile lock.
          // Queueing this gives doSpawn time to register its prompt tap.
          queueMicrotask(() => listener(Buffer.from("\x1b]633;A")));
          return {
            dispose: () => {
              const index = dataListeners.indexOf(listener);
              if (index >= 0) dataListeners.splice(index, 1);
            },
          };
        },
        onExit: (listener) => {
          exitListeners.push(listener);
          return {
            dispose: () => {
              const index = exitListeners.indexOf(listener);
              if (index >= 0) exitListeners.splice(index, 1);
            },
          };
        },
      };
      controller.localSpawnCalls.push({ exe, args, options, pid, handle });
      return handle;
    },
    resolveProfile(profileId) {
      const selected = profileId ?? controller.currentDefaultProfileId;
      return {
        profileId: selected,
        stateHome: controller.codexStateHome,
        env: {
          ...process.env,
        },
      };
    },
    resolveClaudeProfile(profileId) {
      const selected = profileId ?? controller.currentDefaultClaudeProfileId;
      return {
        profileId: selected,
        managed: selected !== "personal",
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR:
            selected === "personal" ? undefined : `/claude-profiles/${selected}`,
        },
      };
    },
    resolveGrokProfile(profileId) {
      const selected = profileId ?? controller.currentDefaultGrokProfileId;
      return {
        profileId: selected,
        env: {
          ...process.env,
          GROK_HOME: `/grok-profiles/${selected}`,
        },
      };
    },
    acquireProfile(profileId, ownerId) {
      controller.activeProfileLeases.set(ownerId, profileId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        controller.activeProfileLeases.delete(ownerId);
      };
    },
    exitLocal(pid) {
      const call = controller.localSpawnCalls.find((item) => item.pid === pid);
      assert.ok(call, `expected local pty ${pid}`);
      call.handle.kill();
    },
    getConnection(hostId) {
      controller.connectionCalls.push(hostId);
      return new Promise((resolve, reject) => {
        controller.gates.push({
          hostId,
          resolve: () => {
            resolve({
              shell: async () => {
                controller.shellCalls.push(hostId);
                const { EventEmitter } = require("node:events");
                const channel = new EventEmitter();
                channel.stderr = new EventEmitter();
                channel.writes = [];
                channel.write = (data) => channel.writes.push(data);
                channel.setWindow = () => undefined;
                channel.close = () => channel.emit("close");
                controller.channels.push(channel);
                return channel;
              },
            });
          },
          reject,
        });
      });
    },
    takeGate(hostId) {
      const index = controller.gates.findIndex((gate) => gate.hostId === hostId);
      assert.notEqual(index, -1, `expected a pending connection gate for ${hostId}`);
      return controller.gates.splice(index, 1)[0];
    },
  };
  return controller;
}

function stubPlugin() {
  const sources = {
    "node-pty": `
      export function spawn(exe, args, options) {
        return globalThis.__codaraPtySpawnHarness.spawnLocal(exe, args, options);
      }
    `,
    electron: `
      export const app = {
        isPackaged: false,
        getAppPath() { return ${JSON.stringify(ROOT)}; },
      };
    `,
    "@shared/remote": `
      export function isRemotePath(value) {
        return typeof value === "string" && value.startsWith("ssh://");
      }
      export function parseRemotePath(value) {
        const match = /^ssh:\\/\\/([^/]+)(\\/.*)$/.exec(value);
        return match ? { hostId: match[1], path: match[2] } : null;
      }
    `,
    "./remote/connections": `
      export function getConnection(hostId) {
        return globalThis.__codaraPtySpawnHarness.getConnection(hostId);
      }
      export function shQuote(value) {
        return JSON.stringify(value);
      }
    `,
    // Imported by pty-manager for remote agent panes (remote/remote-agents.ts).
    "./preferences-store": `
      export async function loadPreferences() {
        return globalThis.__codaraPtySpawnHarness?.preferences ?? {};
      }
      export async function claudeSkipAccountPrompt() {
        return (await loadPreferences()).claudeSkipAccountPrompt !== false;
      }
    `,
    "./connections": `
      export function shQuote(value) {
        return "'" + value.replace(/'/g, "'\\\\''") + "'";
      }
    `,
    "./env-sanitize": `
      export { sanitizeNestedAgentEnv } from ${JSON.stringify(path.join(ROOT, "src", "main", "env-sanitize.ts"))};
      export function sanitizeElectronViteDevEnv() {}
      export function sanitizeNpmRunScriptEnv() {}
      export function sanitizeHostTerminalEnv() {}
      export function sanitizeAppImageChildEnv() {}
      export function restoreUserZdotdir() {}
      export function userZdotdirFromEnv() { return undefined; }
    `,
    "./path-reconstruction": "export function injectEnrichedPath() {}",
    "./binary-resolver": `
      export async function resolveBinary(name) {
        const controller = globalThis.__codaraPtySpawnHarness;
        controller.binaryCalls.push(name);
        return controller.missingBinary ? null : "/installed tools/bin/" + name;
      }
    `,
    "./pi-session-launch": `
      export async function piSessionLaunch(id, cwd, family, args, extra, binary) {
        const harness = globalThis.__codaraPtySpawnHarness;
        harness.piLaunches.push(id);
        harness.piArgs = { args, extra, binary };
        return { command: "pi", agentDir: "/tmp/fake-home/pinned", release: async () => { harness.piReleases.push(id); } };
      }
    `,
    "./hook-rpc": "export function getHookRpcEnvSafe() { return null; }",
    "./codara-home": "export function codaraHome() { return '/tmp/codara-pty-test'; } export const defaultCodaraHome = codaraHome;",
    "./orchestration/native-codex-profile-runtime": `
      export function resolveNewNativeCodexProfile() {
        return Promise.resolve(globalThis.__codaraPtySpawnHarness.resolveProfile());
      }
      export function resolveFrozenNativeCodexProfile(profileId) {
        return Promise.resolve(globalThis.__codaraPtySpawnHarness.resolveProfile(profileId));
      }
      export function acquireNativeCodexProfileLease(profileId, ownerId) {
        return globalThis.__codaraPtySpawnHarness.acquireProfile(profileId, ownerId);
      }
      export function notifyNativeCodexProfileLeaseReleased() {}
    `,
    "./orchestration/native-cli-process-shutdown": `
      export { nativeCliPtyRoots } from ${JSON.stringify(path.join(ROOT, "src/main/orchestration/native-cli-process-shutdown.ts"))};
      export async function inspectNativeCliProcesses() {
        return globalThis.__codaraPtySpawnHarness.processes ?? [];
      }
    `,
    "./orchestration/native-claude-profile-runtime": `
      export function resolveNewNativeClaudeProfile() {
        return Promise.resolve(globalThis.__codaraPtySpawnHarness.resolveClaudeProfile());
      }
      export function resolveFrozenNativeClaudeProfile(profileId) {
        return Promise.resolve(globalThis.__codaraPtySpawnHarness.resolveClaudeProfile(profileId ?? "personal"));
      }
      export function acquireNativeClaudeProfileLease(profileId, ownerId) {
        return globalThis.__codaraPtySpawnHarness.acquireProfile(profileId, ownerId);
      }
      export function notifyNativeClaudeProfileLeaseReleased() {}
    `,
    "./orchestration/native-grok-profile-runtime": `
      export function resolveNewNativeGrokProfile() {
        return Promise.resolve(globalThis.__codaraPtySpawnHarness.resolveGrokProfile());
      }
      export function resolveFrozenNativeGrokProfile(profileId) {
        return Promise.resolve(globalThis.__codaraPtySpawnHarness.resolveGrokProfile(profileId ?? "personal"));
      }
      export function acquireNativeGrokProfileLease(profileId, ownerId) {
        return globalThis.__codaraPtySpawnHarness.acquireProfile(profileId, ownerId);
      }
      export function notifyNativeGrokProfileLeaseReleased() {}
    `,
    // Never the real live slot: the launch only reports what it would trust.
    "./claude-pretrust": `
      export async function pretrustClaudeFolder(cwd, options) {
        const controller = globalThis.__codaraPtySpawnHarness;
        (controller.pretrusted ??= []).push({ cwd, env: options?.env ?? null });
        return "skipped";
      }
    `,
    "./agent-launch-integration": `
      export function integrationFilesReady() { return Promise.resolve(); }
      export function agentArgsDir() { return "/codara/integrations"; }
      export function claudeLaunchArgs() { return []; }
      export function codexLaunchArgs() { return []; }
      export function plainAgentLaunchArgs(runtime) {
        return runtime === "pi" || runtime === "omp" ? ["--extension", "test-extension"] : [];
      }
      export async function writePiIntegration() { globalThis.__codaraPtySpawnHarness.piIntegrated = true; }
      export async function writeOmpIntegration() { globalThis.__codaraPtySpawnHarness.ompIntegrated = true; }
    `,
    "./orchestration/native-cli-shell-defaults": `
      export { personalCliShellHomeEnvironment } from ${JSON.stringify(path.join(ROOT, "src", "main", "orchestration", "native-cli-shell-defaults.ts"))};
      export async function resolvePlainShellAccountSelectors() {
        return globalThis.__codaraPtySpawnHarness.plainShellSelectors ?? {};
      }
    `,
    "./orchestration/claude-cli-profile-environment": `
      export { withClaudeAccountDialogOff, claudeAccountDialogDropScript, CLAUDE_ACCOUNT_DIALOG_ENV, CLAUDE_ACCOUNT_DIALOG_MARK_ENV } from ${JSON.stringify(path.join(ROOT, "src", "main", "orchestration", "claude-cli-profile-environment.ts"))};
      export function buildClaudeCliProfileEnvironment(baseEnv, configDir) {
        const env = {};
        for (const [key, value] of Object.entries(baseEnv)) {
          const upper = key.toUpperCase();
          if (
            upper === "CLAUDE_CONFIG_DIR" ||
            upper === "ANTHROPIC_API_KEY" ||
            upper === "CLAUDE_SECURESTORAGE_CONFIG_DIR" ||
            upper === "CLAUDE_CODE_HOST_CREDS_FILE" ||
            upper === "CLAUDE_CODE_HOST_AUTH_ENV_VAR" ||
            upper === "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"
          ) continue;
          if (typeof value === "string") env[key] = value;
        }
        if (configDir !== null) env.CLAUDE_CONFIG_DIR = configDir;
        return env;
      }
    `,
    "./orchestration/grok-cli-profile-execution": `
      export function buildGrokCliProfileEnvironment(baseEnv, grokHome) {
        const env = {};
        for (const [key, value] of Object.entries(baseEnv)) {
          const upper = key.toUpperCase();
          if (upper === "GROK_HOME" || upper === "XAI_API_KEY") continue;
          if (typeof value === "string") env[key] = value;
        }
        env.GROK_HOME = grokHome;
        return env;
      }
    `,
    "./terminal-foreground": `
      export async function continueForegroundJob(pid) {
        const controller = globalThis.__codaraPtySpawnHarness;
        (controller.continuedForeground ??= []).push(pid);
        return null;
      }
    `,
  };

  return {
    name: "pty-spawn-harness-stubs",
    setup(build) {
      for (const specifier of Object.keys(sources)) {
        build.onResolve(
          { filter: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}$`) },
          () => ({ path: specifier, namespace: "pty-spawn-harness" }),
        );
      }
      build.onLoad({ filter: /.*/, namespace: "pty-spawn-harness" }, (args) => ({
        contents: sources[args.path],
        loader: "js",
        resolveDir: ROOT,
      }));
    },
  };
}

const remoteOptions = (id, hostId, startupCommand) => ({
  id,
  shell: {
    id: "remote-test",
    label: "Remote test shell",
    exe: "unused",
    args: [],
    family: "other",
  },
  cwd: `ssh://${hostId}/workspace`,
  cols: 100,
  rows: 30,
  webContents: null,
  startupCommand,
});

const localOptions = (id) => ({
  id,
  shell: {
    id: "local-test",
    label: "Local test shell",
    exe: "pwsh-test",
    args: ["-NoLogo"],
    family: "pwsh",
  },
  cwd: "/tmp",
  cols: 100,
  rows: 30,
  webContents: null,
});

const localCodexOptions = (id, nativeCodexProfileId) => ({
  ...localOptions(id),
  startupCommand: "codex --yolo",
  nativeCodexProfileId,
});

const localClaudeOptions = (id, nativeClaudeProfileId) => ({
  ...localOptions(id),
  startupCommand: "claude --dangerously-skip-permissions",
  nativeClaudeProfileId,
});

const localGrokOptions = (id, nativeGrokProfileId) => ({
  ...localOptions(id),
  startupCommand: "grok --yolo",
  nativeGrokProfileId,
});

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function main() {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(CACHE_ROOT, "pty-spawn-serialization-"));
  const outfile = path.join(tmp, "pty-manager.bundle.cjs");

  try {
    await esbuild.build({
      entryPoints: [MODULE_TS],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile,
      plugins: [stubPlugin()],
      logLevel: "silent",
    });

    // The account stores the bundle still builds read the Codara home: a
    // temporary one, never the real home of whoever runs the suite.
    process.env.CODARA_HOME_DIR = path.join(tmp, "codara-home");
    // A runner inside Claude Code may export these; the cases below set them.
    delete process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG;
    delete process.env.SPARK_CLAUDE_ACCOUNT_DIALOG_SET;
    const controller = createController();
    globalThis.__codaraPtySpawnHarness = controller;
    const pty = require(outfile);

    controller.missingBinary = true;
    await assert.rejects(pty.spawn(localCodexOptions("missing-codex")), /Cannot find codex/);
    assert.equal(controller.localSpawnCalls.length, 0);
    assert.equal(controller.activeProfileLeases.size, 0);
    controller.missingBinary = false;

    // The pane holds a temporary Pi login until exit. A failed spawn must
    // release it too, and a reattach must not create another copy.
    controller.piLaunches = [];
    controller.piReleases = [];
    controller.preferences = { piSessionProfileId: "test-plan" };
    const pi = { ...localOptions("pi-login"), startupCommand: "pi",
      shell: { id: "zsh", label: "zsh", exe: "/bin/zsh", args: [], family: "zsh" } };
    controller.missingBinary = true;
    await assert.rejects(pty.spawn(pi), /Pi is not installed/);
    assert.deepEqual(controller.piLaunches, []);
    controller.missingBinary = false;
    const startedPi = await pty.spawn(pi);
    assert.equal(pty.sessionResourceHomes(pi.id).pi, "/tmp/fake-home/pinned");
    assert.equal((await pty.spawn(pi)).attached, true);
    assert.deepEqual(controller.piLaunches, ["test-plan"]);
    assert.deepEqual(controller.piReleases, []);
    controller.exitLocal(startedPi.pid);
    pty.dispose(pi.id);
    assert.deepEqual(controller.piReleases, ["test-plan"]);
    controller.failNextLocalSpawn = true;
    await assert.rejects(pty.spawn({ ...pi, id: "pi-error" }), /synthetic local spawn failure/);
    assert.deepEqual(controller.piReleases, ["test-plan", "test-plan"]);
    const uuid = "00000000-0000-4000-8000-000000000001";
    const prompt = "Read the file /tmp/test/agent-session-briefs/as-" + uuid + ".md and do what it says.";
    controller.piIntegrated = false;
    for (const [binary, args] of [["pi", "--thinking high --"], ["omp", "--thinking high --"], ["grok", "--session-id " + uuid + " --"], ["agy", "-i"]]) {
      const id = "delegated-" + binary;
      const startupCommand = binary + " " + args + " '" + prompt + "'";
      const options = { ...localOptions(id), startupCommand, ...(binary === "pi" ? { shell: pi.shell } : {}) };
      controller.missingBinary = true;
      await assert.rejects(pty.spawn(options), /Cannot find|not installed/);
      controller.missingBinary = false;
      const spawned = await pty.spawn(options);
      const call = controller.localSpawnCalls.at(-1);
      assert.equal(pty.sessionStartupCommand(id), startupCommand);
      assert.equal(call.options.env.SPARK_NO_SHELL_INTEGRATION, "1");
      assert.ok(call.args.at(-1).includes("]633;A"), binary + " marks the prompt on return");
      if (binary === "pi") {
        assert.equal(controller.piIntegrated, true);
        assert.equal(controller.piLaunches.at(-1), "test-plan");
        assert.deepEqual(controller.piArgs, {
          args: ["--thinking", "high", "--", prompt], extra: ["--extension", "test-extension"], binary: "/installed tools/bin/pi",
        });
      } else {
        const command = call.args.at(-1);
        assert.ok(command.includes("'/installed tools/bin/" + binary + "'") && command.includes("'" + prompt + "'"));
        assert.doesNotMatch(command, /--yolo/);
        if (binary === "grok") {
          assert.equal(call.options.env.GROK_HOME, "/grok-profiles/" + controller.currentDefaultGrokProfileId);
        } else if (binary === "omp") {
          assert.equal(controller.ompIntegrated, true);
          assert.ok(command.includes("'--extension' 'test-extension'"));
          assert.ok(command.includes("'--thinking' 'high'"));
        } else {
          assert.ok(command.includes("'-i'"));
        }
      }
      controller.exitLocal(spawned.pid);
      pty.dispose(id);
    }
    delete controller.preferences;

    for (const runtime of ["codex", "claude", "grok"]) {
      const options = runtime === "codex" ? localCodexOptions(runtime)
        : runtime === "claude" ? localClaudeOptions(runtime) : localGrokOptions(runtime);
      options.shell = { id: "zsh", label: "zsh", exe: "/bin/zsh", args: [], family: "zsh" };
      options.env = { SPARK_NO_SHELL_INTEGRATION: "1", PATH: "/usr/bin:/bin" };
      await pty.spawn(options);
      const call = controller.localSpawnCalls.at(-1);
      assert.ok(call.args.at(-1).startsWith(`'/installed tools/bin/${runtime}' `));
      assert.ok((call.options.env.Path ?? call.options.env.PATH).startsWith(`/installed tools/bin${path.delimiter}`));
      controller.exitLocal(call.pid);
      pty.dispose(runtime);
    }
    assert.equal(controller.activeProfileLeases.size, 0);
    // Claude's folder trust is settled before its launch, as Codex's is on
    // its command line; Codex and Grok panes write nothing.
    assert.deepEqual(controller.pretrusted.map((entry) => entry.cwd), ["/tmp"]);
    assert.equal(controller.pretrusted[0].env.SPARK_NO_SHELL_INTEGRATION, "1", "the pane's own env decides");
    // A `claude` Studio does not rewrite (an agent's or a standing
    // terminal's command) is still a Claude launch; a plain shell is not.
    for (const [id, startupCommand] of [["typed-claude", "claude --settings /x/settings.json"], ["plain", undefined]]) {
      await pty.spawn({ ...localOptions(id), startupCommand });
      controller.exitLocal(controller.localSpawnCalls.at(-1).pid);
      pty.dispose(id);
    }
    assert.deepEqual(controller.pretrusted.map((entry) => entry.cwd), ["/tmp", "/tmp"]);
    controller.pretrusted.length = 0;
    controller.localSpawnCalls.length = 0;
    controller.binaryCalls.length = 0;

    // Same id: only the first caller may cross the remote process boundary.
    const first = pty.spawn(remoteOptions("same-id", "same-host", "codex"));
    const second = pty.spawn(remoteOptions("same-id", "same-host", "claude"));
    await nextTurn();
    assert.equal(
      controller.connectionCalls.filter((host) => host === "same-host").length,
      1,
      "same-id callers must serialize before awaited SSH connection setup",
    );
    controller.takeGate("same-host").resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(
      controller.shellCalls.filter((host) => host === "same-host").length,
      1,
      "same-id callers must create exactly one remote shell/OS process",
    );
    assert.equal(firstResult.startupCommandHandled, true);
    assert.equal(firstResult.attached, undefined);
    assert.equal(secondResult.startupCommandHandled, false);
    assert.equal(secondResult.attached, true);
    assert.equal(secondResult.pid, firstResult.pid);
    assert.equal(controller.binaryCalls.length, 0, "remote sessions must resolve CLIs on the remote host");

    // The local PowerShell path has multiple awaits of its own. Its existing
    // family lock protects profile files across ids but, by itself, does not
    // re-check session identity after waiting. The per-id queue must also
    // prevent a second local OS process.
    const localFirst = pty.spawn(localOptions("local-same-id"));
    const localSecond = pty.spawn(localOptions("local-same-id"));
    const [localFirstResult, localSecondResult] = await Promise.all([
      localFirst,
      localSecond,
    ]);
    assert.equal(
      controller.localSpawnCalls.filter((call) => call.exe === "pwsh-test").length,
      1,
      "same-id local callers must create exactly one node-pty process",
    );
    assert.equal(localSecondResult.pid, localFirstResult.pid);
    assert.equal(localSecondResult.attached, true);

    // Observation-only resource data carries an exact generation fence. A
    // stale cleanup decision from before a same-id respawn must never kill the
    // replacement process.
    const firstSnapshot = pty.resourceSnapshot();
    const firstDiagnostic = firstSnapshot.sessions.find(
      (session) => session.id === "local-same-id",
    );
    assert.ok(firstDiagnostic, "live local PTY appears in resource snapshot");
    assert.equal(firstDiagnostic.pid, localFirstResult.pid);
    assert.equal(firstDiagnostic.cwd, "/tmp");
    assert.equal(firstDiagnostic.remote, false);
    assert.ok(firstDiagnostic.generationId);
    assert.ok(firstDiagnostic.createdAt <= firstSnapshot.sampledAt);
    assert.equal(firstSnapshot.totals.live, firstSnapshot.sessions.length);
    const staleGeneration = firstDiagnostic.generationId;
    pty.killImmediate("local-same-id");
    const replacement = await pty.spawn(localOptions("local-same-id"));
    const replacementDiagnostic = pty
      .resourceSnapshot()
      .sessions.find((session) => session.id === "local-same-id");
    assert.ok(replacementDiagnostic);
    assert.notEqual(replacementDiagnostic.generationId, staleGeneration);
    assert.equal(
      pty.killIfGeneration("local-same-id", staleGeneration),
      false,
      "stale generation cannot kill a replacement",
    );
    assert.equal(pty.exists("local-same-id"), true);
    assert.equal(
      pty.killIfGeneration(
        "local-same-id",
        replacementDiagnostic.generationId,
      ),
      true,
    );
    assert.equal(pty.exists("local-same-id"), false);
    assert.ok(replacement.pid > 0);

    // A fresh manual Codex pane resolves the configured default once, pins the
    // one shared state home into its shell and retains the existing process on
    // same-id attach even after the default changes.
    process.env.OPENAI_API_KEY = "must-not-leak";
    const firstProfile = controller.currentDefaultProfileId;
    const codexFirst = await pty.spawn(localCodexOptions("codex-frozen"));
    const firstCodexSpawn = controller.localSpawnCalls.at(-1);
    assert.equal(codexFirst.nativeCodexProfileId, firstProfile);
    assert.equal(firstCodexSpawn.options.env.CODEX_HOME, undefined);
    assert.equal(firstCodexSpawn.options.env.OPENAI_API_KEY, undefined);
    assert.equal(controller.activeProfileLeases.get("terminal:codex-frozen"), firstProfile);
    controller.currentDefaultProfileId =
      "00000000-0000-4000-8000-000000000002";
    const spawnCountBeforeAttach = controller.localSpawnCalls.length;
    const codexAttach = await pty.spawn(localCodexOptions("codex-frozen"));
    assert.equal(codexAttach.nativeCodexProfileId, firstProfile);
    assert.equal(
      controller.localSpawnCalls.length,
      spawnCountBeforeAttach,
      "default changes must not respawn or reroute an existing pane",
    );
    pty.killImmediate("codex-frozen");
    assert.equal(controller.activeProfileLeases.has("terminal:codex-frozen"), false);

    controller.codexStateHome = path.join(tmp, "custom codex home");
    for (const restored of [false, true]) {
      const id = restored ? "codex-custom-resumed" : "codex-custom-new";
      const options = localCodexOptions(id, restored ? firstProfile : undefined);
      if (restored) {
        options.startupCommand = "codex resume 00000000-0000-4000-8000-000000000003 --yolo";
      }
      options.env = { CODEX_HOME: path.join(tmp, "stale-selector") };
      await pty.spawn(options);
      const childEnv = controller.localSpawnCalls.at(-1).options.env;
      assert.equal(pty.sessionResourceHomes(id).codex, controller.codexStateHome);
      assert.equal(
        childEnv.CODEX_HOME,
        controller.codexStateHome,
        "new and restored terminals must use the resolved history home",
      );
      assert.equal(childEnv.OPENAI_API_KEY, undefined);
      pty.killImmediate(id);
    }
    controller.codexStateHome = path.resolve(os.homedir(), ".codex");

    // Process-construction failure releases the deletion-blocking lease.
    controller.failNextLocalSpawn = true;
    await assert.rejects(
      () => pty.spawn(localCodexOptions("codex-failed")),
      /synthetic local spawn failure/,
    );
    assert.equal(controller.activeProfileLeases.has("terminal:codex-failed"), false);
    delete process.env.OPENAI_API_KEY;

    // Native Claude has the same lifecycle contract, but selects an exact
    // CLAUDE_CONFIG_DIR and strips every ambient auth/host-bypass seam. An
    // inherited follow flag (Studio launched from a Codara pane) must not
    // reach a frozen pane, and the home pointer is always this app's.
    process.env.SPARK_FOLLOW_ACTIVE_ACCOUNT = "1";
    process.env.SPARK_HOME_DIR = "/outer/app/home";
    const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const previousGrokHome = process.env.GROK_HOME;
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "personal claude");
    process.env.GROK_HOME = path.join(tmp, "personal grok");
    process.env.ANTHROPIC_API_KEY = "must-not-leak";
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = "/wrong/securestorage";
    process.env.CLAUDE_CODE_HOST_CREDS_FILE = "/wrong/host-creds";
    const firstClaudeProfile = controller.currentDefaultClaudeProfileId;
    const claudeFirst = await pty.spawn(localClaudeOptions("claude-frozen"));
    const firstClaudeSpawn = controller.localSpawnCalls.at(-1);
    assert.equal(pty.sessionResourceHomes("claude-frozen").claude, firstClaudeSpawn.options.env.CLAUDE_CONFIG_DIR);
    assert.equal(firstClaudeSpawn.options.env.SPARK_PERSONAL_CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
    assert.equal(firstClaudeSpawn.options.env.SPARK_PERSONAL_GROK_HOME, process.env.GROK_HOME);
    if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
    if (previousGrokHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previousGrokHome;
    assert.equal(claudeFirst.nativeClaudeProfileId, firstClaudeProfile);
    assert.equal(
      firstClaudeSpawn.options.env.CLAUDE_CONFIG_DIR,
      `/claude-profiles/${firstClaudeProfile}`,
    );
    assert.equal(firstClaudeSpawn.options.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(
      firstClaudeSpawn.options.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
      undefined,
    );
    assert.equal(firstClaudeSpawn.options.env.CLAUDE_CODE_HOST_CREDS_FILE, undefined);
    assert.equal(
      firstClaudeSpawn.options.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG,
      "1",
      "a Claude pane in the live slot runs without the account dialog",
    );
    assert.equal(firstClaudeSpawn.options.env.SPARK_CLAUDE_ACCOUNT_DIALOG_SET, "1");
    assert.equal(
      firstClaudeSpawn.options.env.SPARK_FOLLOW_ACTIVE_ACCOUNT,
      "1",
      "a user's frozen agent pane follows the Active account once the agent exits",
    );
    await pty.spawn({
      ...localClaudeOptions("claude-worker", "10000000-0000-4000-8000-0000000000ff"),
      env: { SPARK_RUN_ID: "run-1", SPARK_NO_SHELL_INTEGRATION: "1" },
    });
    assert.equal(
      controller.localSpawnCalls.at(-1).options.env.SPARK_FOLLOW_ACTIVE_ACCOUNT,
      undefined,
      "a Cora worker pane never follows",
    );
    pty.killImmediate("claude-worker");
    assert.equal(
      firstClaudeSpawn.options.env.SPARK_HOME_DIR,
      "/tmp/codara-pty-test",
      "the pane carries this app's home, not an inherited one",
    );
    const plainShell = await pty.spawn(localOptions("plain-follow"));
    const plainSpawn = controller.localSpawnCalls.at(-1);
    assert.equal(plainSpawn.pid, plainShell.pid);
    assert.equal(plainSpawn.options.env.SPARK_FOLLOW_ACTIVE_ACCOUNT, "1", "a plain user shell follows");
    assert.equal(plainSpawn.options.env.SPARK_HOME_DIR, "/tmp/codara-pty-test");
    if (process.platform !== "win32") {
      assert.equal(plainSpawn.options.env.SPARK_PI_LAUNCHER, path.join(ROOT, "out/shell-integration/pi-launch.cjs"));
    }
    pty.killImmediate("plain-follow");
    delete process.env.SPARK_FOLLOW_ACTIVE_ACCOUNT;
    delete process.env.SPARK_HOME_DIR;
    assert.equal(
      controller.activeProfileLeases.get("terminal:claude-frozen"),
      firstClaudeProfile,
    );
    controller.currentDefaultClaudeProfileId =
      "10000000-0000-4000-8000-000000000002";
    const claudeAttach = await pty.spawn(localClaudeOptions("claude-frozen"));
    assert.equal(claudeAttach.nativeClaudeProfileId, firstClaudeProfile);
    assert.equal(
      controller.localSpawnCalls.filter(
        (call) =>
          call.options.env?.CLAUDE_CONFIG_DIR ===
          `/claude-profiles/${firstClaudeProfile}`,
      ).length,
      1,
      "Claude default changes must not reroute an existing pane",
    );
    controller.exitLocal(claudeFirst.pid);
    assert.equal(
      controller.activeProfileLeases.has("terminal:claude-frozen"),
      false,
      "natural Claude PTY exit releases its account lease",
    );

    const killedClaude = await pty.spawn(localClaudeOptions("claude-killed"));
    assert.equal(
      controller.activeProfileLeases.get("terminal:claude-killed"),
      controller.currentDefaultClaudeProfileId,
    );
    pty.killImmediate(killedClaude.id);
    assert.equal(
      controller.activeProfileLeases.has("terminal:claude-killed"),
      false,
      "explicit Claude PTY kill releases its account lease",
    );

    controller.failNextLocalSpawn = true;
    await assert.rejects(
      () => pty.spawn(localClaudeOptions("claude-failed")),
      /synthetic local spawn failure/,
    );
    assert.equal(
      controller.activeProfileLeases.has("terminal:claude-failed"),
      false,
      "Claude process-construction failure releases its account lease",
    );

    // "Continue Claude sessions after a switch" in every local launch path:
    // a frozen or resumed Claude pane (agent sessions, standing terminals and
    // phone launches end here too) in the live slot gets it; a plain shell there
    // never does: its `claude` wrapper adds it to one call.
    const dialogOf = (id) => {
      const env = controller.localSpawnCalls.at(-1).options.env;
      pty.killImmediate(id);
      return `${env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG ?? "unset"}|${env.SPARK_CLAUDE_ACCOUNT_DIALOG_SET ?? "unset"}`;
    };
    const liveSlot = `/claude-profiles/${controller.currentDefaultClaudeProfileId}`;
    controller.plainShellSelectors = { claudeConfigDir: liveSlot };
    await pty.spawn(localOptions("dialog-plain"));
    assert.equal(controller.localSpawnCalls.at(-1).options.env.CLAUDE_CONFIG_DIR, liveSlot);
    assert.equal(dialogOf("dialog-plain"), "unset|unset", "a plain shell in the live slot gets nothing at spawn");
    await pty.spawn(localClaudeOptions("dialog-resume", controller.currentDefaultClaudeProfileId));
    assert.equal(dialogOf("dialog-resume"), "1|1", "a resumed Claude pane");
    await pty.spawn(localClaudeOptions("dialog-personal", "personal"));
    assert.equal(dialogOf("dialog-personal"), "unset|unset", "never on the person's own login");
    // The startup line removes Codara's pair between the agent and the shell
    // left after it, in every shell that takes the agent on that line and
    // only in a pane that was given the pair.
    const startupLine = async (family, profileId, env) => {
      const id = `dialog-line-${family}-${profileId}-${env ? "bare" : "integrated"}`;
      await pty.spawn({
        ...localClaudeOptions(id, profileId),
        shell: { id: `${family}-test`, label: family, exe: `${family}-test`, args: [], family },
        ...(env ? { env } : {}),
      });
      const args = controller.localSpawnCalls.at(-1).args;
      pty.killImmediate(id);
      return String(args.at(-1));
    };
    const live = controller.currentDefaultClaudeProfileId;
    const posixDrop =
      '; [ "${SPARK_CLAUDE_ACCOUNT_DIALOG_SET-}" = 1 ] && { [ "${CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG-}" = 1 ] && unset CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG; unset SPARK_CLAUDE_ACCOUNT_DIALOG_SET; }; exec ';
    for (const family of ["bash", "zsh", "sh"]) {
      assert.ok((await startupLine(family, live)).includes(posixDrop), `${family}: the pair goes before the shell left after the agent`);
      assert.ok(!(await startupLine(family, "personal")).includes("ACCOUNT_DIALOG"), `${family}: a pane without the pair has an unchanged line`);
    }
    assert.match(await startupLine("fish", live), /; if test .*set -e CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG; set -e SPARK_CLAUDE_ACCOUNT_DIALOG_SET; end$/);
    const bare = { SPARK_NO_SHELL_INTEGRATION: "1" };
    for (const family of ["bash", "zsh", "sh", "fish", "powershell", "pwsh"]) {
      const line = await startupLine(family, "personal", bare);
      assert.ok(line.includes(family.startsWith("p")
        ? '; [Console]::Write("$([char]27)]633;A$([char]7)")'
        : "; printf '\\033]633;A\\007'"), family + " marks the prompt after the agent returns");
    }
    assert.match(await startupLine("pwsh", live, bare), /; if \(\$env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET -eq '1'\) \{ .*Remove-Item Env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET \}$/);
    assert.ok(!(await startupLine("pwsh", "personal", bare)).includes("ACCOUNT_DIALOG"));
    assert.ok(!(await startupLine("cmd", live)).includes("ACCOUNT_DIALOG"), "cmd keeps its line");
    await pty.spawn(localCodexOptions("dialog-codex"));
    assert.equal(dialogOf("dialog-codex"), "unset|unset", "a Codex pane gets nothing");
    controller.preferences = { claudeSkipAccountPrompt: false };
    await pty.spawn(localClaudeOptions("dialog-off"));
    assert.equal(dialogOf("dialog-off"), "unset|unset", "the setting off sets nothing");
    controller.preferences = {};
    process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = "0";
    await pty.spawn(localClaudeOptions("dialog-own"));
    assert.equal(dialogOf("dialog-own"), "0|unset", "the person's own value wins");
    process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = "1";
    process.env.SPARK_CLAUDE_ACCOUNT_DIALOG_SET = "1";
    await pty.spawn(localClaudeOptions("dialog-outer", "personal"));
    assert.equal(dialogOf("dialog-outer"), "unset|unset", "an outer Codara pane's value never reaches the person's login");
    delete process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG;
    delete process.env.SPARK_CLAUDE_ACCOUNT_DIALOG_SET;
    delete controller.plainShellSelectors;
    await assert.rejects(
      () =>
        pty.spawn({
          ...remoteOptions("ssh-claude-profile", "ssh-profile-host", "claude"),
          nativeClaudeProfileId: firstClaudeProfile,
        }),
      /only available in local terminals/,
    );
    assert.equal(
      controller.connectionCalls.includes("ssh-profile-host"),
      false,
      "an SSH terminal must reject a local Claude profile before dialing",
    );
    await assert.rejects(
      () =>
        pty.spawn({
          ...remoteOptions("ssh-grok-profile", "ssh-grok-profile-host", "grok"),
          nativeGrokProfileId: controller.currentDefaultGrokProfileId,
        }),
      /only available in local terminals/,
    );
    assert.equal(
      controller.connectionCalls.includes("ssh-grok-profile-host"),
      false,
      "an SSH terminal must reject a local Grok profile before dialing",
    );
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    delete process.env.CLAUDE_CODE_HOST_CREDS_FILE;

    // A Grok pane is frozen on the GROK_HOME it started with: a default
    // change reroutes only new panes, exactly like Claude.
    const firstGrokProfile = controller.currentDefaultGrokProfileId;
    const grokFirst = await pty.spawn(localGrokOptions("grok-frozen"));
    assert.equal(grokFirst.nativeGrokProfileId, firstGrokProfile);
    assert.equal(
      controller.localSpawnCalls.at(-1).options.env.GROK_HOME,
      `/grok-profiles/${firstGrokProfile}`,
    );
    controller.currentDefaultGrokProfileId = "20000000-0000-4000-8000-000000000002";
    const grokAttach = await pty.spawn(localGrokOptions("grok-frozen"));
    assert.equal(pty.sessionResourceHomes("grok-frozen").grok, `/grok-profiles/${firstGrokProfile}`);
    assert.equal(grokAttach.nativeGrokProfileId, firstGrokProfile);
    assert.equal(
      controller.localSpawnCalls.filter(
        (call) => call.options.env?.GROK_HOME === `/grok-profiles/${firstGrokProfile}`,
      ).length,
      1,
      "Grok default changes must not reroute an existing pane",
    );
    const grokNew = await pty.spawn(localGrokOptions("grok-new"));
    assert.equal(grokNew.nativeGrokProfileId, controller.currentDefaultGrokProfileId);
    assert.equal(
      controller.localSpawnCalls.at(-1).options.env.GROK_HOME,
      `/grok-profiles/${controller.currentDefaultGrokProfileId}`,
      "a new Grok pane follows the new default",
    );
    controller.exitLocal(grokFirst.pid);
    controller.exitLocal(grokNew.pid);
    assert.equal(controller.activeProfileLeases.has("terminal:grok-frozen"), false);

    // Account activation closes exactly one CLI family through the same
    // graceful PTY path used at app quit. Other agent families stay alive and
    // every closed pane releases its account lease before selection changes.
    const closeCodex = await pty.spawn(localCodexOptions("switch-codex"));
    const keepClaude = await pty.spawn(localClaudeOptions("switch-claude"));
    const closeGrok = await pty.spawn(localGrokOptions("switch-grok"));
    const idleCodexShell = await pty.spawn(localCodexOptions("idle-codex-shell"));
    const typedCodexShell = await pty.spawn(localOptions("typed-codex-shell"));
    controller.processes = [
      { pid: closeCodex.pid, parentPid: 1, command: "zsh" },
      { pid: 500001, parentPid: closeCodex.pid, command: "codex --yolo", executable: "/bin/codex" },
      { pid: idleCodexShell.pid, parentPid: 1, command: "zsh" },
      { pid: typedCodexShell.pid, parentPid: 1, command: "zsh" },
      { pid: 500002, parentPid: typedCodexShell.pid, command: "codex --yolo", executable: "/bin/codex" },
    ];
    assert.equal(await pty.liveNativeCliRuntimeSessionCount("codex"), 2);
    let closedExit;
    pty.onExit(closeCodex.id, info => { closedExit = info; });
    const codexClosed = await pty.disposeNativeCliRuntimeGraceful("codex", 0);
    assert.equal(codexClosed.closedSessionCount, 2);
    assert.equal(closedExit.sanctioned, true, "account switches are deliberate exits");
    assert.equal(pty.exists(idleCodexShell.id), true, "a shell whose Codex exited stays open");
    assert.equal(pty.exists(typedCodexShell.id), false, "Codex typed in a plain shell is closed too");
    assert.equal(await pty.liveNativeCliRuntimeSessionCount("codex"), 0);
    assert.equal(pty.exists(closeCodex.id), false);
    assert.equal(pty.exists(keepClaude.id), true);
    assert.equal(pty.exists(closeGrok.id), true);
    assert.equal(
      controller.activeProfileLeases.has("terminal:switch-codex"),
      false,
    );
    const grokClosed = await pty.disposeNativeCliRuntimeGraceful("grok", 0);
    assert.equal(grokClosed.closedSessionCount, 1);
    assert.equal(pty.exists(closeGrok.id), false);
    assert.equal(pty.exists(keepClaude.id), true);
    assert.equal(
      controller.activeProfileLeases.has("terminal:switch-grok"),
      false,
      "explicit Grok PTY close releases its account lease",
    );
    controller.failNextLocalSpawn = true;
    await assert.rejects(
      () => pty.spawn(localGrokOptions("grok-failed")),
      /synthetic local spawn failure/,
    );
    assert.equal(
      controller.activeProfileLeases.has("terminal:grok-failed"),
      false,
      "Grok process-construction failure releases its account lease",
    );
    const claudeClosed = await pty.disposeNativeCliRuntimeGraceful("claude", 0);
    assert.equal(claudeClosed.closedSessionCount, 1);
    assert.equal(pty.exists(keepClaude.id), false);

    // Failure must release the id. The queued caller retries the complete
    // transaction and is allowed to create the session.
    const failed = pty.spawn(remoteOptions("recover-id", "recover-host"));
    const failedOutcome = failed.then(
      () => null,
      (error) => error,
    );
    const recovered = pty.spawn(remoteOptions("recover-id", "recover-host"));
    await nextTurn();
    assert.equal(
      controller.connectionCalls.filter((host) => host === "recover-host").length,
      1,
      "queued recovery must wait while the first same-id spawn is unresolved",
    );
    controller.takeGate("recover-host").reject(new Error("synthetic SSH dial failure"));
    const failure = await failedOutcome;
    assert.match(failure?.message ?? "", /synthetic SSH dial failure/);
    await nextTurn();
    assert.equal(
      controller.connectionCalls.filter((host) => host === "recover-host").length,
      2,
      "a failed spawn must release the same-id queue",
    );
    controller.takeGate("recover-host").resolve();
    const recoveredResult = await recovered;
    assert.equal(recoveredResult.id, "recover-id");
    assert.equal(
      controller.shellCalls.filter((host) => host === "recover-host").length,
      1,
      "error recovery must create one replacement process",
    );

    // Different ids must remain independent: this lock is not a global spawn
    // bottleneck.
    const left = pty.spawn(remoteOptions("left-id", "left-host"));
    const right = pty.spawn(remoteOptions("right-id", "right-host"));
    await nextTurn();
    assert.equal(
      controller.connectionCalls.filter((host) => host === "left-host").length,
      1,
      "left session should begin without waiting for another id",
    );
    assert.equal(
      controller.connectionCalls.filter((host) => host === "right-host").length,
      1,
      "right session should begin without waiting for another id",
    );
    controller.takeGate("left-host").resolve();
    controller.takeGate("right-host").resolve();
    await Promise.all([left, right]);

    pty.disposeAll();
    console.log("PASS same-id concurrent spawns create one process");
    console.log("PASS same-id local profile-loading spawns create one process");
    console.log("PASS failed spawns release queued same-id callers");
    console.log("PASS native Codex terminal profiles freeze defaults, sanitize env, and release leases");
    console.log("PASS account switching gracefully closes exactly one native CLI family");
    console.log("PASS PTY resource snapshots fence same-id replacements by generation");
    console.log("PASS different session ids remain concurrent");
  } finally {
    delete globalThis.__codaraPtySpawnHarness;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

// Shared with sibling suites (test-pty-render-backpressure.cjs) so the stub
// plugin and controller have one definition.
module.exports = { createController, stubPlugin, localOptions, MODULE_TS, CACHE_ROOT, nextTurn };
