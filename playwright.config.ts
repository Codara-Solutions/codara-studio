import { defineConfig } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { restoreUserZdotdir, sanitizeElectronViteDevEnv } from "./src/main/env-sanitize";

// Every spec launches Electron with `{ ...process.env, ... }`, so setting this
// here applies it to the whole suite: the app renders its window without
// activating, and a test run stops stealing the desktop from whoever is using
// the machine. Playwright drives the renderer over the debug protocol, which
// never needed OS focus in the first place. See src/main/index.ts.
// Assigned rather than forced, so a debugging run can watch the window with
// SPARK_E2E_BACKGROUND=0 npx playwright test.
process.env.SPARK_E2E_BACKGROUND ??= "1";
// A new workspace opens empty (no Cora, no terminal). Most specs predate that
// and drive the chat and terminal a workspace used to start with, so the suite seeds them
// for them; empty-new-workspace.spec.ts turns it off to cover the real default.
process.env.CODARA_E2E_SEED_TERMINAL ??= "1";
// A test app listening on the Chrome extension's ports would answer the
// user's own browser in place of their Codara. The spec that covers the link
// turns it back on, on a port of its own.
process.env.CODARA_CHROME_LINK ??= "0";
// The menus list the tmux sessions of the default server: an empty folder keeps
// the user's own out of a run.
process.env.TMUX_TMPDIR = tmpdir();
// Fixed euro rate (and no ECB request) so the euro amounts specs assert on do
// not move with the day's rate. src/main/fx-rate.ts reads it.
process.env.CODARA_FX_RATE ??= "1.25";

// On Linux the run's windows open on a private Xvfb display instead of the
// desktop (scripts/virtual-display.cjs). The runner starts it while loading
// this file; workers load it again and inherit the same display. When none can
// be started on a Linux desktop, the run refuses rather than show every spec's
// window (CI, CODARA_TEST_ALLOW_VISIBLE=1 or SPARK_E2E_BACKGROUND=0 go ahead).
const { keepTestAppOffDesktop } = require("./scripts/virtual-display.cjs") as {
  keepTestAppOffDesktop: (env?: NodeJS.ProcessEnv) => string | null;
};
keepTestAppOffDesktop();

// A run started from a Codara pane inherits the pane's environment, and the
// test app must see what a plain terminal would give it instead:
// - electron-vite's dev wiring: ELECTRON_RENDERER_URL alone makes the test
//   app load the live `npm run dev` renderer instead of out/renderer.
// - CODARA_HOME_DIR / SPARK_HOME_DIR outrank a spec's SPARK_USER_DATA_DIR
//   and boot the test app on the real ~/.codarastudio.
// - The agent socket, hook RPC and pane ids address the live app, so a child
//   the test app spawns outside pty-manager would report into it.
// - A CLAUDE_CONFIG_DIR / GROK_HOME / CODEX_HOME inside a Codara home is one
//   of the user's managed accounts, which a test app with a fixture home
//   takes for the personal login.
// - ZDOTDIR names the outer instance's zsh integration dir.
// Specs that pin any of these set them after the spread, so theirs win.
const codaraHomes = [process.env.CODARA_HOME_DIR, process.env.SPARK_HOME_DIR, join(homedir(), ".codarastudio")]
  .map((home) => home?.trim())
  .filter((home): home is string => !!home)
  .map((home) => resolve(home));
for (const key of ["CLAUDE_CONFIG_DIR", "GROK_HOME", "CODEX_HOME"]) {
  const value = process.env[key]?.trim();
  if (value && codaraHomes.some((home) => resolve(value).startsWith(home + sep))) {
    delete process.env[key];
  }
}
for (const key of [
  "CODARA_HOME_DIR",
  "SPARK_HOME_DIR",
  "SPARK_AGENT_SOCKET",
  "SPARK_AGENT_TOKEN",
  "SPARK_AGENT_PANE_ID",
  "SPARK_HOOK_URL",
  "SPARK_HOOK_TOKEN",
  "SPARK_PANE_ID",
  "SPARK_PANE_SOCKET",
  "SPARK_PANE_TOKEN",
]) {
  delete process.env[key];
}
sanitizeElectronViteDevEnv(process.env);
restoreUserZdotdir(process.env);

// A test app left on the default CLI homes adopts this machine's own Claude
// Code, Codex and Grok logins as Account 1 and runs real Cora turns on the
// user's subscription (and can read or write the login Keychain item). Every
// run gets empty homes of its own and no Keychain, unless a live suite asked
// for the real accounts. Specs that pin a home themselves still win.
const liveAccountSuite = [
  "SPARK_E2E_CLAUDE_LIVE",
  "CODARA_E2E_PI_MANAGER_LIVE",
  "CODARA_E2E_PI_WORKER_LIVE",
].some((key) => process.env[key] === "1");
if (!liveAccountSuite) {
  const cliHomes = mkdtempSync(join(tmpdir(), "codara-e2e-cli-homes-"));
  process.on("exit", () => rmSync(cliHomes, { recursive: true, force: true }));
  for (const [key, name] of [
    ["CLAUDE_CONFIG_DIR", "claude"],
    ["CODEX_HOME", "codex"],
    ["GROK_HOME", "grok"],
  ] as const) {
    const home = join(cliHomes, name);
    mkdirSync(home);
    process.env[key] = home;
  }
  process.env.CODARA_DISABLE_KEYCHAIN = "1";
}

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  fullyParallel: false,
  // One worker: each spec file boots a real Electron app; parallel workers
  // stack several apps on the machine at once, which both floods the screen
  // with windows and pushes slow flows past the 30s test timeout.
  workers: 1,
  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
