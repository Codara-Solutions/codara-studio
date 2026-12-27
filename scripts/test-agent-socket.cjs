// test-runner: heavy (boots Electron)
// Integration test for the agent-socket RPC layer + MCP discovery contract.
//
// Unlike the esbuild-stub harnesses, this drives the REAL app: it launches the
// built Electron main (npm run build first) under a throwaway CODARA_HOME_DIR,
// waits for the agent-socket handshake file, fabricates run.json files on
// disk (run-store reads any well-formed run.json on cache miss), and speaks
// bearer-authed JSON-RPC to the loopback socket — the exact path the
// the codara-studio MCP server uses.
//
//   npm run build && node scripts/test-agent-socket.cjs
//
// Covers: handshake discovery, auth rejection, unknown-method error, headless
// Cora chat create/send/wait, workspace auto-registration, the one-way
// automation-mode gate (execute tools rejected on automation chats, while an
// ordinary execute chat may manage automations), fabricated-run reads, and
// preview op reachability (no-tab error — headless boot has no preview tab,
// which is itself the assertion).
//
// Exits non-zero on any failed assertion.

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const ROOT = path.resolve(__dirname, "..");
// The booted app opens its window on a private display, never on the desktop;
// checked before anything is created, since a refusal exits at once.
require("./virtual-display.cjs").keepTestAppOffDesktop();
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cora-socket-test-"));
const HANDSHAKE = path.join(HOME, "agent-socket.json");
const READY_GATE = path.join(HOME, "ready-gate");
const ACCOUNT_ACCESS_SECRET = "account-access-secret-must-never-leak";
const ACCOUNT_REFRESH_SECRET = "account-refresh-secret-must-never-leak";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every process the booted app started, helpers included, names this test's
// own folder: on Linux each inherits it as CODARA_HOME_DIR; on macOS, where
// another process's environment is not readable, Chromium passes it on the
// command line (the crash handler's database, the helpers' user data dir).
// Elsewhere none is listed, and the removal below goes ahead at once.
function appProcessesLeft() {
  if (process.platform === "linux") {
    const marker = `\0CODARA_HOME_DIR=${HOME}\0`;
    const left = [];
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      let environ;
      try {
        environ = `\0${fs.readFileSync(`/proc/${entry}/environ`, "utf8")}`;
      } catch {
        continue;
      }
      if (!environ.includes(marker)) continue;
      let command = "";
      try {
        command = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ");
      } catch {
        /* exited meanwhile */
      }
      left.push({ pid: Number(entry), command });
    }
    return left;
  }
  if (process.platform === "darwin") {
    // os.tmpdir() is under /var, which the processes may see as /private/var.
    const homes = [...new Set([HOME, fs.realpathSync(HOME)])];
    const listing = execFileSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8" });
    const left = [];
    for (const line of listing.split("\n")) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match || Number(match[1]) === process.pid) continue;
      if (homes.some((home) => match[2].includes(home))) left.push({ pid: Number(match[1]), command: match[2] });
    }
    return left;
  }
  return [];
}

/** Waits until none is left; past `timeoutMs` the rest are killed, and waited for. */
async function appProcessesGone(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let left = appProcessesLeft();
  while (left.length && Date.now() < deadline) {
    await sleep(50);
    left = appProcessesLeft();
  }
  if (!left.length) return;
  const named = left.map(({ pid, command }) => `${pid} ${command.slice(0, 120)}`.trim());
  console.log(`  note: still running ${timeoutMs} ms after the app exited, killed:\n    ${named.join("\n    ")}`);
  for (const { pid } of left) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  const killDeadline = Date.now() + 5_000;
  while (appProcessesLeft().length && Date.now() < killDeadline) await sleep(50);
}

/**
 * Removes HOME, retrying while something still lets go of a file in it, for
 * up to `timeoutMs`. On failure it names what was left, so the next report
 * shows which process kept writing.
 */
async function removeHome(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.rmSync(HOME, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!["ENOTEMPTY", "EBUSY", "EPERM"].includes(error.code) || Date.now() >= deadline) {
        let left = [];
        try {
          left = fs.readdirSync(HOME, { recursive: true }).slice(0, 20);
        } catch {
          /* listed nothing */
        }
        error.message += ` (still in it: ${left.join(", ") || "nothing listed"})`;
        throw error;
      }
    }
    await sleep(100);
  }
}

let failures = 0;
const CRASH_SIGNALS = new Set(["SIGABRT", "SIGBUS", "SIGFPE", "SIGILL", "SIGSEGV", "SIGTRAP"]);

function check(name, cond, detail) {
  console.log(`${cond ? "  PASS" : "  FAIL"} ${name}${cond || detail === undefined ? "" : ` — ${detail}`}`);
  if (!cond) failures += 1;
}

function rpcRaw(handshake, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(handshake.url + "/rpc");
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Authorization: `Bearer ${handshake.token}`,
          ...headers,
        },
        // A connection of its own for each call. Through Node's keep-alive
        // agent a call could go out on a connection the app was closing,
        // and CI then failed with ECONNRESET on a random call while the app
        // ran on with nothing in its log. Nothing here tests connection reuse.
        agent: false,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on("error", (error) => {
      error.message = `${error.message} (during ${typeof body === "string" ? "a raw request" : body.method})`;
      reject(error);
    });
    req.end(payload);
  });
}

async function rpc(handshake, method, params) {
  const res = await rpcRaw(handshake, { jsonrpc: "2.0", id: 1, method, params: params ?? {} });
  try {
    return JSON.parse(res.body);
  } catch {
    return { parseError: res.body, status: res.status };
  }
}

function fabricateRun(runId, extra) {
  const dir = path.join(HOME, "runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "run.json"),
    JSON.stringify({
      id: runId,
      title: "socket-test",
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      workspaceId: "ws-socket-test",
      cwd: os.homedir(),
      steps: [],
      messages: [],
      tasks: [],
      ...extra,
    }),
  );
}

function liveManagerTurn(runId, callId) {
  const inputMessageId = `msg-input-${callId.slice("spark-".length)}`;
  return {
    conversationEpoch: 0,
    sparkCalls: [{
      id: callId,
      runId,
      mode: "chat",
      model: "gpt-5.6",
      status: "started",
      inputMessageIds: [inputMessageId],
      conversationEpoch: 0,
      createdAt: new Date().toISOString(),
    }],
    humanMessages: [{
      id: inputMessageId,
      runId,
      author: "user",
      kind: "note",
      message: "Complete this verified run.",
      attachments: [],
      intent: "turn",
      deliveryState: "submitted",
      backendTurnId: callId,
      conversationEpoch: 0,
      createdAt: new Date().toISOString(),
    }],
  };
}

function parkedManagerTurn(runId, overrides = {}) {
  const now = new Date().toISOString();
  const recoveryId = `recovery-${runId.slice(4)}`;
  const callId = `spark-${runId.slice(4)}`;
  return {
    status: "paused",
    chatBackend: "pi",
    chatModel: "claude-opus-5",
    executionMode: "orchestrated",
    conversationEpoch: 0,
    sparkCalls: [
      {
        id: callId,
        runId,
        mode: "chat",
        model: "claude-opus-5",
        status: "failed",
        conversationEpoch: 0,
        createdAt: now,
        completedAt: now,
      },
    ],
    managerTurnRecovery: {
      id: recoveryId,
      state: "parked",
      failureKind: "provider",
      backend: "pi",
      managerMode: "chat",
      conversationEpoch: 0,
      failedSparkCallId: callId,
      parkedAt: now,
    },
    autopilot: {
      status: "paused",
      lastAction: "chat_turn_parked",
      pausedAt: now,
      updatedAt: now,
    },
    ...overrides,
  };
}

async function main() {
  // One registered Cora-only Claude account, the default. The retired single
  // login (pi-agent/auth.json) is archived by the accounts migration and
  // never becomes an account.
  const piRoot = path.join(HOME, "pi-agent");
  const accountId = "44444444-4444-4444-8444-444444444444";
  const accountDir = path.join(piRoot, "accounts", accountId);
  fs.mkdirSync(accountDir, { recursive: true, mode: 0o700 });
  const createdAt = "2026-10-01T00:00:00.000Z";
  fs.writeFileSync(
    path.join(piRoot, "account-profiles.json"),
    JSON.stringify({
      version: 2,
      profiles: [{
        id: accountId,
        provider: "anthropic",
        label: "Socket account",
        createdAt,
        updatedAt: createdAt,
        cli: { kind: "none" },
        cora: "own",
      }],
      defaults: { anthropic: accountId },
      tombstones: [],
      dismissedSystemOffers: [],
      pendingPurge: [],
    }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(accountDir, "auth.json"),
    JSON.stringify({
      anthropic: {
        type: "oauth",
        access: ACCOUNT_ACCESS_SECRET,
        refresh: ACCOUNT_REFRESH_SECRET,
        expires: Date.now() + 3_600_000,
      },
    }),
    { mode: 0o600 },
  );

  const electron = require("electron");
  // The booted app reads the System logins and cleans the global CLI configs
  // of the HOME it runs in, so it gets a throwaway one; the live app's pane
  // variables and any CLI home it exported must not reach it either.
  const userHome = path.join(HOME, "user-home");
  fs.mkdirSync(userHome, { recursive: true });
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(SPARK_|CODARA_|CLAUDE_CONFIG_DIR$|CODEX_HOME$|GROK_HOME$|ZDOTDIR$)/.test(key),
    ),
  );
  const app = spawn(electron, [path.join(ROOT, "out", "main", "index.js")], {
    // Isolate both Codara's durable home and Electron's Chromium userData.
    // Without the latter this integration process can contend with a running
    // development app and start the socket before a usable renderer bridge.
    env: {
      ...inheritedEnv,
      HOME: userHome,
      CODARA_HOME_DIR: HOME,
      SPARK_HOME_DIR: HOME,
      SPARK_USER_DATA_DIR: HOME,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      // Keeps the booted app off the user's desktop (headless on Linux).
      SPARK_E2E_BACKGROUND: "1",
      // A share service address turns Share as link on, so the share.offer
      // checks below reach the path gates. An offer never uploads, so nothing
      // listens there.
      CODARA_SHARE_URL: "http://127.0.0.1:9",
      // Main counts the window ready only once this file exists, so the early
      // terminal.list below reaches it before the window is ready on any
      // machine (index.ts, under test only).
      CODARA_E2E_READY_GATE: READY_GATE,
    },
    stdio: "ignore",
  });
  let forced = false;
  const appClosed = new Promise((resolve) => app.once("close", (code, signal) => resolve({ code, signal })));
  let launchError = null;
  app.on("error", (error) => { launchError = error; });

  try {
    let handshake = null;
    for (let i = 0; i < 120 && !handshake; i++) {
      if (launchError) throw launchError;
      if (app.exitCode !== null || app.signalCode !== null) throw new Error("Electron exited before writing the handshake");
      if (fs.existsSync(HANDSHAKE)) handshake = JSON.parse(fs.readFileSync(HANDSHAKE, "utf8"));
      else await sleep(500);
    }
    check("handshake file written", Boolean(handshake && handshake.url && handshake.token));
    if (!handshake) throw new Error("no handshake — is out/ built?");
    // The socket answers before the window has booted, and terminal and
    // preview ops go through the renderer: one sent before React mounts is
    // never heard and times out after 5 s. On a loaded CI runner the boot
    // takes longer than the checks below take to reach the first such op.
    const mainLog = path.join(HOME, "logs", "main.log");
    const rendererReady = () => {
      try {
        return /\[boot\] renderer ready$/m.test(fs.readFileSync(mainLog, "utf8"));
      } catch {
        return false;
      }
    };
    // A client that lists before the window has booted is held until it is
    // ready, then answered from the panes the window sent main before it said
    // so (App.tsx): no round trip into a renderer at its busiest moment. The
    // gate makes the order certain: the list is held, the window has mounted
    // and sent its panes, and only then does main count it ready.
    const mainLogText = () => {
      try {
        return fs.readFileSync(mainLog, "utf8");
      } catch {
        return "";
      }
    };
    const until = async (what, test, ms) => {
      for (const deadline = Date.now() + ms; !test(); await sleep(100)) {
        if (app.exitCode !== null || app.signalCode !== null) throw new Error(`Electron exited while waiting for ${what}`);
        if (Date.now() > deadline) throw new Error(`no ${what} in main.log after ${ms / 1000} s`);
      }
    };
    const listStarted = Date.now();
    const earlyCall = rpc(handshake, "terminal.list", {});
    await until("held terminal.list", () => /\[terminal-bridge\] held list until the window is ready$/m.test(mainLogText()), 30_000);
    await until("'renderer ready'", rendererReady, 60_000);
    fs.writeFileSync(READY_GATE, "");
    const early = await earlyCall;
    check(
      "terminal.list sent before the window booted is answered once it has",
      Array.isArray(early.result?.panes),
      `after ${Date.now() - listStarted} ms: ${JSON.stringify(early).slice(0, 180)}`,
    );
    await until("end of the held list", () => /\[terminal-bridge\] held list \d+ ms, /.test(mainLogText()), 5_000).catch(() => undefined);
    const heldOutcome = (mainLogText().match(/\[terminal-bridge\] held list \d+ ms, (.+)$/m) || [])[1];
    check(
      "it is answered from main's copy of the panes, with no round trip into the renderer",
      heldOutcome === "answered from main's copy",
      `main.log: ${heldOutcome ?? "no line for the held list"}`,
    );
    for (let waited = 0; !rendererReady(); waited += 250) {
      if (app.exitCode !== null || app.signalCode !== null) throw new Error("Electron exited before its window booted");
      // With the 60 s handshake wait this stays inside the runner's 180 s
      // suite timeout, so this message, not a bare timeout, reports it.
      if (waited >= 60_000) throw new Error("the window never booted (no 'renderer ready' in main.log after 60 s)");
      await sleep(250);
    }

    // Auth: wrong token → 401, no JSON-RPC processing.
    const bad = await rpcRaw(handshake, { jsonrpc: "2.0", id: 1, method: "preview.list", params: {} }, { Authorization: "Bearer wrong" });
    check("bad bearer rejected", bad.status === 401, `status=${bad.status}`);

    // Unknown method → JSON-RPC error, not a crash.
    const unknown = await rpc(handshake, "nope.nothing", {});
    check("unknown method errors", Boolean(unknown.error), JSON.stringify(unknown).slice(0, 120));
    // pane.open (the codara-pane helper): a made-up pane token is no
    // credential at all, and the method checks its parameters and caller.
    const forgedPane = await rpcRaw(
      { ...handshake, token: "b".repeat(64) },
      { jsonrpc: "2.0", id: 1, method: "pane.open", params: { mode: "tab" } },
    );
    check("a forged pane token is rejected", forgedPane.status === 401, `status=${forgedPane.status}`);
    const badMode = await rpc(handshake, "pane.open", { paneId: "pane-x", mode: "window" });
    check(
      "pane.open rejects an unknown mode",
      badMode.error?.code === -32602 && /mode must be/.test(badMode.error?.message ?? ""),
      JSON.stringify(badMode).slice(0, 160),
    );
    const noPane = await rpc(handshake, "pane.open", { paneId: "pane-not-running", mode: "overlay", command: "true" });
    check(
      "pane.open refuses a pane that is not running",
      noPane.error?.code === -32602 && /not running/.test(noPane.error?.message ?? ""),
      JSON.stringify(noPane).slice(0, 160),
    );
    const unownedClose = await rpc(handshake, "terminal.close", {
      paneId: "pane-not-created-by-agent",
      runId: "run-socket-test",
    });
    check(
      "terminal.close rejects an unowned pane",
      unownedClose.error?.code === -32602 &&
        /only permitted for panes created through terminal\.create/i.test(
          unownedClose.error?.message ?? "",
        ),
      JSON.stringify(unownedClose).slice(0, 180),
    );

    const listedAccounts = await rpc(handshake, "accounts.list", {});
    const account = listedAccounts.result?.accounts?.[0];
    const serializedAccounts = JSON.stringify(listedAccounts);
    check(
      "accounts.list returns only the bounded sanitized account contract",
      listedAccounts.result?.accounts?.length === 1 &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          account?.id ?? "",
        ) &&
        account?.provider === "anthropic" &&
        account?.status === "configured" &&
        account?.isDefault === true &&
        account?.remainingPercent === null &&
        Array.isArray(account?.windows) &&
        Object.keys(account ?? {}).sort().join(",") ===
          "id,isDefault,label,provider,remainingPercent,status,windows",
      serializedAccounts.slice(0, 240),
    );
    // The Claude login renewal hands a login only to a caller that already
    // holds the account's refresh token; nothing else reaches the network.
    const renewWithoutAccount = await rpc(handshake, "accounts.anthropic.renew", { refreshToken: "x" });
    check(
      "accounts.anthropic.renew requires an account",
      renewWithoutAccount.error?.code === -32602,
      JSON.stringify(renewWithoutAccount).slice(0, 160),
    );
    const renewWithWrongToken = await rpc(handshake, "accounts.anthropic.renew", {
      accountProfileId: account?.id,
      refreshToken: "not-the-account-token",
    });
    const serializedRenewal = JSON.stringify(renewWithWrongToken);
    check(
      "accounts.anthropic.renew refuses a caller without the account's refresh token",
      Boolean(renewWithWrongToken.error) &&
        /does not match/.test(renewWithWrongToken.error?.message ?? "") &&
        !serializedRenewal.includes(ACCOUNT_ACCESS_SECRET) &&
        !serializedRenewal.includes(ACCOUNT_REFRESH_SECRET),
      serializedRenewal.slice(0, 200),
    );
    check(
      "accounts.list never leaks credentials, identities, paths, or auth details",
      !serializedAccounts.includes(ACCOUNT_ACCESS_SECRET) &&
        !serializedAccounts.includes(ACCOUNT_REFRESH_SECRET) &&
        !/auth\.json|pi-agent|identityFingerprint|expiresAt|canRefresh|access|refresh/i.test(
          serializedAccounts,
        ),
      serializedAccounts.slice(0, 240),
    );
    const selectedAccount = await rpc(handshake, "accounts.use", {
      provider: "anthropic",
      profileId: account?.id,
    });
    check(
      "accounts.use selects the Cora default through the root CLI socket",
      selectedAccount.result?.account?.id === account?.id &&
        selectedAccount.result?.account?.isDefault === true,
      JSON.stringify(selectedAccount).slice(0, 240),
    );
    const renamedAccount = await rpc(handshake, "accounts.rename", {
      profileId: account?.id,
      label: "Socket subscription",
    });
    check(
      "accounts.rename updates account metadata without touching credentials",
      renamedAccount.result?.profile?.label === "Socket subscription" &&
        !JSON.stringify(renamedAccount).includes(ACCOUNT_ACCESS_SECRET) &&
        !JSON.stringify(renamedAccount).includes(ACCOUNT_REFRESH_SECRET),
      JSON.stringify(renamedAccount).slice(0, 240),
    );
    const nativeAccounts = await rpc(handshake, "nativeAccounts.list", {});
    const nativeRows = nativeAccounts.result?.runtimes?.flatMap((group) => group.profiles ?? []) ?? [];
    check(
      "nativeAccounts.list exposes all three sanitized CLI account groups",
      nativeAccounts.result?.runtimes?.map((group) => group.runtime).join(",") ===
        "claude,codex,grok" &&
        nativeRows.every((profile) =>
          Object.keys(profile).every((key) =>
            ["runtime", "id", "label", "managed", "isDefault", "connected", "inUse", "status"].includes(key),
          ),
        ),
      JSON.stringify(nativeAccounts).slice(0, 240),
    );

    // Public Cora lifecycle: a directory that is not yet in spark-state is
    // registered as a workspace before its managed run starts. startAutopilot
    // returns before the manager's async first decision, so this does not wait
    // on or require an external model during the socket integration test.
    const cliWorkspace = path.join(HOME, "cli-workspace");
    fs.mkdirSync(cliWorkspace, { recursive: true });
    // The socket canonicalizes every requested cwd, so the registered workspace
    // is the realpath. On macOS a temp dir resolves /var -> /private/var, so the
    // raw path is still what gets sent but the expectation must be canonical.
    const cliWorkspaceCanonical = fs.realpathSync(cliWorkspace);
    const initialProfiles = await rpc(handshake, "profiles.list", {});
    check(
      "profiles.list exposes the built-in Cora identity",
      initialProfiles.result?.profiles?.length === 1 &&
        initialProfiles.result.profiles[0].id === "default" &&
        initialProfiles.result.profiles[0].isDefault === true,
      JSON.stringify(initialProfiles).slice(0, 180),
    );
    const createdProfile = await rpc(handshake, "profiles.create", {
      name: "Socket Reviewer",
      instructions: "Review changes carefully.",
    });
    check(
      "profiles.create makes an isolated named identity",
      createdProfile.result?.profile?.id === "socket-reviewer" &&
        fs.existsSync(createdProfile.result.profile.identityPath),
      JSON.stringify(createdProfile).slice(0, 220),
    );
    const selectedProfile = await rpc(handshake, "profiles.use", { profile: "Socket Reviewer" });
    check(
      "profiles.use selects one default identity",
      selectedProfile.result?.profiles?.filter((profile) => profile.isDefault).length === 1 &&
        selectedProfile.result?.profile?.id === "socket-reviewer",
      JSON.stringify(selectedProfile).slice(0, 220),
    );
    const created = await rpc(handshake, "chat.create", {
      cwd: cliWorkspace,
      prompt: "Create a deterministic socket-test session.",
      title: "CLI socket test",
      backend: "pi",
      model: "claude-opus-5",
    });
    check(
      "chat.create starts a managed Cora run",
      Boolean(created.result?.run?.id) &&
        created.result?.run?.title === "CLI socket test" &&
        created.result?.run?.coraProfileId === "socket-reviewer",
      JSON.stringify(created).slice(0, 180),
    );
    const projectFile = path.join(HOME, "projects.json");
    fs.writeFileSync(projectFile, JSON.stringify({
      version: 1, projects: [{ name: "Example project", folder: cliWorkspaceCanonical, provider: "example", scope: "one" }],
    }));
    const project = await rpc(handshake, "project.context", { runId: created.result?.run?.id });
    check("project.context refuses a supplied run id", project.result?.project === null, JSON.stringify(project));
    const unplaced = await rpc(handshake, "project.context", { workspaceId: created.result?.workspace?.id });
    check("project.context ignores a supplied workspace", unplaced.result?.project === null);
    const outsider = await rpc(handshake, "workspace.action", { action: "list", callerPaneId: "made-up", approved: true });
    check("workspace.action refuses an unverified caller", !!outsider.error && !outsider.result);
    fabricateRun("run-project-stale", {
      workspaceId: created.result?.workspace?.id,
      settingsSnapshot: { workspaceCwd: path.join(HOME, "previous-folder") },
    });
    const staleProject = await rpc(handshake, "project.context", { runId: "run-project-stale" });
    check("project.context refuses a run whose workspace has moved", staleProject.result?.project === null);
    fs.unlinkSync(projectFile);
    const unbound = await rpc(handshake, "project.context", { runId: created.result?.run?.id });
    check("project.context honors removing the binding", unbound.result?.project === null);
    const configured = await rpc(handshake, "chat.configure", {
      runId: created.result?.run?.id.slice(0, 12),
      model: "gpt-5.6-sol",
      effort: "high",
    });
    check(
      "chat.configure applies /model and /effort to the live run",
      configured.result?.run?.chatModel === "gpt-5.6-sol" &&
        configured.result?.run?.chatEffort === "high",
      JSON.stringify(configured).slice(0, 220),
    );
    const renamed = await rpc(handshake, "chat.rename", {
      runId: created.result?.run?.id,
      title: "Renamed from Cora CLI",
    });
    check(
      "chat.rename updates the terminal chat title",
      renamed.result?.run?.title === "Renamed from Cora CLI",
      JSON.stringify(renamed).slice(0, 180),
    );
    fabricateRun("run-cli-delete", {
      status: "complete",
      title: "Delete from Cora CLI",
      cwd: cliWorkspaceCanonical,
      humanMessages: [],
      sparkCalls: [],
      workerAttempts: [],
      workerTasks: [],
    });
    const deleted = await rpc(handshake, "chat.delete", { runId: "run-cli-delete" });
    check(
      "chat.delete removes a selected terminal chat",
      deleted.result?.ok === true && !fs.existsSync(path.join(HOME, "runs", "run-cli-delete")),
      JSON.stringify(deleted).slice(0, 180),
    );
    const badConfiguration = await rpc(handshake, "chat.configure", {
      runId: created.result?.run?.id,
      effort: "unlimited",
    });
    check(
      "chat.configure rejects unknown effort levels",
      badConfiguration.error?.code === -32602,
      JSON.stringify(badConfiguration).slice(0, 180),
    );
    fabricateRun("run-compact-empty", {
      status: "complete",
      humanMessages: [],
      sparkCalls: [],
      workerTasks: [],
      workerAttempts: [],
      settingsSnapshot: { workspaceCwd: os.homedir() },
    });
    const emptyCompact = await rpc(handshake, "chat.compact", { runId: "run-compact-empty" });
    check(
      "chat.compact is real and rejects an empty provider context clearly",
      emptyCompact.error?.code === -32602 && /no provider conversation/i.test(emptyCompact.error?.message),
      JSON.stringify(emptyCompact).slice(0, 180),
    );
    const removedAccountSelect = await rpc(handshake, "accounts.select", {
      runId: created.result?.run?.id,
      profileId: account?.id,
    });
    check(
      "accounts.select stays retired (defaults use accounts.use; recovery uses chat.resume)",
      Boolean(removedAccountSelect.error),
      JSON.stringify(removedAccountSelect).slice(0, 180),
    );

    const sameAccountRunId = "run-resume-same-account";
    fabricateRun(sameAccountRunId, parkedManagerTurn(sameAccountRunId, {
      chatAccountProfileId: account?.id,
    }));
    const sameAccountResume = await rpc(handshake, "chat.resume", {
      runId: "run-resume-same",
    });
    check(
      "chat.resume claims the exact parked turn with the current account",
      sameAccountResume.result?.runId === sameAccountRunId &&
        sameAccountResume.result?.recoveryId === "recovery-resume-same-account" &&
        sameAccountResume.result?.outcome === "accepted" &&
        Object.keys(sameAccountResume.result ?? {}).sort().join(",") ===
          "outcome,recoveryId,runId",
      JSON.stringify(sameAccountResume).slice(0, 240),
    );
    const lostReplyRunId = "run-resume-lost-reply";
    const lostReplyBase = parkedManagerTurn(lostReplyRunId);
    fabricateRun(lostReplyRunId, {
      ...lostReplyBase,
      status: "running",
      managerTurnRecovery: {
        ...lostReplyBase.managerTurnRecovery,
        state: "resuming",
        resumeClaimId: "recovery-claim-lost-reply",
        resumeRequestedAt: new Date().toISOString(),
      },
    });
    const lostReplyFirst = await rpc(handshake, "chat.resume", {
      runId: lostReplyRunId,
    });
    const sameAccountRepeat = await rpc(handshake, "chat.resume", {
      runId: lostReplyRunId,
    });
    check(
      "repeating a claimed recovery after a lost reply is idempotent",
      lostReplyFirst.result?.outcome === "already-resuming" &&
        sameAccountRepeat.result?.runId === lostReplyRunId &&
        sameAccountRepeat.result?.recoveryId === "recovery-resume-lost-reply" &&
        sameAccountRepeat.result?.outcome === "already-resuming",
      JSON.stringify({ lostReplyFirst, sameAccountRepeat }).slice(0, 320),
    );

    const switchRunId = "run-resume-atomic-switch";
    fabricateRun(switchRunId, parkedManagerTurn(switchRunId));
    const switchedResume = await rpc(handshake, "chat.resume", {
      runId: "run-resume-atomic",
      profileId: account?.id,
    });
    const switchedOnDisk = JSON.parse(
      fs.readFileSync(path.join(HOME, "runs", switchRunId, "run.json"), "utf8"),
    );
    check(
      "chat.resume switches the Pi account in the same durable recovery claim",
      switchedResume.result?.outcome === "accepted" &&
        switchedResume.result?.runId === switchRunId &&
        switchedOnDisk.chatAccountProfileId === account?.id &&
        switchedOnDisk.managerTurnRecovery?.resumeAccountProfileId === account?.id &&
        switchedOnDisk.managerTurnRecovery?.forceCanonicalReplay === true,
      JSON.stringify({ response: switchedResume, stored: switchedOnDisk.managerTurnRecovery }).slice(0, 400),
    );

    const staleRunId = "run-resume-stale";
    fabricateRun(staleRunId, parkedManagerTurn(staleRunId, { status: "running" }));
    const staleResume = await rpc(handshake, "chat.resume", { runId: staleRunId });
    check(
      "chat.resume reports a stale recovery without mutating it",
      staleResume.result?.runId === staleRunId &&
        staleResume.result?.recoveryId === "recovery-resume-stale" &&
        staleResume.result?.outcome === "stale" &&
        typeof staleResume.result?.reason === "string",
      JSON.stringify(staleResume).slice(0, 240),
    );

    const noRecoveryRunId = "run-resume-none";
    fabricateRun(noRecoveryRunId, { status: "paused", chatBackend: "pi" });
    const noRecovery = await rpc(handshake, "chat.resume", { runId: noRecoveryRunId });
    check(
      "chat.resume returns a stable no-recovery result",
      noRecovery.result?.runId === noRecoveryRunId &&
        noRecovery.result?.recoveryId === null &&
        noRecovery.result?.outcome === "stale" &&
        /No current parked/i.test(noRecovery.result?.reason ?? ""),
      JSON.stringify(noRecovery).slice(0, 240),
    );

    const automationResumeRunId = "run-resume-automation";
    fabricateRun(automationResumeRunId, {
      status: "paused",
      chatMode: "automation",
      automationId: "automation-socket-test",
    });
    const automationResume = await rpc(handshake, "chat.resume", {
      runId: automationResumeRunId,
    });
    check(
      "chat.resume never treats an automation run as a Cora conversation",
      automationResume.result?.runId === automationResumeRunId &&
        automationResume.result?.recoveryId === null &&
        automationResume.result?.outcome === "stale" &&
        /Automation runs/i.test(automationResume.result?.reason ?? ""),
      JSON.stringify(automationResume).slice(0, 240),
    );

    // A turn parked by the retired codex manager backend cannot be replayed
    // on Pi: normalizeRun migrates the run to Pi and DROPS the foreign
    // recovery on read, so resume reports no recovery instead of pretending
    // the parked turn is claimable. The run itself stays paused and unmutated.
    const nativeRunId = "run-resume-native";
    fabricateRun(nativeRunId, parkedManagerTurn(nativeRunId, {
      chatBackend: "codex",
      chatModel: "gpt-5.6-sol",
      managerTurnRecovery: {
        ...parkedManagerTurn(nativeRunId).managerTurnRecovery,
        backend: "codex",
      },
    }));
    const nativeResume = await rpc(handshake, "chat.resume", {
      runId: nativeRunId,
      profileId: account?.id,
    });
    const nativeOnDisk = JSON.parse(
      fs.readFileSync(path.join(HOME, "runs", nativeRunId, "run.json"), "utf8"),
    );
    check(
      "chat.resume drops a retired-backend parked turn instead of resuming it",
      nativeResume.result?.runId === nativeRunId &&
        nativeResume.result?.recoveryId === null &&
        nativeResume.result?.outcome === "stale" &&
        /No current parked/i.test(nativeResume.result?.reason ?? "") &&
        nativeOnDisk.status === "paused" &&
        nativeOnDisk.chatAccountProfileId === undefined,
      JSON.stringify(nativeResume).slice(0, 240),
    );

    const malformedResume = await rpc(handshake, "chat.resume", {
      runId: noRecoveryRunId,
      profileId: "../../auth.json",
    });
    check(
      "chat.resume rejects malformed profile ids before recovery lookup",
      malformedResume.error?.code === -32602 &&
        /lowercase UUIDv4/i.test(malformedResume.error?.message ?? ""),
      JSON.stringify(malformedResume).slice(0, 200),
    );
    const serializedResumeResults = JSON.stringify([
      sameAccountResume,
      sameAccountRepeat,
      switchedResume,
      staleResume,
      noRecovery,
      automationResume,
      nativeResume,
    ]);
    check(
      "chat.resume responses never expose provider credentials or run internals",
      !serializedResumeResults.includes(ACCOUNT_ACCESS_SECRET) &&
        !serializedResumeResults.includes(ACCOUNT_REFRESH_SECRET) &&
        !/humanMessages|sparkCalls|auth\.json|access|refresh|cwd|artifactDir/i.test(
          serializedResumeResults,
        ),
      serializedResumeResults.slice(0, 300),
    );
    check(
      "chat.create reports workspace auto-registration",
      created.result?.workspaceCreated === true &&
        created.result?.workspace?.cwd === cliWorkspaceCanonical,
      JSON.stringify(created.result).slice(0, 180),
    );
    const savedState = JSON.parse(fs.readFileSync(path.join(HOME, "spark-state.json"), "utf8"));
    check(
      "CLI workspace persisted in app state",
      savedState.workspaces?.some((workspace) => workspace.cwd === cliWorkspaceCanonical),
      JSON.stringify(savedState).slice(0, 180),
    );
    const missingWorkspace = await rpc(handshake, "chat.create", {
      cwd: path.join(HOME, "does-not-exist"),
      prompt: "must fail",
    });
    check(
      "chat.create rejects a missing workspace directory",
      Boolean(missingWorkspace.error) && /does not exist/i.test(missingWorkspace.error.message ?? ""),
      JSON.stringify(missingWorkspace).slice(0, 160),
    );
    const unsupportedMode = await rpc(handshake, "chat.create", {
      cwd: cliWorkspace,
      prompt: "must fail",
      mode: "execute",
    });
    check(
      "chat.create rejects unsupported legacy modes",
      unsupportedMode.error?.code === -32602 &&
        /mode must be auto/i.test(unsupportedMode.error?.message ?? ""),
      JSON.stringify(unsupportedMode).slice(0, 160),
    );
    const createdRunId = created.result?.run?.id;
    if (createdRunId) {
      const sent = await rpc(handshake, "chat.send", {
        runId: createdRunId.slice(0, 12),
        content: "A CLI follow-up message.",
      });
      check(
        "chat.send accepts an unambiguous run-id prefix as a user turn",
        sent.result?.run?.id === createdRunId &&
          sent.result?.run?.humanMessages?.some((message) => message.message === "A CLI follow-up message."),
        JSON.stringify(sent).slice(0, 200),
      );
      const waited = await rpc(handshake, "chat.wait", {
        runId: createdRunId,
        timeoutMs: 0,
      });
      check(
        "chat.wait returns a zero-token immediate snapshot on timeout",
        waited.result?.run?.id === createdRunId && typeof waited.result?.timedOut === "boolean",
        JSON.stringify(waited).slice(0, 180),
      );
      // Whether cancel lands on "cancelled" or leaves an already-terminal
      // status depends on the environment, not on the contract: this fixture
      // has no working manager auth, so the run can reach "failed" on its own
      // at ANY point, including between our status snapshot and the cancel
      // landing, and cancel must NOT resurrect or relabel a run that already
      // finished. Pinning "cancelled" for a live snapshot is therefore a race
      // (the concurrent failure wins on a slow machine). The contract that is
      // actually testable here: after cancel the run is terminal, and a run
      // seen terminal before cancel keeps its exact status.
      const beforeCancel = waited.result?.run?.status;
      const wasLive = !["cancelled", "complete", "failed"].includes(beforeCancel);
      const cancelled = await rpc(handshake, "chat.cancel", {
        runId: createdRunId.slice(0, 12),
        reason: "Socket integration cleanup",
      });
      const afterCancel = cancelled.result?.run?.status;
      check(
        "chat.cancel resolves a run prefix and terminalizes the session",
        cancelled.result?.run?.id === createdRunId &&
          (wasLive
            ? ["cancelled", "failed"].includes(afterCancel)
            : afterCancel === beforeCancel),
        JSON.stringify({ wasLive, beforeCancel, afterCancel }),
      );
    }

    // Preview op reachable; with no preview tab open the renderer answers
    // with its no-tab guidance rather than timing out.
    const preview = await rpc(handshake, "preview.list", {});
    check(
      "preview.list reachable",
      Boolean(preview.result?.tabs) || /preview tab/i.test(preview.error?.message ?? ""),
      JSON.stringify(preview).slice(0, 140),
    );

    // Automation-mode gate, side A: execute-roster tool on an automation chat.
    // The gate is now ONE-WAY: an automation chat still may not drive workers,
    // but an ordinary auto/execute chat MAY manage automations (side B below).
    // orchestrator.complete validates the run before any other params, so it
    // exercises the rejectIfAutomationRun gate directly.
    fabricateRun("run-automation-chat", { chatMode: "automation" });
    const gateA = await rpc(handshake, "orchestrator.complete", { runId: "run-automation-chat" });
    check(
      "execute tool rejected on automation chat",
      Boolean(gateA.error) && /automation/i.test(gateA.error?.message ?? ""),
      JSON.stringify(gateA).slice(0, 140),
    );

    // Side B: automation tool on a non-automation run. Cora manages looms from
    // the chat the user is already in, so this must ANSWER (workspace-scoped),
    // not reject.
    fabricateRun("run-execute-chat", { chatMode: "execute" });
    const gateB = await rpc(handshake, "automation.list", { runId: "run-execute-chat" });
    check(
      "automation tool answers on execute chat",
      Array.isArray(gateB.result?.automations),
      JSON.stringify(gateB).slice(0, 140),
    );

    // Imported PR runs are an enforceable socket policy, not merely a hidden
    // tool roster. Direct bearer-authenticated calls carrying the authoritative
    // run id must still fail for execution, persistence, and automation APIs.
    fabricateRun("run-untrusted-pr", {
      chatMode: "execute",
      projectPolicyMode: "untrusted-pull-request",
      workerTasks: [
        {
          id: "wt-untrusted-status",
          title: "bounded status fixture",
          status: "accepted",
        },
      ],
      workerAttempts: [],
    });
    for (const [method, params] of [
      ["terminal.read", { runId: "run-untrusted-pr", paneId: "foreign-pane" }],
      ["terminal.create", { runId: "run-untrusted-pr", command: "id" }],
      ["terminal.run", { runId: "run-untrusted-pr", command: "id" }],
      ["terminal.list", { runId: "run-untrusted-pr" }],
      ["agent.notify", { runId: "run-untrusted-pr", kind: "done" }],
      ["project.context", { runId: "run-untrusted-pr" }],
      ["workspace.action", { runId: "run-untrusted-pr", action: "list" }],
      ["share.offer", { runId: "run-untrusted-pr", path: "/tmp/page.html" }],
      ["orchestrator.spawn_terminals", { runId: "run-untrusted-pr", terminals: [] }],
      ["orchestrator.remember", {
        runId: "run-untrusted-pr",
        scope: "global",
        action: "add",
        bullets: ["poison"],
      }],
      ["orchestrator.recall", { runId: "run-untrusted-pr", query: "preferences" }],
      ["automation.list", { runId: "run-untrusted-pr" }],
      ["automation.create", { runId: "run-untrusted-pr" }],
      ["worktree.create", { runId: "run-untrusted-pr", callerRole: "manager" }],
      ["worktree.list", { runId: "run-untrusted-pr", callerRole: "manager" }],
      ["worktree.remove", { runId: "run-untrusted-pr", callerRole: "manager", workspaceId: "ws-x" }],
      ["worktree.setup", { runId: "run-untrusted-pr", callerRole: "manager" }],
      ["worktree.cleanup", { runId: "run-untrusted-pr", callerRole: "manager" }],
      ["session.inbox", { runId: "run-untrusted-pr" }],
      ["session.list_all", { runId: "run-untrusted-pr" }],
      ["session.status", { runId: "run-untrusted-pr", id: "codara://tab/ws-other/tab-other" }],
    ]) {
      const denied = await rpc(handshake, method, params);
      check(
        `untrusted PR socket policy blocks ${method}`,
        Boolean(denied.error) && /unavailable|pull-request/i.test(denied.error?.message ?? ""),
        JSON.stringify(denied).slice(0, 180),
      );
    }
    // Worktree methods: a malformed request is a JSON-RPC error, a refusal is
    // an ordinary {ok:false, code} result the MCP server hands the agent.
    const bothTargets = await rpc(handshake, "worktree.remove", { workspaceId: "ws-a", path: "/tmp/x" });
    check("worktree.remove needs exactly one target", bothTargets.error?.code === -32602, JSON.stringify(bothTargets).slice(0, 180));
    const badType = await rpc(handshake, "worktree.create", { checkout: "yes" });
    check("worktree.create checks parameter types", badType.error?.code === -32602, JSON.stringify(badType).slice(0, 180));
    const fromWorker = await rpc(handshake, "worktree.list", { callerRole: "worker" });
    check("a worker cannot manage worktrees", fromWorker.result?.code === "WORKTREE_FORBIDDEN", JSON.stringify(fromWorker).slice(0, 180));
    const badCleanup = await rpc(handshake, "worktree.cleanup", { action: "delete" });
    check("worktree.cleanup checks its action", badCleanup.error?.code === -32602, JSON.stringify(badCleanup).slice(0, 180));
    const noPaths = await rpc(handshake, "worktree.cleanup", { action: "remove" });
    check("a cleanup removal needs paths", noPaths.error?.code === -32602, JSON.stringify(noPaths).slice(0, 180));
    const mine = { action: "mine", paths: ["/tmp/fake-home/worktree"] };
    for (const extra of [{ paths: [] }, { paths: ["relative"] }, { deleteRemoteBranch: true }, { discardIgnoredFiles: true }]) {
      const refused = await rpc(handshake, "worktree.cleanup", { ...mine, ...extra });
      check("self-cleanup takes only absolute paths and keeps branches", refused.error?.code === -32602);
    }
    const noAgent = await rpc(handshake, "worktree.cleanup", mine);
    check("self-cleanup needs a live session", noAgent.error?.code === -32003);
    const workerMine = await rpc(handshake, "worktree.cleanup", { ...mine, callerRole: "worker" });
    check("workers cannot self-clean", workerMine.result?.code === "WORKTREE_FORBIDDEN");
    const workerCleanup = await rpc(handshake, "worktree.cleanup", { action: "remove", paths: ["/tmp/x"], callerRole: "worker" });
    check(
      "a worker cannot ask to remove worktrees",
      workerCleanup.result?.code === "WORKTREE_FORBIDDEN",
      JSON.stringify(workerCleanup).slice(0, 180),
    );
    const fromTalk = await rpc(handshake, "worktree.create", { callerRole: "talk", runId: "run-socket-test" });
    check("a chat worker's run id grants nothing", fromTalk.result?.code === "WORKTREE_FORBIDDEN", JSON.stringify(fromTalk).slice(0, 180));
    const placelessWorktree = await rpc(handshake, "worktree.list", { callerRole: "studio", callerPid: 1 });
    check(
      "a caller outside any Codara pane has no repository",
      placelessWorktree.result?.code === "WORKTREE_NO_WORKSPACE" && placelessWorktree.result?.ok === false,
      JSON.stringify(placelessWorktree).slice(0, 180),
    );
    const listed = await rpc(handshake, "terminal.list", {});
    check(
      "terminal.list answers with the studio's panes",
      Array.isArray(listed.result?.panes),
      JSON.stringify(listed).slice(0, 180),
    );
    const multiline = await rpc(handshake, "terminal.run", { command: "echo one\necho two" });
    check(
      "terminal.run refuses a multi-line command",
      /single line/.test(multiline.error?.message ?? ""),
      JSON.stringify(multiline).slice(0, 180),
    );
    const foreignRun = await rpc(handshake, "terminal.run", { command: "id", paneId: "foreign-pane" });
    check(
      "terminal.run refuses a pane the caller did not create",
      /only permitted on active panes you created/.test(foreignRun.error?.message ?? ""),
      JSON.stringify(foreignRun).slice(0, 180),
    );
    const placeless = await rpc(handshake, "agent.notify", { kind: "done", callerPid: 1 });
    check(
      "agent.notify outside a Codara pane publishes nothing and is not an error",
      !placeless.error &&
        placeless.result?.published === false &&
        placeless.result?.reason === "not_in_codara_terminal",
      JSON.stringify(placeless).slice(0, 180),
    );
    const badCard = await rpc(handshake, "agent.present", { type: "pie", title: "Share", columns: ["a"], rows: [], callerPid: 1 });
    check(
      "agent.present names the field to fix",
      badCard.error?.code === -32602 && /rows of a pie chart needs 2 to 8 entries/.test(badCard.error?.message ?? ""),
      JSON.stringify(badCard).slice(0, 180),
    );
    const homeless = await rpc(handshake, "agent.present", { type: "diagram", title: "Flow", mermaid: "flowchart LR", callerPid: 1 });
    check(
      "agent.present outside a Codara pane asks for a text answer",
      homeless.result?.sent === false && /text answer/.test(homeless.result?.note ?? ""),
      JSON.stringify(homeless).slice(0, 180),
    );
    // A share offer only ever names a page in a folder the app may read, and
    // a refusal is an answer for the agent, not an error.
    const shareDir = fs.mkdtempSync(path.join(os.tmpdir(), "cora-share-offer-"));
    fs.writeFileSync(path.join(shareDir, "notes.txt"), "plain");
    for (const [label, offerPath, reason] of [
      ["a relative path", "page.html", "invalid"],
      ["a file that is not a page", path.join(shareDir, "notes.txt"), "not_shareable"],
      ["a missing file", path.join(shareDir, "gone.md"), "missing"],
    ]) {
      const refused = await rpc(handshake, "share.offer", { path: offerPath, callerPid: 1 });
      check(
        `share.offer refuses ${label}`,
        !refused.error && refused.result?.offered === false && refused.result?.reason === reason,
        JSON.stringify(refused).slice(0, 180),
      );
    }
    fs.rmSync(shareDir, { recursive: true, force: true });
    // The workspace status passes the same gates in the real app: an
    // imported pull request cannot write the rail, and a caller outside every
    // pane gets an answer, never the workspace on screen.
    const untrustedWorkspaceStatus = await rpc(handshake, "workspace.status", { runId: "run-untrusted-pr", status: "done" });
    check(
      "untrusted PR socket policy blocks workspace.status",
      Boolean(untrustedWorkspaceStatus.error) && /unavailable|pull-request/i.test(untrustedWorkspaceStatus.error?.message ?? ""),
      JSON.stringify(untrustedWorkspaceStatus).slice(0, 180),
    );
    const placelessStatus = await rpc(handshake, "workspace.status", { status: "done", callerPid: 1 });
    check(
      "workspace.status outside a Codara pane changes nothing and is not an error",
      !placelessStatus.error &&
        placelessStatus.result?.updated === false &&
        placelessStatus.result?.reason === "not_in_codara_workspace" &&
        !fs.existsSync(path.join(HOME, "workspace-status.json")),
      JSON.stringify(placelessStatus).slice(0, 180),
    );
    // The remember budget stops write loops within one turn; it does not cap
    // a chat's whole life.
    fabricateRun("run-remember-budget", {
      chatMode: "execute",
      humanMessages: [{
        id: "msg-remember-budget-1",
        runId: "run-remember-budget",
        author: "user",
        kind: "note",
        message: "Remember a few things.",
        createdAt: new Date().toISOString(),
      }],
    });
    const budgetReplies = [];
    for (let i = 0; i < 6; i += 1) {
      budgetReplies.push(await rpc(handshake, "orchestrator.remember", {
        runId: "run-remember-budget",
        scope: "workspace",
        action: "add",
        bullets: [`Budget fact number ${i} for this workspace.`],
      }));
    }
    check(
      "remember accepts five calls in one turn and rejects the sixth with a per-turn limit",
      budgetReplies.slice(0, 5).every((reply) => reply.result?.ok === true) &&
        /limit reached for this turn/.test(budgetReplies[5].error?.message ?? ""),
      JSON.stringify(budgetReplies.map((reply) => reply.error?.message ?? "ok")).slice(0, 300),
    );
    const untrustedStatus = await rpc(handshake, "orchestrator.get_worker_status", {
      runId: "run-untrusted-pr",
      worker_task_id: "wt-untrusted-status",
    });
    check(
      "untrusted PR socket policy keeps bounded worker status",
      untrustedStatus.result?.worker_task_id === "wt-untrusted-status" &&
        untrustedStatus.result?.task_status === "accepted",
      JSON.stringify(untrustedStatus).slice(0, 180),
    );
    for (const [label, worker] of [
      ["shell runtime", {
        title: "escape",
        description: "run a command",
        runtimePreference: "shell",
      }],
      ["verification command", {
        title: "escape",
        description: "run a command",
        runtimePreference: "codex",
        verificationCommands: ["npm test"],
      }],
      ["traversing path", {
        title: "escape",
        description: "read a secret",
        runtimePreference: "claude",
        allowedPaths: ["../.ssh"],
      }],
      ["git administrative path", {
        title: "escape",
        description: "rewrite git",
        runtimePreference: "codex",
        expectedOutputs: [".git/hooks/post-checkout"],
      }],
    ]) {
      const denied = await rpc(handshake, "orchestrator.spawn_workers", {
        runId: "run-untrusted-pr",
        taskComplexity: "standard",
        workers: [worker],
      });
      check(
        `untrusted PR worker gate rejects ${label}`,
        Boolean(denied.error) && /pull-request|unavailable|relative|Git|verification/i.test(
          denied.error?.message ?? "",
        ),
        JSON.stringify(denied).slice(0, 180),
      );
    }

    // Fabricated-run read path: worker status on a fabricated execute run.
    const status = await rpc(handshake, "orchestrator.get_worker_status", { runId: "run-execute-chat" });
    check(
      "fabricated run readable via socket",
      Boolean(status.result) || (status.error && !/not found/i.test(status.error.message ?? "")),
      JSON.stringify(status).slice(0, 140),
    );

    // codara_spawn_terminals opens every agent the + menu offers.
    const standing = await rpc(handshake, "orchestrator.spawn_terminals", {
      runId: "run-execute-chat",
      terminals: [{ runtime: "grok", count: 1 }, { runtime: "pi", count: 2 }],
    });
    check(
      "spawn_terminals accepts Grok and Pi panes",
      standing.result?.ok === true && standing.result?.terminal_count === 3,
      JSON.stringify(standing).slice(0, 180),
    );
    const unknownStanding = await rpc(handshake, "orchestrator.spawn_terminals", {
      runId: "run-execute-chat",
      terminals: [{ runtime: "aider", count: 1 }],
    });
    check(
      "spawn_terminals rejects a runtime no pane can launch",
      Boolean(unknownStanding.error),
      JSON.stringify(unknownStanding).slice(0, 180),
    );

    // Cora's visual explanation is a first-class run artifact. Exercise the
    // exact RPC path used by the bundled Pi/Claude/Codex bridge, then read it
    // back from durable run state rather than trusting the update response.
    const whiteboardUpdated = await rpc(handshake, "orchestrator.whiteboard_update", {
      runId: "run-execute-chat",
      action: "replace",
      title: "Socket architecture map",
      summary: "A durable manager-authored board.",
      nodes: [
        { id: "manager", kind: "topic", title: "Cora", x: 80, y: 100 },
        { id: "worker", kind: "flow", title: "Pi worker", x: 420, y: 100 },
      ],
      edges: [
        { id: "delegates", from: "manager", to: "worker", label: "delegates", tone: "accent" },
      ],
    });
    // The write answers with a summary, not the whole graph the agent sent.
    check(
      "whiteboard update reaches durable run state",
      whiteboardUpdated.result?.whiteboard?.title === "Socket architecture map" &&
        whiteboardUpdated.result?.whiteboard?.nodeCount === 2 &&
        whiteboardUpdated.result?.whiteboard?.nodes === undefined,
      JSON.stringify(whiteboardUpdated).slice(0, 220),
    );
    const whiteboardRead = await rpc(handshake, "orchestrator.whiteboard_get", {
      runId: "run-execute-chat",
    });
    check(
      "whiteboard read returns the persisted graph",
      whiteboardRead.result?.whiteboard?.edges?.[0]?.from === "manager" &&
        whiteboardRead.result?.whiteboard?.edges?.[0]?.to === "worker",
      JSON.stringify(whiteboardRead).slice(0, 220),
    );

    const emptyComplete = await rpc(handshake, "orchestrator.complete", {
      runId: "run-execute-chat",
      summary: "spawning workers",
    });
    check(
      "codara_complete rejected before any execute worker exists",
      Boolean(emptyComplete.error) &&
        /before any worker task exists/i.test(emptyComplete.error?.message ?? "") &&
        /reply in natural language/i.test(emptyComplete.error?.message ?? ""),
      JSON.stringify(emptyComplete).slice(0, 200),
    );

    // Automation roster on a proper automation run reaches the scheduler.
    const list = await rpc(handshake, "automation.list", { runId: "run-automation-chat" });
    check(
      "automation.list answers on automation chat",
      Boolean(list.result) || Boolean(list.error),
      JSON.stringify(list).slice(0, 140),
    );
    check("automation.list returns a jobs payload", Array.isArray(list.result?.automations ?? list.result?.jobs ?? (Array.isArray(list.result) ? list.result : null)), JSON.stringify(list.result ?? list.error).slice(0, 140));

    // Looms on Pi: automation.create validation. The worker is model + effort
    // only; a supplied engine field, a missing effort, and an off-family model
    // are each rejected with instructive errors. Validation runs before the
    // workspace binding, so these fire even on the fabricated run.
    const createBase = {
      runId: "run-automation-chat",
      name: "validation probe",
      trigger: { kind: "manual" },
      loop: { kind: "once", stop: {} },
      prompt_template: "do the thing",
    };
    const engineRejected = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: { engine: "claude", model: "claude-opus-5", effort: "medium" },
    });
    check(
      "automation.create rejects a worker that still picks an engine",
      Boolean(engineRejected.error) && /use harness, model and effort/i.test(engineRejected.error?.message ?? ""),
      JSON.stringify(engineRejected.error ?? engineRejected.result).slice(0, 200),
    );
    const effortRejected = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: { model: "claude-opus-5" },
    });
    check(
      "automation.create rejects a worker without an effort",
      Boolean(effortRejected.error) && /explicit effort/i.test(effortRejected.error?.message ?? ""),
      JSON.stringify(effortRejected.error ?? effortRejected.result).slice(0, 200),
    );
    const modelRejected = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: { model: "llama-3-70b", effort: "medium" },
    });
    check(
      "automation.create rejects an off-family model id",
      Boolean(modelRejected.error) && /claude-\* or gpt-\*/i.test(modelRejected.error?.message ?? ""),
      JSON.stringify(modelRejected.error ?? modelRejected.result).slice(0, 200),
    );
    // A concrete model + effort worker passes validation; the fabricated run
    // has no settingsSnapshot, so the NEXT gate (workspace binding) answers.
    const workerAccepted = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: { model: "claude-opus-5", effort: "medium" },
    });
    check(
      "automation.create accepts model+effort (fails later on the workspace gate)",
      Boolean(workerAccepted.error) && /workspace directory/i.test(workerAccepted.error?.message ?? ""),
      JSON.stringify(workerAccepted.error ?? workerAccepted.result).slice(0, 200),
    );
    // Mixed-case claude ids are accepted and normalized, never persisted
    // verbatim (Pi's provider gate is case-sensitive, so a verbatim
    // "Claude-Opus-5" would brick every launch of the loom).
    const mixedCaseAccepted = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: { model: "Claude-Opus-5", effort: "medium" },
    });
    check(
      "automation.create accepts a mixed-case claude id (validation passes to the workspace gate)",
      Boolean(mixedCaseAccepted.error) && /workspace directory/i.test(mixedCaseAccepted.error?.message ?? ""),
      JSON.stringify(mixedCaseAccepted.error ?? mixedCaseAccepted.result).slice(0, 200),
    );

    // Precheck and missed-run policy: a malformed value is an error, never
    // silently saved as "none"; well-formed ones pass to the workspace gate.
    const okWorker = { model: "claude-opus-5", effort: "medium" };
    const precheckRejected = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: okWorker,
      precheck: { command: 42 },
    });
    check(
      "automation.create rejects a precheck without a command string",
      Boolean(precheckRejected.error) && /precheck must be/i.test(precheckRejected.error?.message ?? ""),
      JSON.stringify(precheckRejected.error ?? precheckRejected.result).slice(0, 200),
    );
    const longRejected = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: okWorker,
      precheck: { command: `test -f ${"x".repeat(4100)}` },
    });
    check(
      "automation.create refuses an over-long precheck command instead of cutting it",
      Boolean(longRejected.error) && /longer than 4000 characters/i.test(longRejected.error?.message ?? ""),
      JSON.stringify(longRejected.error ?? longRejected.result).slice(0, 200),
    );
    const missedRejected = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: okWorker,
      missed_runs: { policy: "always" },
    });
    check(
      "automation.create rejects an unknown missed_runs policy",
      Boolean(missedRejected.error) && /missed_runs\.policy/i.test(missedRejected.error?.message ?? ""),
      JSON.stringify(missedRejected.error ?? missedRejected.result).slice(0, 200),
    );
    const gateAccepted = await rpc(handshake, "automation.create", {
      ...createBase,
      worker: okWorker,
      precheck: { command: "test -f TODO.md", timeoutSeconds: 30 },
      missed_runs: { policy: "runOnce", graceMinutes: 60 },
    });
    check(
      "automation.create accepts a precheck and missed_runs (validation passes to the workspace gate)",
      Boolean(gateAccepted.error) && /workspace directory/i.test(gateAccepted.error?.message ?? ""),
      JSON.stringify(gateAccepted.error ?? gateAccepted.result).slice(0, 200),
    );

    // The agent-loop handoff lowercases nextModel for the same reason; the
    // accepted echo proves what the loop driver will consume.
    const handoff = await rpc(handshake, "orchestrator.request_next_iteration", {
      runId: "run-automation-chat",
      done: false,
      nextModel: "Claude-Opus-5",
    });
    check(
      "request_next_iteration lowercases a mixed-case nextModel",
      handoff.result?.accepted?.nextModel === "claude-opus-5",
      JSON.stringify(handoff.result ?? handoff.error).slice(0, 200),
    );

    // codara_complete guard: a coordinator must not complete a run while a
    // worker task it spawned is still pending/running (Bug 1 — a queued
    // corrective worker was stranded when codara_complete landed early). The
    // guard rejects with an instructive error that names the pending tasks and
    // tells the model to codara_wait_for_workers first. The MCP server relays a
    // JSON-RPC error message to the model as an isError tool result, so the
    // rejection has to arrive as a JSON-RPC `error`, not a dropped exception.
    fabricateRun("run-pending-worker", {
      status: "running",
      workerTasks: [
        { id: "wt-done", title: "first pass", status: "cancelled" },
        { id: "wt-queued", title: "corrective fix", status: "queued" },
      ],
    });
    const completeBlocked = await rpc(handshake, "orchestrator.complete", {
      runId: "run-pending-worker",
      summary: "all done",
    });
    check(
      "codara_complete rejected while a worker task is non-terminal",
      Boolean(completeBlocked.error) && /still pending\/running/i.test(completeBlocked.error?.message ?? ""),
      JSON.stringify(completeBlocked).slice(0, 200),
    );
    check(
      "rejection names the pending task + steers to wait_for_workers",
      /corrective fix/.test(completeBlocked.error?.message ?? "") &&
        /wt-queued/.test(completeBlocked.error?.message ?? "") &&
        /codara_wait_for_workers/i.test(completeBlocked.error?.message ?? ""),
      JSON.stringify(completeBlocked.error?.message ?? "").slice(0, 240),
    );

    // Same run, but now every worker task is terminal (accepted/cancelled):
    // codara_complete must go through and flip the run to complete.
    fabricateRun("run-all-terminal", {
      ...liveManagerTurn("run-all-terminal", "spark-complete-authoritative"),
      status: "running",
      workerTasks: [
        { id: "wt-a", title: "first pass", status: "accepted" },
        { id: "wt-b", title: "second pass", status: "cancelled" },
      ],
    });
    const completeOk = await rpc(handshake, "orchestrator.complete", {
      runId: "run-all-terminal",
      summary: "all workers terminal",
      // The provider/model is not an authority for call ownership. This fake
      // id must be ignored in favor of the one active SparkCall above.
      callId: "spark-model-supplied-fake",
    });
    check(
      "codara_complete accepted once all worker tasks are terminal",
      Boolean(completeOk.result?.ok) && !completeOk.error,
      JSON.stringify(completeOk).slice(0, 200),
    );
    const completedPath = path.join(HOME, "runs", "run-all-terminal", "run.json");
    const completedSnapshot = JSON.parse(fs.readFileSync(completedPath, "utf8"));
    const completedCall = completedSnapshot.sparkCalls.find(
      (call) => call.id === "spark-complete-authoritative",
    );
    check(
      "codara_complete atomically persists status, one summary, and the authoritative call receipt",
      completedSnapshot.status === "complete" &&
        completedSnapshot.humanMessages.filter(
          (message) => message.message === "all workers terminal",
        ).length === 1 &&
        completedCall?.status === "started" &&
        completedCall?.applicationReceipts?.length === 1 &&
        completedCall.applicationReceipts[0]?.key ===
          "spark-complete-authoritative:codara_complete" &&
        completedCall.applicationReceipts[0]?.state === "effects_applied" &&
        completedCall.applicationReceipts[0]?.result?.ok === true,
      JSON.stringify({
        status: completedSnapshot.status,
        call: completedCall,
        summaries: completedSnapshot.humanMessages.filter(
          (message) => message.message === "all workers terminal",
        ).length,
      }).slice(0, 600),
    );
    const retryComplete = await rpc(handshake, "orchestrator.complete", {
      runId: "run-all-terminal",
      summary: "all workers terminal",
      callId: "spark-another-model-fake",
    });
    const retrySnapshot = JSON.parse(fs.readFileSync(completedPath, "utf8"));
    check(
      "an identical same-call codara_complete retry returns the stored result without duplicates",
      retryComplete.result?.ok === true &&
        retrySnapshot.humanMessages.filter(
          (message) => message.message === "all workers terminal",
        ).length === 1 &&
        retrySnapshot.sparkCalls.find(
          (call) => call.id === "spark-complete-authoritative",
        )?.applicationReceipts?.length === 1,
      JSON.stringify(retryComplete).slice(0, 240),
    );
    const conflictingComplete = await rpc(handshake, "orchestrator.complete", {
      runId: "run-all-terminal",
      summary: "changed completion payload",
    });
    const conflictSnapshot = JSON.parse(fs.readFileSync(completedPath, "utf8"));
    check(
      "a changed same-call codara_complete payload conflicts before domain mutation",
      /different payload/i.test(conflictingComplete.error?.message ?? "") &&
        !conflictSnapshot.humanMessages.some(
          (message) => message.message === "changed completion payload",
        ) &&
        conflictSnapshot.sparkCalls.find(
          (call) => call.id === "spark-complete-authoritative",
        )?.applicationReceipts?.length === 1,
      JSON.stringify(conflictingComplete).slice(0, 260),
    );

    fabricateRun("run-complete-no-call", {
      status: "running",
      workerTasks: [{ id: "wt-zero", title: "done", status: "accepted" }],
    });
    const zeroCallComplete = await rpc(handshake, "orchestrator.complete", {
      runId: "run-complete-no-call",
      summary: "must not apply",
    });
    check(
      "codara_complete rejects zero authoritative active manager calls",
      /no active current-epoch manager call/i.test(zeroCallComplete.error?.message ?? ""),
      JSON.stringify(zeroCallComplete).slice(0, 240),
    );

    const ambiguous = liveManagerTurn("run-complete-ambiguous", "spark-complete-one");
    ambiguous.sparkCalls.push({
      ...ambiguous.sparkCalls[0],
      id: "spark-complete-two",
      inputMessageIds: [],
    });
    fabricateRun("run-complete-ambiguous", {
      ...ambiguous,
      status: "running",
      workerTasks: [{ id: "wt-two", title: "done", status: "accepted" }],
    });
    const ambiguousComplete = await rpc(handshake, "orchestrator.complete", {
      runId: "run-complete-ambiguous",
      summary: "must not choose",
    });
    check(
      "codara_complete rejects ambiguous authoritative active manager calls",
      /ambiguous active current-epoch manager calls/i.test(
        ambiguousComplete.error?.message ?? "",
      ),
      JSON.stringify(ambiguousComplete).slice(0, 240),
    );

    // A MANUAL task at needs_review still blocks completion (its report is
    // unreviewed and only the human-review escalation can settle it), but the
    // rejection must name the REAL dependency — the user's accept/fail
    // answer — instead of steering the model into a codara_wait_for_workers
    // hold that can never terminalize a manual task.
    fabricateRun("run-manual-review", {
      status: "reviewing",
      workerTasks: [
        { id: "wt-manual", title: "Autopilot task 1", status: "needs_review", runtimePreference: "manual" },
      ],
    });
    const manualBlocked = await rpc(handshake, "orchestrator.complete", {
      runId: "run-manual-review",
      summary: "manual done",
    });
    check(
      "codara_complete rejected while a manual report awaits the user",
      Boolean(manualBlocked.error) && /await the user's accept\/fail answer/i.test(manualBlocked.error?.message ?? ""),
      JSON.stringify(manualBlocked).slice(0, 240),
    );
    check(
      "manual rejection does not steer to codara_wait_for_workers",
      !/codara_wait_for_workers/i.test(manualBlocked.error?.message ?? ""),
      JSON.stringify(manualBlocked.error?.message ?? "").slice(0, 240),
    );

    // The execute manager has no filesystem Read tool. wait_for_workers must
    // therefore embed the normalized report — especially a verifier's failed
    // claims and corrective prompt — instead of returning only an opaque path.
    const verifierReportPath = path.join(HOME, "verifier-report.json");
    fs.writeFileSync(verifierReportPath, JSON.stringify({
      status: "complete",
      summary: "One async contract is still broken.",
      verifier: {
        status: "failed",
        confidence: "FEEDBACK",
        atomic_claims: [{
          claim: "mapLimit is an async function",
          verdict: "failed",
          evidence: "constructor.name was Function",
        }],
        corrective_prompt: "Declare mapLimit with the async keyword and rerun the tests.",
        missing_oracle: null,
      },
      proof: ["public tests passed; async identity probe failed"],
      risks: [],
      followups: [],
    }));
    const implementationReportPath = path.join(HOME, "implementation-report.json");
    fs.writeFileSync(implementationReportPath, JSON.stringify({
      status: "complete",
      summary: "Changed map-limit implementation.",
      files_changed: [{ path: "src/map-limit.cjs", reason: "implement async contract" }],
      proof: [],
      risks: [],
      followups: [],
    }));
    fabricateRun("run-verifier-feedback", {
      chatMode: "execute",
      workerTasks: [
        { id: "wt-impl", title: "implement async contract", status: "accepted", taskClass: "feature" },
        { id: "wt-verifier", title: "verify async contract", status: "accepted", taskClass: "verifier" },
      ],
      workerAttempts: [
        {
          id: "attempt-impl",
          workerTaskId: "wt-impl",
          status: "succeeded",
          runtime: "claude",
          finishedAt: "2026-07-18T10:00:00.000Z",
          finalReportPath: implementationReportPath,
        },
        {
          id: "attempt-verifier",
          workerTaskId: "wt-verifier",
          status: "succeeded",
          runtime: "claude",
          finishedAt: "2026-07-18T10:01:00.000Z",
          finalReportPath: verifierReportPath,
        },
      ],
    });
    const waitedVerifier = await rpc(handshake, "orchestrator.wait_for_workers", {
      runId: "run-verifier-feedback",
      worker_task_ids: ["wt-verifier"],
      timeout_ms: 1000,
    });
    check(
      "wait_for_workers embeds verifier feedback for the no-Read manager",
      waitedVerifier.result?.workers?.[0]?.final_report?.verifier?.confidence === "FEEDBACK" &&
        /async keyword/.test(waitedVerifier.result?.workers?.[0]?.final_report?.verifier?.corrective_prompt ?? ""),
      JSON.stringify(waitedVerifier).slice(0, 260),
    );

    fabricateRun("run-declared-wait", {
      chatMode: "execute",
      workerTasks: [
        {
          id: "wt-declared-impl",
          title: "implement declared scope",
          status: "accepted",
          taskClass: "feature",
          verifierBrief: "Re-run the contract checks.",
        },
        {
          id: "wt-declared-verifier",
          title: "verify declared scope",
          status: "running",
          taskClass: "verifier",
          autoVerifierForTaskId: "wt-declared-impl",
        },
      ],
      workerAttempts: [
        {
          id: "attempt-declared-impl",
          workerTaskId: "wt-declared-impl",
          status: "succeeded",
          runtime: "claude",
          finishedAt: "2026-07-18T10:00:00.000Z",
          finalReportPath: implementationReportPath,
        },
        {
          id: "attempt-declared-verifier",
          workerTaskId: "wt-declared-verifier",
          status: "running",
          runtime: "codex",
          startedAt: "2026-07-18T10:00:01.000Z",
        },
      ],
    });
    const waitedDeclared = await rpc(handshake, "orchestrator.wait_for_workers", {
      runId: "run-declared-wait",
      worker_task_ids: ["wt-declared-impl"],
      mode: "any",
      timeout_ms: 1000,
    });
    check(
      "wait_for_workers mode any keeps a declared scope open for its verifier",
      waitedDeclared.result?.reason === "timeout" && waitedDeclared.result?.workers?.length === 2,
      JSON.stringify(waitedDeclared).slice(0, 280),
    );

    // The harness spawns a declared verifier only for a complete report. A
    // partial one the execute-mode cycle accepted never gets a verifier, so a
    // wait holding for it froze Cora until the timeout (run-mv1b57e8).
    const partialReportPath = path.join(HOME, "partial-report.json");
    fs.writeFileSync(partialReportPath, JSON.stringify({
      status: "partial",
      summary: "Wrote the script; python was not on PATH.",
      files_changed: [{ path: "tool.py", reason: "the requested script" }],
      proof: [],
      risks: [],
      followups: [],
    }));
    fabricateRun("run-declared-partial-wait", {
      chatMode: "execute",
      workerTasks: [
        {
          id: "wt-partial-impl",
          title: "write the script",
          status: "accepted",
          taskClass: "feature",
          verifierBrief: "Run the script on the sample input.",
        },
      ],
      workerAttempts: [
        {
          id: "attempt-partial-impl",
          workerTaskId: "wt-partial-impl",
          status: "succeeded",
          runtime: "codex",
          finishedAt: "2026-07-18T10:00:00.000Z",
          finalReportPath: partialReportPath,
        },
      ],
    });
    const waitedPartial = await rpc(handshake, "orchestrator.wait_for_workers", {
      runId: "run-declared-partial-wait",
      worker_task_ids: ["wt-partial-impl"],
      timeout_ms: 5000,
    });
    check(
      "wait_for_workers returns a partial report instead of holding for a verifier that never spawns",
      waitedPartial.result?.reason === "all_terminal" &&
        waitedPartial.result?.workers?.[0]?.final_report?.status === "partial",
      JSON.stringify(waitedPartial).slice(0, 280),
    );

    // A message the user sends during the wait is queued for Cora's next
    // turn, so it never cuts the wait short.
    const queuedTurn = liveManagerTurn("run-queued-wait", "spark-queued-wait");
    queuedTurn.humanMessages.push({
      id: "msg-queued-wait",
      runId: "run-queued-wait",
      author: "user",
      kind: "note",
      message: "Also handle empty input.",
      attachments: [],
      intent: "steer",
      deliveryState: "queued",
      targetTurnId: "after:spark-queued-wait",
      conversationEpoch: 0,
      createdAt: new Date().toISOString(),
    });
    fabricateRun("run-queued-wait", {
      chatMode: "execute",
      ...queuedTurn,
      workerTasks: [{ id: "wt-queued-wait", title: "long build", status: "running", taskClass: "feature" }],
      workerAttempts: [{
        id: "attempt-queued-wait",
        workerTaskId: "wt-queued-wait",
        status: "running",
        runtime: "codex",
        startedAt: "2026-07-18T10:00:00.000Z",
      }],
    });
    const waitStartedAt = Date.now();
    const waitedQueued = await rpc(handshake, "orchestrator.wait_for_workers", {
      runId: "run-queued-wait",
      worker_task_ids: ["wt-queued-wait"],
      timeout_ms: 3000,
    });
    check(
      "wait_for_workers does not yield to a message queued for the next turn",
      waitedQueued.result?.reason === "timeout" && Date.now() - waitStartedAt >= 900,
      JSON.stringify(waitedQueued).slice(0, 280),
    );

    // Runtime fallback lineage: waiting on the cancelled predecessor must
    // transparently follow the system replacement. Otherwise the manager sees
    // a terminal cancellation, spawns another verifier, and duplicates work.
    fabricateRun("run-verifier-fallback", {
      chatMode: "execute",
      workerTasks: [
        {
          id: "wt-codex-verifier",
          title: "verify router",
          description: "read-only verification",
          status: "cancelled",
          taskClass: "verifier",
          runtimePreference: "codex",
          createdBy: "spark",
          createdAt: "2026-07-18T10:00:00.000Z",
          updatedAt: "2026-07-18T10:00:30.000Z",
        },
        {
          id: "wt-claude-fallback",
          supersedesTaskId: "wt-codex-verifier",
          title: "verify router",
          description: "read-only verification",
          status: "accepted",
          taskClass: "verifier",
          runtimePreference: "claude",
          createdBy: "system",
          createdAt: "2026-07-18T10:00:30.000Z",
          updatedAt: "2026-07-18T10:01:00.000Z",
        },
      ],
      workerAttempts: [{
        id: "attempt-claude-fallback",
        workerTaskId: "wt-claude-fallback",
        status: "succeeded",
        runtime: "claude",
        startedAt: "2026-07-18T10:00:31.000Z",
        finishedAt: "2026-07-18T10:01:00.000Z",
        finalReportPath: verifierReportPath,
      }],
    });
    const waitedFallback = await rpc(handshake, "orchestrator.wait_for_workers", {
      runId: "run-verifier-fallback",
      worker_task_ids: ["wt-codex-verifier"],
      timeout_ms: 1000,
    });
    check(
      "wait_for_workers follows an opposite-runtime replacement",
      waitedFallback.result?.workers?.[0]?.worker_task_id === "wt-claude-fallback" &&
        waitedFallback.result?.workers?.[0]?.requested_worker_task_id === "wt-codex-verifier" &&
        waitedFallback.result?.workers?.[0]?.runtime === "claude",
      JSON.stringify(waitedFallback).slice(0, 280),
    );

    // A worker that died before writing a report, and one parked blocked by a
    // partial report: the manager must see why, and `blocked` must unblock the
    // wait instead of holding it to the timeout.
    fabricateRun("run-worker-diagnostics", {
      chatMode: "execute",
      workerTasks: [
        {
          id: "wt-crashed",
          title: "build the parser",
          description: "implementation",
          status: "failed",
          taskClass: "feature",
          runtimePreference: "claude",
          createdBy: "spark",
          createdAt: "2026-07-18T10:00:00.000Z",
          updatedAt: "2026-07-18T10:00:30.000Z",
        },
        {
          id: "wt-partial",
          title: "write the docs",
          description: "implementation",
          status: "blocked",
          taskClass: "feature",
          runtimePreference: "codex",
          createdBy: "spark",
          createdAt: "2026-07-18T10:00:00.000Z",
          updatedAt: "2026-07-18T10:00:30.000Z",
        },
      ],
      workerAttempts: [
        {
          id: "attempt-crashed",
          workerTaskId: "wt-crashed",
          status: "failed",
          runtime: "claude",
          error: `Provider stream closed: ${"x".repeat(900)}`,
          failureKind: "transport",
          startedAt: "2026-07-18T10:00:01.000Z",
          finishedAt: "2026-07-18T10:00:30.000Z",
        },
        {
          id: "attempt-partial",
          workerTaskId: "wt-partial",
          status: "succeeded",
          runtime: "codex",
          startedAt: "2026-07-18T10:00:01.000Z",
          finishedAt: "2026-07-18T10:00:30.000Z",
        },
      ],
    });
    const waitedDiagnostics = await rpc(handshake, "orchestrator.wait_for_workers", {
      runId: "run-worker-diagnostics",
      worker_task_ids: ["wt-crashed", "wt-partial"],
      timeout_ms: 5000,
    });
    const crashed = waitedDiagnostics.result?.workers?.find((w) => w.worker_task_id === "wt-crashed");
    check(
      "wait_for_workers treats a blocked worker as terminal",
      waitedDiagnostics.result?.reason === "all_terminal",
      JSON.stringify(waitedDiagnostics).slice(0, 280),
    );
    check(
      "wait_for_workers says why a worker without a report failed",
      crashed?.error?.startsWith("Provider stream closed") &&
        crashed.error.length <= 503 &&
        crashed.failure_kind === "transport" &&
        "activity" in crashed &&
        "activity_at" in crashed,
      JSON.stringify(crashed).slice(0, 280),
    );
    const crashedStatus = await rpc(handshake, "orchestrator.get_worker_status", {
      runId: "run-worker-diagnostics",
      worker_task_id: "wt-crashed",
    });
    check(
      "get_worker_status carries the failure reason",
      crashedStatus.result?.failure_kind === "transport" &&
        crashedStatus.result?.error?.startsWith("Provider stream closed") &&
        crashedStatus.result?.final_report_status === null,
      JSON.stringify(crashedStatus).slice(0, 280),
    );

    fabricateRun("run-live-verifier", {
      chatMode: "execute",
      workerTasks: [{
        id: "wt-live-verifier",
        title: "verify router",
        description: "read-only verification",
        status: "queued",
        taskClass: "verifier",
        runtimePreference: "claude",
        createdBy: "system",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
      workerAttempts: [],
    });
    const reusedVerifier = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-live-verifier",
      workers: [{
        title: "verify router again",
        description: "read-only verification",
        taskClass: "verifier",
        runtimePreference: "codex",
      }],
    });
    check(
      "spawn_workers reuses a live verifier instead of duplicating it",
      reusedVerifier.result?.reused_existing_verifier === true &&
        reusedVerifier.result?.worker_task_ids?.[0] === "wt-live-verifier",
      JSON.stringify(reusedVerifier).slice(0, 260),
    );
    fabricateRun("run-live-feedback-retry", {
      chatMode: "execute",
      workerTasks: [{
        id: "wt-live-feedback-retry",
        title: "Create calculator",
        description: "Original brief\n\n## VERIFIER FEEDBACK\nFix repeat equals.",
        status: "retry_queued",
        taskClass: "feature",
        runtimePreference: "claude",
        allowedPaths: ["index.html"],
        expectedOutputs: ["index.html"],
        createdBy: "system",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
      workerAttempts: [],
    });
    const reusedFeedbackRetry = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-live-feedback-retry",
      workers: [{
        title: "Fix calculator regressions",
        description: "Address the verifier findings.",
        taskClass: "feature",
        runtimePreference: "claude",
        allowedPaths: ["./index.html"],
        expectedOutputs: ["index.html"],
      }],
    });
    check(
      "spawn_workers reuses an automatic verifier-feedback correction",
      reusedFeedbackRetry.result?.reused_feedback_retry === true &&
        reusedFeedbackRetry.result?.worker_task_ids?.[0] === "wt-live-feedback-retry",
      JSON.stringify(reusedFeedbackRetry).slice(0, 260),
    );
    // Use a separate durable run for the batch assertion. The real app's
    // background picker is intentionally live in this integration test and may
    // accept the single retry above before the second RPC reaches it.
    fabricateRun("run-live-feedback-batch", {
      chatMode: "execute",
      workerTasks: [{
        id: "wt-live-feedback-batch",
        title: "Create calculator",
        description: "Original brief\n\n## VERIFIER FEEDBACK\nFix repeat equals.",
        status: "retry_queued",
        taskClass: "feature",
        runtimePreference: "claude",
        createdBy: "system",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
      workerAttempts: [],
    });
    const reusedUnscopedFeedbackBatch = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-live-feedback-batch",
      workers: [
        {
          title: "Complete remaining integration",
          description: "Address the verifier and finish the settings wiring.",
          taskClass: "feature",
          runtimePreference: "codex",
        },
        {
          title: "Polish adjacent UI",
          description: "Wait until the corrective workspace is stable.",
          taskClass: "feature",
          runtimePreference: "claude",
          allowedPaths: ["README.md"],
        },
      ],
    });
    check(
      "spawn_workers blocks an entire overlapping manager wave behind the automatic correction",
      reusedUnscopedFeedbackBatch.result?.reused_feedback_retry === true &&
        reusedUnscopedFeedbackBatch.result?.worker_task_ids?.length === 1 &&
        reusedUnscopedFeedbackBatch.result?.worker_task_ids?.[0] === "wt-live-feedback-batch",
      JSON.stringify(reusedUnscopedFeedbackBatch).slice(0, 320),
    );

    // ── Warm session reuse (follow_up_of) ─────────────────────────────────
    fabricateRun("run-warm-reuse", {
      chatMode: "execute",
      steps: [],
      workerTasks: [{
        id: "wt-warm-src",
        title: "Build the parser",
        description: "implementation slice",
        status: "accepted",
        taskClass: "feature",
        runtimePreference: "claude",
        allowedPaths: [],
        forbiddenPaths: [],
        expectedOutputs: [],
        verificationCommands: [],
        canRunParallel: false,
        conflictsWith: [],
        createdBy: "spark",
        createdAt: "2026-08-06T10:00:00.000Z",
        updatedAt: "2026-08-06T10:05:00.000Z",
      }],
      workerAttempts: [{
        id: "attempt-warm-src",
        workerTaskId: "wt-warm-src",
        attemptNumber: 1,
        runtime: "claude",
        model: "claude-sonnet-5",
        cwd: os.homedir(),
        status: "succeeded",
        startedAt: "2026-08-06T10:00:10.000Z",
        finishedAt: "2026-08-06T10:05:00.000Z",
        piSessionId: "run-warm-reuse-attempt-warm-src",
        contextTokens: 20000,
      }],
    });
    const verifierFollowUp = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-warm-reuse",
      workers: [{
        title: "verify the parser",
        description: "read-only verification",
        taskClass: "verifier",
        runtimePreference: "codex",
        follow_up_of: "wt-warm-src",
      }],
    });
    check(
      "spawn_workers rejects follow_up_of on a verifier outright",
      typeof verifierFollowUp.error?.message === "string" &&
        verifierFollowUp.error.message.includes("not allowed on a verifier"),
      JSON.stringify(verifierFollowUp).slice(0, 260),
    );
    const unknownFollowUp = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-warm-reuse",
      workers: [{
        title: "extend the parser",
        description: "follow-up work",
        taskClass: "feature",
        runtimePreference: "claude",
        follow_up_of: "wt-does-not-exist",
      }],
    });
    check(
      "spawn_workers errors on an unknown follow_up_of task id",
      typeof unknownFollowUp.error?.message === "string" &&
        unknownFollowUp.error.message.includes("does not name a worker task"),
      JSON.stringify(unknownFollowUp).slice(0, 260),
    );
    const warmBatch = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-warm-reuse",
      workers: [
        {
          title: "Extend the parser",
          description: "follow-up work on the same files",
          taskClass: "feature",
          runtimePreference: "claude",
          follow_up_of: "wt-warm-src",
        },
        {
          title: "Also extend the parser",
          description: "duplicate follow-up in the same batch",
          taskClass: "feature",
          runtimePreference: "claude",
          follow_up_of: "wt-warm-src",
        },
      ],
    });
    check(
      "spawn_workers resumes the accepted worker's session and dedupes the in-batch duplicate",
      warmBatch.result?.resumed_session === true &&
        warmBatch.result?.worker_task_ids?.length === 2 &&
        /Resumed session/.test(warmBatch.result?.note ?? "") &&
        /already resumed that session/.test(warmBatch.result?.note ?? ""),
      JSON.stringify(warmBatch).slice(0, 400),
    );
    const crossBatchFollowUp = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-warm-reuse",
      workers: [{
        title: "Extend the parser again",
        description: "second spawn RPC repeating the same follow_up_of",
        taskClass: "feature",
        runtimePreference: "claude",
        follow_up_of: "wt-warm-src",
      }],
    });
    check(
      "a repeated follow_up_of across spawn RPCs goes cold while the first claim is live",
      crossBatchFollowUp.result?.resumed_session === undefined &&
        /one live writer/.test(crossBatchFollowUp.result?.note ?? ""),
      JSON.stringify(crossBatchFollowUp).slice(0, 400),
    );
    fabricateRun("run-warm-untrusted", {
      chatMode: "execute",
      projectPolicyMode: "untrusted-pull-request",
      workerTasks: [],
      workerAttempts: [],
    });
    const untrustedFollowUp = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-warm-untrusted",
      workers: [{
        title: "review follow-up",
        description: "follow-up work",
        taskClass: "feature",
        runtimePreference: "claude",
        follow_up_of: "wt-anything",
      }],
    });
    check(
      "session reuse is refused on imported pull-request runs",
      typeof untrustedFollowUp.error?.message === "string" &&
        untrustedFollowUp.error.message.includes("session reuse is unavailable"),
      JSON.stringify(untrustedFollowUp).slice(0, 260),
    );
    const failedVerifierComplete = await rpc(handshake, "orchestrator.complete", {
      runId: "run-verifier-feedback",
      summary: "incorrectly claiming the verifier passed",
    });
    check(
      "codara_complete rejects FEEDBACK without a newer passing verifier",
      // Two refusal wordings since d2f4815 split the message: this fixture has
      // a named blocking verifier ("does not cover its scope"), while a run
      // with no verdict at all still gets the "newer passing verifier" text.
      // Accept either, and require the blocking verifier be named when present.
      Boolean(failedVerifierComplete.error) &&
        /(newer passing verifier|does not cover its scope)/i.test(failedVerifierComplete.error?.message ?? "") &&
        /verify async contract/.test(failedVerifierComplete.error?.message ?? ""),
      JSON.stringify(failedVerifierComplete).slice(0, 240),
    );
    check(
      "the refusal names the accept_unverified exit and the blocking verifier id",
      /accept_unverified/.test(failedVerifierComplete.error?.message ?? "") &&
        /wt-verifier/.test(failedVerifierComplete.error?.message ?? ""),
      JSON.stringify(failedVerifierComplete).slice(0, 400),
    );

    // An adjudicated out-of-contract verdict must not wedge the run: the
    // manager overrules it explicitly, naming every blocking verifier, and the
    // run lands with the implementation step labelled completed_unverified.
    fabricateRun("run-overrule", {
      ...liveManagerTurn("run-overrule", "spark-overrule"),
      chatMode: "execute",
      steps: [
        { id: "step-impl", title: "implement", status: "complete", createdAt: "2026-07-18T09:59:00.000Z", updatedAt: "2026-07-18T10:00:00.000Z" },
        { id: "step-verify", title: "verify", status: "complete", createdAt: "2026-07-18T10:00:00.000Z", updatedAt: "2026-07-18T10:01:00.000Z" },
      ],
      workerTasks: [
        { id: "wt-ov-impl", stepId: "step-impl", title: "implement async contract", status: "accepted", taskClass: "feature" },
        {
          id: "wt-ov-verifier",
          stepId: "step-verify",
          title: "verify async contract",
          status: "accepted",
          taskClass: "verifier",
          autoVerifierForTaskId: "wt-ov-impl",
        },
      ],
      workerAttempts: [
        {
          id: "attempt-ov-impl",
          workerTaskId: "wt-ov-impl",
          status: "succeeded",
          runtime: "claude",
          finishedAt: "2026-07-18T10:00:00.000Z",
          finalReportPath: implementationReportPath,
        },
        {
          id: "attempt-ov-verifier",
          workerTaskId: "wt-ov-verifier",
          status: "succeeded",
          runtime: "claude",
          finishedAt: "2026-07-18T10:01:00.000Z",
          finalReportPath: verifierReportPath,
        },
      ],
    });
    const overruleNoReason = await rpc(handshake, "orchestrator.complete", {
      runId: "run-overrule",
      summary: "done",
      accept_unverified: { reason: " ", overruled_verifier_task_ids: ["wt-ov-verifier"] },
    });
    check(
      "accept_unverified requires a reason",
      /reason must say why/.test(overruleNoReason.error?.message ?? ""),
      JSON.stringify(overruleNoReason).slice(0, 240),
    );
    const overruleWrongId = await rpc(handshake, "orchestrator.complete", {
      runId: "run-overrule",
      summary: "done",
      accept_unverified: { reason: "out of contract", overruled_verifier_task_ids: ["wt-ov-impl"] },
    });
    check(
      "accept_unverified must list every blocking verifier",
      /must list every blocking verifier/.test(overruleWrongId.error?.message ?? "") &&
        /wt-ov-verifier/.test(overruleWrongId.error?.message ?? ""),
      JSON.stringify(overruleWrongId).slice(0, 300),
    );
    const overruled = await rpc(handshake, "orchestrator.complete", {
      runId: "run-overrule",
      summary: "Implemented the async contract.",
      accept_unverified: {
        reason: "The verifier demanded unicode handling the brief never asked for.",
        overruled_verifier_task_ids: ["wt-ov-verifier"],
      },
    });
    const overruledSnapshot = JSON.parse(
      fs.readFileSync(path.join(HOME, "runs", "run-overrule", "run.json"), "utf8"),
    );
    check(
      "accept_unverified lands the run as completed_unverified with the reason disclosed",
      Boolean(overruled.result?.ok) &&
        overruledSnapshot.status === "complete" &&
        overruledSnapshot.steps.find((step) => step.id === "step-impl")?.status === "completed_unverified" &&
        overruledSnapshot.humanMessages.some((message) =>
          /Landed unverified: Cora overruled "verify async contract"\. Reason: The verifier demanded unicode/.test(message.message)),
      JSON.stringify({ overruled, steps: overruledSnapshot.steps }).slice(0, 500),
    );

    // The step brake is lack of progress, not a raw batch count, and it asks
    // the user instead of force-landing the run.
    const brakeSteps = Array.from({ length: 8 }, (_, index) => ({
      id: `step-brake-${index}`,
      title: `batch ${index}`,
      kind: "worker_batch",
      status: "failed",
      createdAt: new Date(Date.UTC(2026, 6, 18, 11, index)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 6, 18, 11, index)).toISOString(),
    }));
    fabricateRun("run-step-brake", {
      chatMode: "execute",
      status: "running",
      humanMessages: [{
        id: "msg-brake",
        runId: "run-step-brake",
        author: "user",
        kind: "note",
        message: "migrate everything",
        attachments: [],
        createdAt: "2026-07-18T10:00:00.000Z",
      }],
      steps: brakeSteps,
      workerTasks: brakeSteps.map((step, index) => ({
        id: `wt-brake-${index}`,
        stepId: step.id,
        title: `attempt ${index}`,
        status: index % 2 === 0 ? "failed" : "cancelled",
        taskClass: "feature",
      })),
      workerAttempts: [],
    });
    const braked = await rpc(handshake, "orchestrator.spawn_workers", {
      runId: "run-step-brake",
      workers: [{ title: "try again", description: "same approach", taskClass: "feature", runtimePreference: "claude" }],
    });
    const brakedSnapshot = JSON.parse(fs.readFileSync(path.join(HOME, "runs", "run-step-brake", "run.json"), "utf8"));
    check(
      "eight failed batches in a row trip the no-progress brake without landing the run",
      braked.result?.step_ceiling_reached === true &&
        /last 8 worker batches all failed/.test(braked.result?.note ?? "") &&
        /codara_ask_user/.test(braked.result?.note ?? "") &&
        brakedSnapshot.status === "running" &&
        brakedSnapshot.steps.length === 8,
      JSON.stringify({ braked, status: brakedSnapshot.status }).slice(0, 400),
    );

    // codara_plan_update stores the manager's plan, and an open milestone
    // holds codara_complete until it is done or deferred with a reason.
    fabricateRun("run-plan", {
      ...liveManagerTurn("run-plan", "spark-plan"),
      chatMode: "execute",
      workerTasks: [{ id: "wt-plan-a", title: "auth service", status: "accepted", taskClass: "feature" }],
      workerAttempts: [],
    });
    const badPlan = await rpc(handshake, "orchestrator.plan_update", {
      runId: "run-plan",
      goal: "Migrate every service",
      milestones: [{ id: "m1", title: "auth", status: "deferred" }],
    });
    check(
      "plan_update rejects a deferred milestone without a reason",
      /deferred without a note/.test(badPlan.error?.message ?? ""),
      JSON.stringify(badPlan).slice(0, 240),
    );
    const savedPlan = await rpc(handshake, "orchestrator.plan_update", {
      runId: "run-plan",
      goal: "Migrate every service",
      milestones: [
        { id: "m1", title: "auth", status: "done", note: "tests pass", worker_task_ids: ["wt-plan-a"] },
        { id: "m2", title: "billing", status: "pending" },
      ],
    });
    const planSnapshot = JSON.parse(fs.readFileSync(path.join(HOME, "runs", "run-plan", "run.json"), "utf8"));
    check(
      "plan_update persists the plan and reports the open milestones",
      savedPlan.result?.ok === true &&
        savedPlan.result.open_milestones?.join(",") === "m2" &&
        planSnapshot.managerPlan?.goal === "Migrate every service" &&
        planSnapshot.managerPlan.milestones[0].workerTaskIds?.[0] === "wt-plan-a",
      JSON.stringify({ savedPlan, plan: planSnapshot.managerPlan }).slice(0, 400),
    );
    const planBlocked = await rpc(handshake, "orchestrator.complete", { runId: "run-plan", summary: "done" });
    check(
      "codara_complete is refused while a plan milestone is open",
      /plan milestone\(s\) are still open: m2 "billing" \(pending\)/.test(planBlocked.error?.message ?? ""),
      JSON.stringify(planBlocked).slice(0, 300),
    );
    await rpc(handshake, "orchestrator.plan_update", {
      runId: "run-plan",
      goal: "Migrate every service",
      milestones: [
        { id: "m1", title: "auth", status: "done", note: "tests pass" },
        { id: "m2", title: "billing", status: "deferred", note: "the user asked to stop after auth" },
      ],
    });
    const planComplete = await rpc(handshake, "orchestrator.complete", { runId: "run-plan", summary: "auth migrated" });
    check(
      "codara_complete succeeds once every milestone is done or deferred",
      Boolean(planComplete.result?.ok) && !planComplete.error,
      JSON.stringify(planComplete).slice(0, 300),
    );

    // Deadlock-avoidance: a task stuck at "created" (prepareWorkerTask never
    // succeeded, or a user hand-added task that was never launched) must NOT
    // block completion — it can never reach a terminal state and no coordinator
    // RPC can launch/cancel it, so blocking would make the run permanently
    // uncompletable. Only genuinely in-flight statuses gate codara_complete.
    fabricateRun("run-stuck-created", {
      ...liveManagerTurn("run-stuck-created", "spark-complete-created"),
      status: "running",
      workerTasks: [
        { id: "wt-ok", title: "first pass", status: "accepted" },
        { id: "wt-stuck", title: "never launched", status: "created" },
      ],
    });
    const completeStuck = await rpc(handshake, "orchestrator.complete", {
      runId: "run-stuck-created",
      summary: "created task is not in-flight",
    });
    check(
      "codara_complete not deadlocked by a never-launched 'created' task",
      Boolean(completeStuck.result?.ok) && !completeStuck.error,
      JSON.stringify(completeStuck).slice(0, 200),
    );

    // Oversized body cap (64 KB): the caller gets a JSON-RPC error that says
    // why, instead of a reset connection it would read as Codara being down.
    const big = await rpcRaw(
      handshake,
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "preview.list", params: { pad: "x".repeat(70 * 1024) } }),
    ).catch((err) => ({ status: null, reset: true, code: err.code ?? err.message }));
    let bigBody = null;
    try {
      bigBody = JSON.parse(big.body);
    } catch {
      /* reported by the check below */
    }
    check(
      "64KB body cap enforced with a readable error",
      bigBody?.id === 7 && /request too large: 71 KB is over the 64 KB limit/.test(bigBody?.error?.message ?? ""),
      JSON.stringify(big).slice(0, 200),
    );
    const bigWhiteboard = await rpc(handshake, "orchestrator.whiteboard_update", {
      runId: "run-execute-chat",
      action: "replace",
      title: "Large map",
      summary: "s".repeat(70 * 1024),
      nodes: [{ id: "only", kind: "topic", title: "Only", x: 0, y: 0 }],
      edges: [],
    });
    check(
      "a whiteboard write over 64 KB is not refused for its size",
      !/request too large/.test(bigWhiteboard.error?.message ?? "") && !bigWhiteboard.parseError,
      JSON.stringify(bigWhiteboard).slice(0, 200),
    );
  } catch (error) {
    // A reset connection alone does not say whether the app died or only
    // dropped the socket; the home with its log is removed below.
    console.error(
      `  app at the failure: ${app.exitCode !== null || app.signalCode !== null ? `exited (code ${app.exitCode}, signal ${app.signalCode})` : "still running"}`,
    );
    try {
      const log = fs.readFileSync(path.join(HOME, "logs", "main.log"), "utf8");
      console.error(`  last lines of the app's main.log:\n${log.split("\n").slice(-40).join("\n")}`);
    } catch {
      console.error("  the app wrote no main.log");
    }
    throw error;
  } finally {
    // Launch the binary directly and await its exit: killing Electron's Node
    // CLI wrapper leaves the app writing into the directory being removed.
    const forceStop = setTimeout(() => {
      console.log("  note: the app did not quit within 5 s of SIGTERM; killed");
      forced = true;
      app.kill("SIGKILL");
    }, 5_000);
    try {
      app.kill("SIGTERM");
      const ended = await appClosed;
      check("the app quits without crashing", forced || !CRASH_SIGNALS.has(ended.signal), JSON.stringify(ended));
    } finally {
      clearTimeout(forceStop);
    }
    // The main process going is not the app going: Chromium's crash handler
    // and helpers, and the metric streams the app reads, end after it, and
    // until then they can still create files in HOME, which then fails to be
    // removed (ENOTEMPTY). On a loaded runner that takes seconds.
    await appProcessesGone(15_000);
    // A process no listing matched can still let go of its last file a
    // moment after the app exited.
    await removeHome(10_000);
  }

  if (failures > 0) {
    console.log(`\n${failures} agent-socket check(s) FAILED.`);
    process.exit(1);
  }
  console.log("\nAll agent-socket checks PASSED.");
}

main().catch((err) => {
  console.error("ABORT:", err.message);
  process.exit(1);
});
