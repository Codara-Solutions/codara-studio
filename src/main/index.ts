import "./appimage-launch-boot";
import "./feedback/admin-env";
import "./spawn-census";
import * as nodeModule from "node:module";
import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  dialog,
  globalShortcut,
  nativeImage,
  ipcMain,
  net,
  powerMonitor,
  type WebContents,
} from "electron";
import { flushMainLog, logMain, logMainSync, mainLogPath } from "./file-log";
import { markFirstWindowCreated, markRendererNotReady, markRendererReady } from "./renderer-readiness";
import { errorBoundaryLogEntry } from "@shared/error-boundary";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fsp, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  broadcastGitRemoteUpdated,
  getLoadedScheduler,
  getLoadedSessionSearch,
  getMemoryItems,
  isMemoryItemsLoaded,
  registerIpc,
  setTrayHook,
} from "./ipc";
import { isTrustedOnSender, registerTrustedMainWindow } from "./main-window-trust";
import { onMainWebContentsDestroyed } from "./main-window-teardown";
import * as pty from "./pty-manager";
import * as fsWatcher from "./fs-watcher";
import { disposeAllConnections } from "./remote/connections";
import { homedir, totalmem } from "node:os";
import { ensureCodaraHomeSync, codaraHome } from "./codara-home";
import { describeMainThreadBeforeQuit, startCrashReporterEarly, startDiagnostics } from "./diagnostics";
import { setEventLoopProbeHidden } from "./diagnostics/event-loop-probe";
import { flush, loadSettings, loadState } from "./storage";
import {
  flushPreferences,
  getPreferenceCached,
  loadPreferences,
} from "./preferences-store";
import { flushNotificationCenter, registerMainWindow, startNotifications } from "./notify";
import { setSeededRoots } from "./fs-sandbox";
import { getEnrichedPath } from "./path-reconstruction";
import { startHookRpc, stopHookRpc } from "./hook-rpc";
import { setIntegrationBootPass, writeIntegrationFiles } from "./agent-launch-integration";
import { readSparkBuiltinOptOuts, withCodaraStudioGrokBlock } from "./mcp-installer";
import { setManagedGrokConfigTransform } from "./orchestration/cli-account-homes";
import { registerPreviewBridge } from "./preview-bridge";
import { routeGuestPopups } from "./guest-popups";
import { isFreshPartition } from "../shared/browser-partition";
import { openLinkFromApp } from "./open-link";
import { onHeldTerminalOp, registerTerminalBridge } from "./terminal-bridge";
import {
  registerDesktopCommandBridge,
  requestDesktopNewTerminal,
  requestDesktopOpenPath,
} from "./desktop-command-bridge";
import {
  DESKTOP_COMMAND_SOCKET_NAME,
  startDesktopCommandSocket,
  type DesktopCommandSocket,
} from "./desktop-command-socket";
import { retryPendingAgentTerminalCleanups } from "./agent-terminal-lifecycle";
import { registerPreviewInput } from "./preview-input";
import { registerPreviewCdpSessions } from "./browser/preview-cdp";
import { startEmulationRelease } from "./browser/emulation-release";
import { subscribeToEvents } from "./orchestration/event-log";
import { registerPreviewTargets } from "./browser/preview-target";
import { forwardGuestChords } from "./browser/guest-chords";
import { registerAgentDelivery } from "./agent-delivery-live";
import { startKeepAwake } from "./keep-awake";
import { startServers } from "./servers";
import { startHookWatcher, stopHookWatcher } from "./hook-watcher";
import { initAgentSessionRegistry, flushAgentSessionRegistry, flushAgentSessionRegistrySync, snapshotAgentSessionsForQuit } from "./agent-session-registry";
import { flushBreadcrumbsSync } from "./diagnostics/breadcrumbs";
import { DEV_RELAUNCH_REQUEST_ENV, MAX_RELAUNCHES_PER_HOUR, RELAUNCH_HISTORY_FILE, relaunchCommand, relaunchPlan } from "./session-loss-relaunch";
import { processStartTime, SESSION_LOSS_KILL_AFTER_MS, SOCKET_WAIT_MS, spawnDetached, unpackedPath, type RelauncherConfig } from "./session-loss-relaunch";
import { sleepingAgentPanes } from "./agent-hibernation";
import { agentProcessForPane, createCodexSessionTracker } from "./codex-session-tracker";
import { createPiSessionTracker } from "./pi-session-tracker";
import { listProcessesWithCommands } from "./owned-process-tree";
import { defaultPersonalCodexHomeDir } from "./orchestration/codex-cli-account-profiles";
import {
  activeTerminalAgentPaneIds,
  disposeAllTerminalAgentWatchers,
  manualTerminalPaneIds,
  noteCodexNotifyInstalled,
  noteHostResume,
  onTerminalAgentReport,
  onTerminalPaneRemoved,
  terminalAgentsMidTurn,
} from "./terminal-agent-notify";
import { flushAgentTurns, persistAgentTurnsAsync } from "./agent-turn-ledger";
import { collectLiveWork, hasLiveWork, quitPromptText, type LiveWork } from "./quit-guard";
import { busyTools } from "./agent-cli-updates/launch-guard";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import {
  acquireLockAfterHandoff,
  armQuitBackstop,
  armQuitStallReport,
  busSocketPath,
  describeSessionSockets,
  describeSlowLock,
  describeUnrequestedQuit,
  displaySocketPath,
  HANDOFF_HOLDER_EXIT_WAIT_MS,
  HANDOVER_QUIT_REASON,
  shouldArmQuitBackstop,
  handoffNonceOf,
  installQuitSignals,
  isProcessAlive,
  readHandoffAnswer,
  readHandoffHolderPid,
  readSingletonLockPid,
  shouldWatchDevParent,
  waitForProcessExit,
  watchParentProcess,
  writeHandoffAnswer,
} from "./app-exit";
import { flushTerminalScrollback, initTerminalScrollback } from "./terminal-scrollback";
import { flushCatchUpStore, flushCatchUpStoreSync } from "./catch-up-ipc";
import {
  isAllowedMainWindowUrl,
  isSameResolvedPath,
  resolveMainWindowAllowlistConfig,
  type NavigationAllowlistConfig,
} from "./navigation-allowlist";
import { E2E_BACKGROUND, hideWindowFromDesktop, revealWindow, isolateE2eFromDesktop } from "./e2e-background";
import { safeUserDataOverride } from "./private-user-data";
import {
  cleanupNativeCliActivePointerArtifacts,
  cleanupRetiredCodexHomeEnvironment,
} from "./orchestration/native-cli-terminal-cleanup";
import {
  startStudioClaudeLoginKeeper,
  startUnifiedAccountMigration,
  unifiedAccountsReady,
} from "./orchestration/unified-account-migration";
import { credentialMirror } from "./orchestration/credential-mirror";
import { decideGpuDrawingAtStartup, gpuDrawingQuitGoingAhead, startGpuDrawingSafetyNet } from "./gpu-drawing";

// Enable Node/Electron V8 bytecode compile cache for dynamically loaded chunks
// and externalized dependencies. Skipped on AppImage (where mount paths vary
// across launches) and when explicitly disabled.
try {
  const enableCompileCache = (
    nodeModule as { enableCompileCache?: (cacheDir?: string) => unknown }
  ).enableCompileCache;
  if (
    !process.env.APPIMAGE &&
    process.env.CODARA_DISABLE_COMPILE_CACHE !== "1" &&
    typeof enableCompileCache === "function"
  ) {
    const cacheHome =
      process.env.CODARA_HOME_DIR?.trim() ||
      process.env.SPARK_HOME_DIR?.trim() ||
      join(homedir(), ".codarastudio");
    enableCompileCache(join(cacheHome, "v8-compile-cache"));
  }
} catch {
  // Compile cache is an optional startup optimization; never block boot.
}

// run-store is heavy (loads the manager protocol and agent-sync transitively).
// ipc.ts dynamically imports it for the same reason — keep startup snappy by
// deferring the resolve until a hook actually fires. The async import is
// cached after the first call.
let runStoreMod: typeof import("./orchestration/run-store") | undefined;
async function getRunStore(): Promise<typeof import("./orchestration/run-store")> {
  runStoreMod ??= await import("./orchestration/run-store");
  return runStoreMod;
}

// Cached handles for lazy-loaded main modules so quit teardown stops and
// flushes only subsystems that actually started, never importing unloaded chunks.
let agentSocketMod: typeof import("./agent-socket") | undefined;
let chromeLinkModCached: typeof import("./browser/chrome") | undefined;
let claudeFollowModCached: typeof import("./claude-follow/claude-follow-service") | undefined;
let gitAutoFetchModCached: typeof import("./git-auto-fetch") | undefined;
let githubPushWatchModCached: typeof import("./github-push-watch") | undefined;
let githubCiWatchModCached: typeof import("./github-ci-watch") | undefined;
let workerModelCatalogModCached: typeof import("./orchestration/worker-model-catalog") | undefined;
let schedulerModCached: typeof import("./orchestration/scheduler") | undefined;
let sessionSearchModCached: typeof import("./session-search/service") | undefined;
let boardNudgeModCached: typeof import("./orchestration/board-nudge") | undefined;
let workflowDriverModCached: typeof import("./orchestration/workflow-driver") | undefined;
let claudeLoginKeeperStarted = false;
let backgroundBootStarted = false;
let backgroundBootFallbackTimer: NodeJS.Timeout | null = null;
let cliUpdatesTimer: NodeJS.Timeout | null = null;
let githubPushWatchTimer: NodeJS.Timeout | null = null;
let runDeferredBackgroundBoot: (() => void) | null = null;

// Account selection used to export a per-account CODEX_HOME. Clear only that
// retired Codara value before any child process can inherit it; every account
// now shares ~/.codex and switching replaces auth.json only. Custom homes
// outside Codara remain untouched.
const retiredCodexHome = cleanupRetiredCodexHomeEnvironment(process.env);
if (retiredCodexHome.removedKeys.length > 0) {
  console.info("[main] cleared retired Codara CODEX_HOME selector");
}

app.setName("Codara Studio");

// Chromium feature flags Codara never uses. Disabling them at startup saves
// ~25-40 MB of idle RAM by preventing background services from spinning up:
//   CalculateNativeWinOcclusion — Win32 occlusion polling for hidden windows
//   HardwareMediaKeyHandling    — global media-key listener
//   MediaSessionService         — system "now playing" integration
// None of these are needed for an editor/terminal UI.
//
// Electron 38+ selects native Wayland automatically in a Wayland session. In
// current Chromium, native Ozone/Wayland and Vulkan surfaces are explicitly an
// unsupported combination. Letting Chromium probe that path was observed to
// disconnect Codara's Wayland event watcher while a workspace swap rapidly
// tears down/recreates xterm WebGL surfaces, killing the *main* process with
// "Fatal Wayland communication error: Broken pipe".
//
// Stay on native Wayland, but use its software compositor by default. On the
// machine that produced the crash, XWayland's Mesa/GBM process also crashes at
// startup, so forcing X11 merely trades one unstable graphics backend for
// another. Software compositing avoids both driver paths, while xterm already
// has a tested DOM-renderer fallback when WebGL is unavailable. Explicit x11
// and non-Wayland sessions remain untouched. People can opt back into the
// native hardware path in Settings (waylandHardwareAcceleration, with a
// safety net that turns it off after a GPU crash), and
// CODARA_WAYLAND_HARDWARE_ACCELERATION wins over that either way
// (src/shared/gpu-drawing.ts).
isolateE2eFromDesktop();
const requestedOzonePlatform = app.commandLine.getSwitchValue("ozone-platform").toLowerCase();
const isWaylandSession = process.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland";
const usesNativeWayland =
  isWaylandSession &&
  requestedOzonePlatform !== "x11" &&
  requestedOzonePlatform !== "headless";
const disabledChromiumFeatures = new Set(
  app.commandLine
    .getSwitchValue("disable-features")
    .split(",")
    .map((feature) => feature.trim())
    .filter(Boolean),
);
for (const feature of [
  "CalculateNativeWinOcclusion",
  "HardwareMediaKeyHandling",
  "MediaSessionService",
  "AutofillServerCommunication",
  "Translate",
  "OptimizationHints",
  "MediaRouter",
  "DialMediaRouteProvider",
  "GlobalMediaControls",
  "InterestFeedContentSuggestions",
  "BackForwardCache",
]) {
  disabledChromiumFeatures.add(feature);
}
if (usesNativeWayland) {
  // Vulkan controls compositor/raster Vulkan. The other two prevent ANGLE
  // (used by xterm's WebGL renderer) from selecting Vulkan behind the GL API.
  disabledChromiumFeatures.add("Vulkan");
  disabledChromiumFeatures.add("DefaultANGLEVulkan");
  disabledChromiumFeatures.add("VulkanFromANGLE");

  // Chromium can still instantiate (and log from) its Vulkan implementation
  // while probing the available Wayland backends even with the Vulkan feature
  // disabled. Pin ANGLE explicitly so both the probe and actual WebGL contexts
  // use the native OpenGL/EGL path. Do not apply this on X11, Windows, or macOS.
  app.commandLine.removeSwitch("use-gl");
  app.commandLine.removeSwitch("use-angle");
  app.commandLine.appendSwitch("use-gl", "angle");
  app.commandLine.appendSwitch("use-angle", "gl");
}
app.commandLine.removeSwitch("disable-features");
app.commandLine.appendSwitch("disable-features", [...disabledChromiumFeatures].join(","));
// Adaptive low-RAM profile (<= 8 GiB hosts): bound Chromium HTTP/media disk caches.
if (totalmem() <= 8 * 1024 ** 3) {
  if (!app.commandLine.hasSwitch("disk-cache-size")) {
    app.commandLine.appendSwitch("disk-cache-size", "67108864");
  }
  if (!app.commandLine.hasSwitch("media-cache-size")) {
    app.commandLine.appendSwitch("media-cache-size", "33554432");
  }
}

// Surface any uncaught error in main so renderer-side "everything goes black"
// crashes show up in the dev console instead of dying silently.
process.on("uncaughtException", (err) => {
  console.error("[main] uncaughtException", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[main] unhandledRejection", reason);
});

const requestedUserDataDir = process.env.SPARK_USER_DATA_DIR;
const safeUserDataDir = safeUserDataOverride(requestedUserDataDir);
if (safeUserDataDir) {
  app.setPath("userData", safeUserDataDir);
} else if (requestedUserDataDir?.trim()) {
  // codaraHome also reads this legacy override. Remove a rejected value so
  // neither Chromium credentials nor Codara state can be written into Git.
  delete process.env.SPARK_USER_DATA_DIR;
  console.error("[privacy] Ignored SPARK_USER_DATA_DIR inside a Git repository.");
}
// After the userData override above: the decision reads the Codara home.
const gpuDrawing = decideGpuDrawingAtStartup(usesNativeWayland);
if (!gpuDrawing.hardware) {
  // This is a pre-ready API. Calling it here ensures Chromium never creates
  // a hardware context in the GPU process whose Wayland/Vulkan surface
  // teardown killed the app.
  app.disableHardwareAcceleration();
}
if (process.platform === "win32") {
  // Windows only displays native toasts for an AppUserModelID it can resolve
  // (registered Start-Menu shortcut). "com.codara.app" is only registered by
  // the packaged installer — in an unpackaged dev run Windows silently drops
  // every Notification.show() under that id, so fall back to the exe path,
  // which Electron's docs prescribe for development.
  app.setAppUserModelId(app.isPackaged ? "com.codara.app" : process.execPath);
}

// Every exit Studio makes itself goes through here, so its reason is on disk
// before the process ends and the quit handler can tell it from an exit
// Electron started on its own (describeUnrequestedQuit in app-exit.ts).
let studioExitReason: string | null = null;
function exitWithReason(reason: string): void {
  studioExitReason = reason;
  logMainSync("lifecycle", `${reason}: exiting (pid ${process.pid})`);
  app.exit(0);
}

// Single-instance lock: a second launch should focus the existing window, not
// spin up a rival process that writes the SAME spark-state.json / preferences /
// userData concurrently (a real risk after a sleep-freeze when the user, seeing
// a dead-looking window, relaunches while the old process is still limping).
// Behind SPARK_ALLOW_MULTI=1 so a developer can run a packaged build
// alongside a dev instance. `ownsSingleInstanceLock` gates the whenReady body
// below so a lost lock exits cleanly even if 'ready' still fires before
// app.quit() lands.
//
// An instance whose window cannot load (a dead dev server, a boot that gave
// up) would otherwise hold the lock forever, so the holder answers each
// newcomer through the hand-off file (app-exit.ts): when it is broken it
// quits, and the newcomer waits for the lock instead of quitting.
const handoffNonce = randomUUID();
const lockHolderBefore = process.env.SPARK_ALLOW_MULTI === "1" ? null : readSingletonLockPid(app.getPath("userData"));
const lockRequestedAt = Date.now();
let ownsSingleInstanceLock =
  process.env.SPARK_ALLOW_MULTI === "1" ||
  app.requestSingleInstanceLock({ codaraHandoff: handoffNonce });
const slowLock = describeSlowLock({
  ms: Date.now() - lockRequestedAt,
  owned: ownsSingleInstanceLock,
  holderPid: lockHolderBefore,
  holderAlive: lockHolderBefore !== null && isProcessAlive(lockHolderBefore),
});
if (slowLock) logMainSync("lifecycle", `${slowLock} (pid ${process.pid})`);
const lockHandoff: Promise<boolean> | null = ownsSingleInstanceLock
  ? null
  : acquireLockAfterHandoff({
      requestLock: () => app.requestSingleInstanceLock({ codaraHandoff: handoffNonce }),
      readAnswer: () => readHandoffAnswer(app.getPath("userData"), handoffNonce),
    });
// A launch that lost the lock never gets `ready` on macOS (Electron emits
// will-finish-launching, then nothing), so it acts on the hand-off without
// waiting for it: it exits when the holder keeps the lock, and on macOS,
// once the holder has handed the lock over and gone, it starts again as a
// fresh launch that macOS does finish. Elsewhere the whenReady body goes on.
void lockHandoff?.then(async (owned) => {
  if (!owned) {
    console.warn("[single-instance] the running instance kept the lock; quitting");
    const answer = readHandoffAnswer(app.getPath("userData"), handoffNonce) ?? "no answer";
    exitWithReason(`a new launch found Studio running, which kept the single-instance lock (its answer: ${answer})`);
    return;
  }
  console.warn("[single-instance] the running instance handed the lock over");
  if (process.platform !== "darwin") return;
  const holder = readHandoffHolderPid(app.getPath("userData"), handoffNonce);
  if (holder) await waitForProcessExit(holder, HANDOFF_HOLDER_EXIT_WAIT_MS);
  app.releaseSingleInstanceLock();
  app.relaunch();
  exitWithReason("the running instance handed the single-instance lock over: relaunching as a fresh launch");
});
if (process.env.SPARK_ALLOW_MULTI !== "1") {
  app.on("second-instance", (_event, _argv, _cwd, additionalData) => {
    onSecondInstance(handoffNonceOf(additionalData));
  });
}
// Before `ready`: Chromium launches its GPU and network processes by then,
// and Crashpad records only the processes launched after it starts.
if (ownsSingleInstanceLock) startCrashReporterEarly();
// Recorded before anything can reparent this process.
const bootParentPid = process.ppid;
// Taken out of the environment, so a build started from one of Studio's
// terminals never answers to the dev launcher of this one.
const devRelaunchRequestFile = process.env[DEV_RELAUNCH_REQUEST_ENV]?.trim() || null;
delete process.env[DEV_RELAUNCH_REQUEST_ENV];

const isDev = !app.isPackaged;
// On win32 use the .ico; on macOS/Linux use .png — icon.ico fails to load on
// macOS in dev, which would prevent Tray creation and strand the process.
const iconFile = process.platform === "win32" ? "icon.ico" : "icon.png";
const windowIcon = app.isPackaged
  ? join(process.resourcesPath, `build/${iconFile}`)
  : join(__dirname, `../../build/${iconFile}`);
// The bare Codara mark on a transparent square — the menu-bar/tray source.
// The app icon is an OPAQUE rounded tile now, and the macOS template
// conversion keeps only alpha, so feeding it the tile renders a solid blob.
const trayIconPath = app.isPackaged
  ? join(process.resourcesPath, "build/tray.png")
  : join(__dirname, "../../build/tray.png");

let mainWindow: BrowserWindow | null = null;
let desktopCommandSocket: DesktopCommandSocket | null = null;
// Tray + background-running state (Feature: "close to tray"). `isQuitting`
// flips true only on an explicit Quit (tray menu / before-quit) so the window
// `close` handler knows to actually close instead of hiding to the tray.
let isQuitting = false;
let tray: Tray | null = null;

// `mainWindow` keeps pointing at a window that went away on its own (a lost
// Wayland connection, a closed window on the way to quit), and reading
// `webContents` from a destroyed BrowserWindow throws. Timers, quit steps and
// async callbacks go through this instead.
function liveMainWebContents(): WebContents | null {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return null;
  const wc = win.webContents;
  return wc.isDestroyed() ? null : wc;
}

pty.setShellBusySink((change) => liveMainWebContents()?.send("pty:shell-busy", change));

function sendWindowState(win: BrowserWindow): void {
  if (win.webContents.isDestroyed()) return;
  win.webContents.send("window:state-changed", {
    maximized: win.isMaximized(),
  });
}

type HostResumeReason = "resume" | "unlock-screen" | "window-visible";

function notifyRenderersOfHostResume(reason: HostResumeReason): void {
  const payload = { reason, at: Date.now() };
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    win.webContents.send("terminal:host-resumed", payload);
  }
}

type TerminalPauseReason = "lock-screen" | "suspend" | "window-hidden";

function pauseTerminalDelivery(reason: TerminalPauseReason): void {
  const count = pty.pauseAllForHostSuspend();
  if (count > 0) logMain("power", `${reason}: buffered ${count} terminal session(s)`);
}

// Bring the main window back from the tray (or recreate it if it was somehow
// destroyed). On Windows we re-show the taskbar button that hide-to-tray hid.
function showMainWindow(): void {
  // A macOS launch waiting to relaunch after a hand-off holds the lock before
  // `ready`, so a third launch reaches here first; its fresh launch opens the
  // window, and createWindow() would throw before `ready`.
  if (!app.isReady()) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (process.platform === "win32") mainWindow.setSkipTaskbar(false);
  revealWindow(mainWindow);
}

// ── Renderer liveness + crash recovery ────────────────────────────────────
// The "frozen/blank window after sleep" symptom is a Chromium renderer/GPU
// process that died (or wedged) across a suspend/resume cycle. Since every PTY
// lives in the MAIN process, reloading the renderer re-hydrates the UI from
// localStorage: panes with a live PTY reattach (spawn returns attached and the
// tail replays), panes whose PTY died get the boot-once resume. So a reload is
// nearly-free crash recovery — the machinery below decides WHEN to reload.
let healthPingSeq = 0;
const pendingPongs = new Map<number, () => void>();
ipcMain.on("app:health-pong", (e, nonce: number) => {
  // Only the trusted main frame answers liveness pings. A pong from anything
  // else (a navigated-away document, a preview guest) must not stand in for the
  // real renderer's liveness, so it is dropped like every other privileged
  // sender. The real preload only pongs after the document commits, by which
  // point the sender is trusted, so this never suppresses a genuine pong.
  if (!isTrustedOnSender(e, "app:health-pong")) return;
  const resolve = pendingPongs.get(nonce);
  if (resolve) {
    pendingPongs.delete(nonce);
    resolve();
  }
});

// Send a ping and resolve true only if the renderer echoes the nonce within the
// timeout. A crashed renderer short-circuits to false; a wedged one (JS main
// thread blocked — it can't run preload's pong listener) simply times out.
function pingRenderer(timeoutMs = 2000): Promise<boolean> {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return Promise.resolve(false);
  const wc = win.webContents;
  if (wc.isCrashed()) return Promise.resolve(false);
  const nonce = ++healthPingSeq;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingPongs.delete(nonce);
      resolve(ok);
    };
    pendingPongs.set(nonce, () => finish(true));
    try {
      wc.send("app:health-ping", nonce);
    } catch {
      finish(false);
      return;
    }
    // A test double (or a future same-process transport) can answer during
    // send(). Do not arm a timeout after that synchronous success.
    if (!settled) {
      timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref();
    }
  });
}

let recoveryTimestamps: number[] = [];
let lastRecoveryAt = 0;
// Pending unresponsive→force-recover timer (single window, so module-scoped).
let unresponsiveTimer: NodeJS.Timeout | null = null;
let unresponsiveTimerOwner: WebContents | null = null;
const RECOVERY_DEDUPE_MS = 1500;
const RECOVERY_BUDGET = 3;
const RECOVERY_WINDOW_MS = 60_000;

function clearUnresponsiveRecoveryTimer(owner?: WebContents): void {
  if (owner && unresponsiveTimerOwner !== owner) return;
  if (!unresponsiveTimer) return;
  clearTimeout(unresponsiveTimer);
  unresponsiveTimer = null;
  unresponsiveTimerOwner = null;
}

// Recover a dead/wedged renderer by reloading it. Rapid duplicate calls (e.g.
// forcefullyCrashRenderer → render-process-gone) are de-duped within a short
// window. If reloads exceed the budget over RECOVERY_WINDOW_MS, the renderer is
// crash-looping — destroy and recreate the whole window instead.
function recoverRenderer(reason: string): void {
  // Recovery can be triggered by a power-resume ping or process-gone before
  // Electron emits `responsive`. Never let the old renderer's grace timer
  // survive that recovery: its callback resolves `mainWindow` at fire time,
  // so it could otherwise crash the freshly reloaded/recreated renderer.
  clearUnresponsiveRecoveryTimer();
  const now = Date.now();
  if (now - lastRecoveryAt < RECOVERY_DEDUPE_MS) return; // recovery already in flight
  lastRecoveryAt = now;
  const win = mainWindow;
  if (!win || win.isDestroyed()) {
    logMain("recover", `window gone (${reason}); recreating`);
    mainWindow = null;
    createWindow();
    return;
  }
  const wc = win.webContents;
  // Null main's renderer sink for every PTY BEFORE reload: reload() keeps the
  // same webContents object, so without this a surviving PTY reattaches to a
  // blank xterm. Detaching makes the next pty.spawn replay the raw tail (the
  // `previouslyDetached` branch in pty-manager), repainting live panes.
  try {
    pty.detachForWebContents(wc);
  } catch {
    /* ignore */
  }
  recoveryTimestamps = recoveryTimestamps.filter((t) => now - t < RECOVERY_WINDOW_MS);
  recoveryTimestamps.push(now);
  if (recoveryTimestamps.length > RECOVERY_BUDGET) {
    logMain("recover", `recovery budget exceeded (${reason}); recreating window`);
    recoveryTimestamps = [];
    try {
      win.destroy();
    } catch {
      /* ignore */
    }
    mainWindow = null;
    createWindow();
    return;
  }
  logMain("recover", `reloading renderer (${reason})`);
  try {
    wc.reload();
  } catch {
    try {
      win.destroy();
    } catch {
      /* ignore */
    }
    mainWindow = null;
    createWindow();
  }
}

// ── Renderer boot watchdog ─────────────────────────────────────────────────
// The recovery reload above can land on a page that LOADS but never finishes
// BOOTING — index.html paints its splash, but the app module graph never
// executes (classic case: the Vite dev server wedged/died during system sleep,
// so module requests hang; the user sees the "Codara Studio" breathing-square
// splash forever). The renderer answers health pings from the preload in that
// state, so ping-based recovery never fires. Instead: App.tsx sends
// `app:renderer-ready` once React has mounted; every main-frame load arms a
// timer, and if ready doesn't arrive in time we escalate — reload retries
// first, then (packaged) a full app relaunch, i.e. exactly the manual
// quit-and-restart the user does by hand today, or (dev) an explanatory dialog,
// since relaunching cannot revive a dead external dev server.
const BOOT_WATCHDOG_MS = 25_000;
const RELAUNCHED_FLAG = "--spark-boot-relaunch";
let bootWatchdog: NodeJS.Timeout | null = null;
let bootFailures = 0;
// Set when the boot ladder ran out (the dialog below), cleared when React
// mounts. A second launch then replaces this instance instead of focusing it.
let bootGaveUp = false;
// `app:renderer-ready` is document-load scoped. React StrictMode, HMR, and
// overlapping component teardown can all deliver the same ready signal more
// than once; only the first one for the current WebContents load may flush
// cleanup retries or print a boot line.
let rendererReadyForCurrentLoad = false;
// Terminal and preview ops wait on this instead of sending into a window that
// cannot hear them yet (renderer-readiness.ts).
markRendererNotReady();
ipcMain.on("app:renderer-ready", (e) => {
  // Same gate as the health pong: only the trusted main frame may disarm the
  // boot watchdog. App.tsx sends this after React mounts, which only happens
  // once the allowlisted document has committed, so the real signal is always
  // trusted; a forged ready from an untrusted document cannot silence the
  // watchdog.
  if (!isTrustedOnSender(e, "app:renderer-ready")) return;
  if (rendererReadyForCurrentLoad) return;
  rendererReadyForCurrentLoad = true;
  markRendererReadyUnlessTestGate();
  if (bootWatchdog) {
    clearTimeout(bootWatchdog);
    bootWatchdog = null;
  }
  bootFailures = 0;
  bootGaveUp = false;
  // A run-owned terminal cleanup may have stopped its PTY while the previous
  // renderer was reloading, then retained the tab ownership after the bridge
  // timed out. React is mounted again now, so retry those exact pending
  // destroys immediately instead of waiting for their backoff timer.
  retryPendingAgentTerminalCleanups();
  logMain("boot", "renderer ready");
  runDeferredBackgroundBoot?.();
});

// Under test only (SPARK_E2E_BACKGROUND=1): with CODARA_E2E_READY_GATE set,
// ops stay held for a mounted window until that file exists, so
// test-agent-socket.cjs can send terminal.list before the window counts as
// ready on any machine, however fast it boots.
function markRendererReadyUnlessTestGate(): void {
  const gate = E2E_BACKGROUND && !app.isPackaged ? process.env.CODARA_E2E_READY_GATE : undefined;
  if (!gate) {
    markRendererReady();
    return;
  }
  const deadline = Date.now() + 120_000;
  const poll = (): void => {
    if (!rendererReadyForCurrentLoad) return; // a new document took over
    if (existsSync(gate) || Date.now() > deadline) markRendererReady();
    else setTimeout(poll, 50);
  };
  poll();
}

function onBootFailure(reason: string): void {
  // The renderer entry itself is untrusted; the ladder below cannot fix that and
  // reportRendererEntryRejected already named the cause and told the user.
  if (rendererEntryRejected) return;
  // Already quitting: a reload or a dialog now only gets in the quit's way.
  if (isQuitting) return;
  bootFailures += 1;
  logMain("boot", `renderer failed to boot (${reason}); failure #${bootFailures}`);
  if (bootFailures <= 2) {
    recoverRenderer(`boot-failure:${reason}`);
    return;
  }
  // Reloads aren't fixing it. Automate the user's manual remedy.
  if (app.isPackaged && !process.argv.includes(RELAUNCHED_FLAG)) {
    logMain("boot", "escalating to full app relaunch");
    app.relaunch({ args: [...process.argv.slice(1), RELAUNCHED_FLAG] });
    // Skip quit-path cleanup semantics on purpose: nothing useful is running.
    exitWithReason("the renderer kept failing to boot: relaunching the app");
    return;
  }
  logMain("boot", "relaunch unavailable (dev mode or already relaunched); surfacing dialog");
  bootFailures = 0; // let the user retry after dismissing
  bootGaveUp = true;
  // One dialog at a time; the ladder may come round again while it is open.
  if (bootDialogOpen) return;
  bootDialogOpen = true;
  void showMessageBoxWithoutBlocking({
    type: "error",
    title: "Codara Studio couldn't finish loading",
    message: "Codara Studio couldn't finish loading",
    detail: app.isPackaged
      ? "The app failed to boot repeatedly. Please quit and start it again; if this persists, check <spark home>/logs/main.log."
      : "The renderer loaded but the app never booted. In dev mode this usually means the Vite dev server died (e.g. during system sleep). Restart `npm run dev`.",
  }).finally(() => {
    bootDialogOpen = false;
  });
}
let bootDialogOpen = false;

// A message box with no parent window is [NSAlert runModal] on macOS, async
// or not: the main thread blocks while it is open, so a termination signal,
// the dev launcher watch and a second launch never reach this process (#170:
// a relaunched instance whose boot ladder gave up ignored SIGTERM for 30 s
// and more). Attached to the window it is a sheet, which does not block. Not
// showErrorBox either, which blocks everywhere. Resolves null when nothing
// was shown or the window went away under it, never rejects.
function showMessageBoxWithoutBlocking(
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue | null> {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (!parent) {
    if (process.platform === "darwin") {
      logMain("lifecycle", `no window to attach "${options.title ?? options.message}" to: not showing it`);
      return Promise.resolve(null);
    }
    return dialog.showMessageBox(options).catch(() => null);
  }
  revealWindow(parent);
  // A sheet whose window is destroyed may never settle; callers keep a
  // one-at-a-time flag that must not stick.
  let onClosed = (): void => undefined;
  const closed = new Promise<null>((resolve) => {
    onClosed = () => resolve(null);
    parent.once("closed", onClosed);
  });
  return Promise.race([dialog.showMessageBox(parent, options), closed])
    .catch(() => null)
    .finally(() => {
      if (!parent.isDestroyed()) parent.removeListener("closed", onClosed);
    });
}

// The window can no longer show the app: the boot ladder gave up, the entry
// fails its own allowlist, or a boot failure is still unrecovered.
function rendererCannotBoot(): boolean {
  return bootGaveUp || rendererEntryRejected || (bootFailures > 0 && !rendererReadyForCurrentLoad);
}

function onSecondInstance(nonce: string | null): void {
  const userData = app.getPath("userData");
  // Already on its way out (cleanup in flight): the newcomer waits for the lock.
  if (cleanupRan || forcedQuitReason) {
    if (nonce) writeHandoffAnswer(userData, nonce, "quitting");
    return;
  }
  if (rendererCannotBoot()) {
    // Decided before the quit drains the live work it would count.
    quitBackstopWanted = shouldArmQuitBackstop({
      reason: HANDOVER_QUIT_REASON,
      windowCannotLoad: true,
      liveWork: hasLiveWork(currentLiveWork()),
      promptOpen: quitPrompt !== null,
    });
    if (nonce) writeHandoffAnswer(userData, nonce, "quitting");
    quitWithoutPrompt(HANDOVER_QUIT_REASON);
    return;
  }
  if (nonce) writeHandoffAnswer(userData, nonce, "focused");
  showMainWindow();
}

// ── Renderer-entry self-check ──────────────────────────────────────────────
// Set when the URL we load the renderer from does not pass the SAME navigation
// allowlist the privileged-IPC sender gate keys off (see the load site in
// createWindow). That is fail-closed, never a bypass: the gate denies every
// privileged channel, so the UI paints and then does nothing. But it is silent,
// and none of the watchdog's remedies below can repair it: a reload commits the
// same URL and a relaunch re-resolves the same install path, so the ladder
// would just cycle reload/reload/relaunch/dialog roughly every 75s while
// blaming the renderer. When this is set we name the real cause once and stand
// the ladder down.
let rendererEntryRejected = false;

function reportRendererEntryRejected(
  rendererUrl: string,
  entryPath: string,
  config: NavigationAllowlistConfig,
): void {
  rendererEntryRejected = true;
  const offender = rendererUrl.startsWith("file:") ? (entryPath.match(/[%#?]/) || [])[0] : undefined;
  const cause = !rendererUrl.startsWith("file:")
    ? `the dev renderer URL is not the http origin the allowlist was configured with (ELECTRON_RENDERER_URL=${config.devServerUrl ?? "unset"})`
    : offender
      ? `the install path contains a literal "${offender}", which a file: URL round-trip does not survive`
      : "the resolved renderer entry is not the path the allowlist was configured with";
  logMain("security", `renderer entry FAILS its own navigation allowlist: ${cause}`);
  logMain("security", `renderer entry url=${rendererUrl}`);
  logMain("security", `renderer entry path=${entryPath}`);
  logMain(
    "boot",
    "boot watchdog stood down: reloading or relaunching cannot fix a renderer entry the allowlist rejects",
  );
  // Off the load path so a modal never blocks the navigation we are starting.
  const notify = setTimeout(() => {
    void showMessageBoxWithoutBlocking({
      type: "error",
      title: "Codara Studio can't trust its own window",
      message: "Codara Studio can't trust its own window",
      detail:
        `The app's renderer entry does not pass its navigation allowlist, so every privileged action is blocked and the window will not work.\n\n` +
        `Cause: ${cause}.\n\n` +
        (offender ? `Fix: reinstall or move Codara Studio to a path with no "${offender}" character in it.\n\n` : "") +
        `Details are in ${join(codaraHome(), "logs", "main.log")}.`,
    });
  }, 0);
  notify.unref?.();
}

function armBootWatchdog(): void {
  if (rendererEntryRejected) return;
  if (bootWatchdog) clearTimeout(bootWatchdog);
  bootWatchdog = setTimeout(() => {
    bootWatchdog = null;
    // The renderer may legitimately still be loading a slow dev rebuild, but
    // 25s without a mounted React tree is a hang, not a slow boot.
    onBootFailure("watchdog-timeout");
  }, BOOT_WATCHDOG_MS);
  bootWatchdog.unref();
}

// Tell the renderer a quit is starting, BEFORE we kill any PTY. IPC is delivered
// to the renderer in send order, so this lands before the pty:exit events that
// disposeAllGraceful produces — letting the renderer mark teardown and NOT
// deactivate running agents' restore pointers as their shells die (which would
// drop the boot-once resume and reopen panes as plain shells). Best-effort.
function signalRendererBeforeQuit(activeAgentPaneIds?: string[]): void {
  const wc = liveMainWebContents();
  if (!wc) return;
  try {
    wc.send("app:before-quit", {
      activeAgentPaneIds: activeAgentPaneIds ?? activeTerminalAgentPaneIds(),
      authoritative: activeAgentPaneIds !== undefined,
    });
  } catch {
    /* renderer already gone; the pagehide path covers it */
  }
}

// powerMonitor 'resume' handler (debounced by a settle delay at the call site).
// Two jobs: (1) tell the renderer about PTYs the OS silently killed during
// sleep so agent panes can auto-resume; (2) reload the window if it came back
// unresponsive.
async function onSystemResume(): Promise<void> {
  try {
    const swept = pty.sweepDeadSessions();
    if (swept.length) logMain("power", `resume: swept ${swept.length} dead pty session(s): ${swept.join(", ")}`);
    else logMain("power", "resume: all pty sessions alive");
  } catch (err) {
    logMain("power", `resume: pty sweep failed: ${(err as Error).message}`);
  }
  const alive = await pingRenderer();
  logMain("power", `resume: renderer ping ${alive ? "ok" : "FAILED"}`);
  if (!alive) recoverRenderer("resume-ping-failed");
}

// Remove the tray icon entirely (called when keepRunningInBackground is toggled
// off). Safe to call even when no tray exists.
function destroyTray(): void {
  tray?.destroy();
  tray = null;
}

// Create the system tray icon + menu so the app stays reachable while running
// in the background. Idempotent and best-effort: tray creation can throw on
// some Linux setups (no system tray), so a failure is logged and never blocks
// boot — the app simply runs without a tray there.
// Convert the colored app icon into a macOS menu-bar template image: every
// pixel goes black with its alpha preserved, and the image is marked as a
// template so the system tints it white on dark menu bars and dark on light
// ones — matching the monochrome treatment of the surrounding status icons.
// Ships 1x and 2x representations so retina menu bars stay sharp.
function menuBarTemplateImage(
  source: Electron.NativeImage,
): Electron.NativeImage {
  const out = nativeImage.createEmpty();
  for (const scaleFactor of [1, 2]) {
    const size = 18 * scaleFactor;
    const bitmap = source.resize({ width: size, height: size }).toBitmap();
    for (let i = 0; i < bitmap.length; i += 4) {
      bitmap[i] = 0;
      bitmap[i + 1] = 0;
      bitmap[i + 2] = 0;
    }
    out.addRepresentation({
      scaleFactor,
      width: size,
      height: size,
      buffer: nativeImage
        .createFromBitmap(bitmap, { width: size, height: size })
        .toPNG(),
    });
  }
  out.setTemplateImage(true);
  return out;
}

function ensureTray(): void {
  if (tray) return;
  try {
    // Build a properly-sized tray image. The raw icon.png is the full app icon
    // (1024×1024 on macOS), which the system tries to scale itself — resulting
    // in blurry or oversized rendering. Explicitly resize to 18×18 for the
    // macOS menu bar (Win32 uses the path directly; the taskbar notification
    // area handles DPI scaling on its own).
    // macOS/Linux draw the bare transparent mark (falling back to the app
    // icon if the asset is missing); win32 keeps the colored .ico.
    let source = nativeImage.createFromPath(trayIconPath);
    if (source.isEmpty() || process.platform === "win32") {
      source = nativeImage.createFromPath(windowIcon);
    }
    let trayImage = source;
    if (process.platform === "darwin") {
      trayImage = menuBarTemplateImage(source);
    } else if (process.platform !== "win32") {
      trayImage = source.resize({ width: 18, height: 18 });
    }
    tray = new Tray(trayImage);
    tray.setToolTip("Codara Studio");
    const menu = Menu.buildFromTemplate([
      {
        label: "Quit Codara Studio",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    if (process.platform === "darwin") {
      // No setContextMenu on macOS — with one attached, LEFT click also opens
      // the menu and the "click" event never fires. Left click shows the app;
      // the menu (Quit only) pops on right click.
      tray.on("click", showMainWindow);
      tray.on("right-click", () => tray?.popUpContextMenu(menu));
    } else {
      tray.setContextMenu(menu);
      tray.on("click", showMainWindow);
    }
  } catch (err) {
    console.warn("[main] failed to create tray:", err);
  }
}

// Kept so the quit guard can tell, synchronously, that a quit is the update
// restart. The install path always runs after this module has loaded.
let updaterModCached: typeof import("./auto-updater") | undefined;

function registerUpdaterAfterFirstPaint(windowForEvents: BrowserWindow): void {
  // Dev builds load the module too: registerAutoUpdater itself skips update
  // CHECKS when unpackaged but still opens the SSE stream, whose git-push
  // webhook events drive instant fetches for git triggers.
  void import("./auto-updater")
    .then((updater) => {
      updaterModCached = updater;
      updater.setUpdateRestartLiveWork(currentLiveWork);
      return updater.registerAutoUpdater(windowForEvents);
    })
    .catch((err) => console.warn("[main] auto-updater failed to load:", err));
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: "#0e0d0b",
    title: "Codara Studio",
    icon: windowIcon,
    // `titleBarStyle: "hidden"` removes the OS-painted frame so we can draw
    // our own chrome. We used to pair this with `titleBarOverlay` to paint
    // native min/max/close buttons on Windows, but those live in native-
    // pixel space and don't scale with renderer zoom — at lower zoom the
    // gear button slid underneath them. Custom HTML buttons in WindowChrome
    // share the renderer's zoom space, so collisions can't happen.
    titleBarStyle: process.platform === "win32" ? "hidden" : undefined,
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      // The e2e suite alone opts its workspaces into a first terminal (see
      // playwright.config.ts); a real workspace always starts empty.
      additionalArguments: [
        ...(process.env.CODARA_E2E_SEED_TERMINAL === "1" ? ["--codara-e2e-seed-terminal"] : []),
        // The e2e window is shown without focus; its git reads still run.
        ...(E2E_BACKGROUND ? ["--codara-e2e-background"] : []),
      ],
      // Renderer + preload run in a sandboxed OS process; the preload has no
      // Node deps (verified) so flipping this on costs nothing and gives us
      // Chromium's full process isolation. Keep contextIsolation + no
      // nodeIntegration in place — sandbox is the third leg of that stool.
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Enable Electron's <webview> tag so the preview tab kind can host a
      // sandboxed embedded browser with full Chromium controls (back/forward,
      // reload, devtools, capturePage). Without this flag <webview> is inert.
      webviewTag: true,
      // Editor and terminal UI never uses Chromium's Hunspell dictionaries.
      spellcheck: false,
      // Let Chromium freeze/throttle the renderer while the window is hidden.
      // useTerminalSession pauses PTY delivery on document visibility loss and
      // main retains the bounded output backlog, so terminal durability no
      // longer requires every React timer/xterm observer to run in background.
      backgroundThrottling: true,
    },
  });

  const windowForEvents = mainWindow;
  // Read once while the window is alive: the handlers below can run after the
  // window itself is destroyed, when reading the window's WebContents throws.
  const windowContents = windowForEvents.webContents;

  // Wire the privileged-IPC sender gate to this window BEFORE the initial
  // load below. The gate trusts a channel only when the sender is this
  // window's current main frame AND its committed document passed the
  // allowlist; that "committed" flag is maintained from did-navigate, which
  // the initial loadURL at the end of this function fires. Attaching here (pre-load) guarantees
  // the very first committed navigation is observed, so legitimate startup IPC
  // is trusted the moment the renderer can send it, while the fail-closed
  // initial state keeps a forged in-page URL (pushState) from ever qualifying.
  registerTrustedMainWindow(windowForEvents);
  // A new window (macOS recreates it from the dock) has no mounted renderer
  // yet, and a closed one has none at all: terminal and preview ops wait.
  markRendererNotReady();
  // From now on a missing window means it was closed, not that the app is
  // still starting: ops fail at once instead of waiting for one.
  markFirstWindowCreated();
  windowForEvents.once("closed", () => {
    if (mainWindow === windowForEvents || mainWindow === null) markRendererNotReady();
    // Written at once: when Electron ends the app itself it destroys the
    // windows first, and Node is gone right after. Studio's own exits have
    // their line already.
    if (!isQuitting && !studioExitReason) {
      const others = BrowserWindow.getAllWindows().filter((win) => win !== windowForEvents && !win.isDestroyed()).length;
      logMainSync("lifecycle", `main window closed while Studio was not quitting (pid ${process.pid}, other windows: ${others})`);
    }
  });

  windowForEvents.on("maximize", () => sendWindowState(windowForEvents));
  windowForEvents.on("unmaximize", () => sendWindowState(windowForEvents));
  // Chromium can throttle/freeze the renderer as soon as the whole window is
  // minimized or hidden to the tray. Park terminal delivery from main as well
  // as from the renderer's visibility listener, closing the small race before
  // that listener runs (or when a wedged renderer cannot run it at all).
  windowForEvents.on("minimize", () => {
    setEventLoopProbeHidden(true);
    pauseTerminalDelivery("window-hidden");
    void flushTerminalScrollback().catch(() => undefined);
  });
  windowForEvents.on("hide", () => {
    setEventLoopProbeHidden(true);
    pauseTerminalDelivery("window-hidden");
    void flushTerminalScrollback().catch(() => undefined);
  });
  windowForEvents.on("restore", () => {
    setEventLoopProbeHidden(false);
    notifyRenderersOfHostResume("window-visible");
  });
  windowForEvents.on("show", () => {
    setEventLoopProbeHidden(false);
    notifyRenderersOfHostResume("window-visible");
  });

  // Notifications module reads focus state on demand via isFocused(); the
  // registration just hands it the window handle. focus/blur events are not
  // wired here because they aren't needed — the trigger logic queries focus
  // synchronously at notify time.
  registerMainWindow(windowForEvents);

  let firstShowDone = false;
  const showFirstTime = (): void => {
    if (firstShowDone || windowForEvents.isDestroyed()) return;
    firstShowDone = true;
    // Under an e2e run the window renders normally but is invisible to the
    // person at the machine — see hideWindowFromDesktop for why it is done
    // that way and not by hiding or moving the window.
    if (E2E_BACKGROUND) hideWindowFromDesktop(windowForEvents);
    else windowForEvents.show();
    registerUpdaterAfterFirstPaint(windowForEvents);
  };
  windowForEvents.once("ready-to-show", showFirstTime);
  // Some Wayland compositors (COSMIC 1.10) never paint a window that has not
  // been mapped yet, so ready-to-show never fires and the app would run with
  // no window at all. Once the page has loaded, show it anyway.
  windowContents.once("did-finish-load", showFirstTime);

  // Close-to-tray: only hide when the tray actually exists AND the user has
  // opted into background running. The live-tray precondition is a deliberate
  // safety gate: without a tray the user has no escape hatch to the hidden
  // window (observed on macOS when icon.ico fails to load, and on Linux setups
  // with no system tray, where ensureTray() throws and leaves `tray` null). In
  // that case we intentionally do NOT preventDefault — the window closes for
  // real and falls through to window-all-closed, which (when no tray exists)
  // performs a normal quit rather than stranding an invisible, unreachable
  // headless process. The global shortcut + dock activate paths can re-create a
  // window, but a tray is the reliable always-visible re-entry point, so we
  // require it before going headless. On Windows we also drop the taskbar
  // button so the hidden window doesn't linger there.
  // Windows logoff and shutdown: the same no-prompt rule as powerMonitor's
  // "shutdown" on macOS and Linux.
  mainWindow.on("session-end", () => {
    quitWithLiveWorkConfirmed = true;
    quitPrompt?.abort();
  });
  mainWindow.on("close", (e) => {
    if (isQuitting) return; // real quit in flight — let the window close
    // Close-to-tray: the window hides and the app keeps running. On macOS the
    // dock is always a way back, so the tray is not required there; elsewhere
    // a missing tray would strand a headless process, so fall through to a
    // real quit instead.
    if (
      getPreferenceCached("keepRunningInBackground") &&
      (tray || process.platform === "darwin")
    ) {
      e.preventDefault();
      mainWindow?.hide();
      if (process.platform === "win32") mainWindow?.setSkipTaskbar(true);
      return;
    }
    // Background running off: the red button IS quit. Route through app.quit()
    // so before-quit runs the one guarded cleanup (renderer signal, worker
    // drain, PTY flush, store flush, 5s hard-exit fallback) and then closes
    // the window for real. The old two-step self-close raced that cleanup and
    // could leave a torn-down renderer inside a still-open window.
    e.preventDefault();
    app.quit();
  });

  const openLinkFromMainWindow = (url: string) => {
    void openLinkFromApp(url, windowContents);
  };

  // Navigation guard for the privileged main window. The allowlist is derived
  // from the SAME source of truth the loader below uses: the dev server URL in
  // an unpackaged build, and the packaged renderer entry file. Only those two
  // targets may become the document of this webContents (which carries the
  // window.spark preload); everything else is prevented and handed to the
  // link opener instead, which follows the linkOpenTarget preference.
  // Applied to every navigation-ish event, including
  // subframes via will-frame-navigate, so a hostile iframe cannot navigate the
  // top frame to an attacker origin. This does NOT govern preview <webview>
  // guests: they are separate webContents and do not fire these events on the
  // host, so the browser/preview panes keep navigating freely.
  const rendererEntryPath = join(__dirname, "../renderer/index.html");
  const navAllowlistConfig = resolveMainWindowAllowlistConfig({
    isPackaged: app.isPackaged,
    rendererDevUrl: process.env.ELECTRON_RENDERER_URL,
    rendererEntryPath,
  });
  const guardNavigation = (details: Electron.Event, url: string) => {
    if (isAllowedMainWindowUrl(url, navAllowlistConfig)) return;
    details.preventDefault();
    openLinkFromMainWindow(url);
  };
  mainWindow.webContents.on("will-navigate", (details, url) => guardNavigation(details, url));
  mainWindow.webContents.on("will-redirect", (details, url) => guardNavigation(details, url));
  mainWindow.webContents.on("will-frame-navigate", (details) =>
    guardNavigation(details, details.url),
  );

  // Deny-by-default hardening for embedded <webview> guests (preview/browser
  // panes). The guest must never inherit Node or the privileged main-window
  // preload: the only preload it may carry is the inspector preload, attached
  // via the tag's `preload` attribute. Any other preload (notably the
  // window.spark preload) is stripped, so a repointed guest cannot re-expose
  // the privileged API. We do not preventDefault the attach itself: that would
  // break the legitimate preview feature; we only sanitize its web preferences.
  const inspectorPreloadPath = join(__dirname, "../preload/inspector-preload.js");
  // The load-bearing hardening is stripping any non-inspector preload from
  // `webPreferences.preload`: Electron 43 builds the guest's WebPreferences from
  // this object at attach time, so deleting a smuggled preload here is what
  // actually keeps the privileged window.spark preload out of the guest.
  // The nodeIntegration / nodeIntegrationInSubFrames / contextIsolation writes
  // below only reaffirm Electron's own defaults for a webview guest (node off,
  // isolation on); they are defense in depth, not the mechanism. We do NOT
  // newly toggle sandbox here: that would change the guest's process model.
  mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    // A guest runs in the default session or in a logged-out tab's own
    // in-memory partition. Any other name could be a `persist:` one that
    // writes to disk or is shared with something else, and dropping the
    // attribute would put a tab meant to be logged out into the user's
    // signed-in session, so such a guest is refused.
    if (params.partition && !isFreshPartition(params.partition)) {
      logMain("security", `refused a browser tab in partition ${JSON.stringify(params.partition)}`);
      event.preventDefault();
      return;
    }
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    // Force same-origin policy back on: a guest must never run with web
    // security disabled. BrowserPane sets no `disablewebsecurity` today, so this
    // only guards against a future/repointed guest requesting it.
    webPreferences.webSecurity = true;
    const requestedPreload = webPreferences.preload;
    if (requestedPreload && !isSameResolvedPath(requestedPreload, inspectorPreloadPath)) {
      delete webPreferences.preload;
    }
    // Belt-and-suspenders: also clear the `preload` attribute surfaced in
    // params. In Electron 43 the guest's preload is taken from webPreferences
    // (stripped above), so this params write does not itself change what loads;
    // it is kept only so the two views of the attach can never disagree and
    // mislead a future reader. `allowpopups` is intentionally left as BrowserPane
    // sets it: window.open from a guest is routed by routeGuestPopups (see the
    // web-contents-created handler), so it cannot open a privileged window.
    const attrPreload = params.preload;
    if (attrPreload) {
      let attrPath = "";
      try {
        attrPath = attrPreload.startsWith("file:") ? fileURLToPath(attrPreload) : attrPreload;
      } catch {
        attrPath = "";
      }
      if (!attrPath || !isSameResolvedPath(attrPath, inspectorPreloadPath)) {
        delete params.preload;
      }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openLinkFromMainWindow(url);
    return { action: "deny" };
  });

  onMainWebContentsDestroyed(windowContents, {
    clearUnresponsiveTimer: clearUnresponsiveRecoveryTimer,
    detachTerminals: pty.detachForWebContents,
    disposeWatchers: fsWatcher.disposeForWebContents,
  });

  // Renderer process crash (the "everything goes black" symptom, classically
  // triggered by a GPU/renderer death across a Windows sleep/resume cycle).
  // Auto-recover by reloading — PTYs live in main, so the reloaded page
  // re-hydrates and reattaches/resumes each pane. 'clean-exit' is our own
  // reload/destroy, so don't fight it.
  windowContents.on("render-process-gone", (_e, details) => {
    clearUnresponsiveRecoveryTimer(windowContents);
    markRendererNotReady();
    logMain("crash", `renderer process gone: ${details.reason} (exitCode ${details.exitCode})`);
    if (details.reason === "clean-exit") return;
    recoverRenderer(`render-process-gone:${details.reason}`);
  });
  // Renderer wedged (JS main thread blocked). Give it a grace period to recover
  // on its own; if it's still stuck, force a crash (→ render-process-gone →
  // reload). Cleared the moment it becomes responsive again.
  windowContents.on("unresponsive", () => {
    logMain("crash", "renderer unresponsive");
    if (unresponsiveTimer) return;
    const owner = windowContents;
    unresponsiveTimerOwner = owner;
    unresponsiveTimer = setTimeout(() => {
      if (unresponsiveTimerOwner !== owner) return;
      unresponsiveTimer = null;
      unresponsiveTimerOwner = null;
      // Never let a delayed callback belonging to an old window crash the
      // replacement renderer created by an earlier recovery.
      if (liveMainWebContents() !== owner) return;
      logMain("crash", "renderer still unresponsive after grace; forcing recovery");
      try {
        // Fires render-process-gone(reason:'crashed'), which recovers. If it
        // throws (already gone), recover directly.
        owner.forcefullyCrashRenderer();
      } catch {
        recoverRenderer("unresponsive-timeout");
      }
    }, 5000);
    unresponsiveTimer.unref();
  });
  windowContents.on("responsive", () => {
    clearUnresponsiveRecoveryTimer(windowContents);
  });
  // Boot watchdog: arm on this window's own main-frame document navigations,
  // and only those. did-start-loading is frame-tree-wide, so a preview
  // <webview>'s embedder-side iframe attach fires it a moment AFTER the app has
  // already booted and sent its one `app:renderer-ready` (that signal is
  // document-scoped and sent at most once per load) — the late arm is therefore
  // undisarmable and reloads the renderer every BOOT_WATCHDOG_MS forever.
  // Same-document navigations (hash, pushState) never re-run the module graph,
  // so they get no watchdog either. Arming at navigation start rather than
  // finish is still deliberate: it covers a dev-server/module request that hangs
  // forever, and stops did-finish-load from arming a stale watchdog after the
  // renderer already signalled ready. The initial loadURL, recoverRenderer's
  // reload, and dev-server full reloads are all cross-document main-frame
  // navigations, so all of them still arm.
  windowContents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    rendererReadyForCurrentLoad = false;
    markRendererNotReady();
    armBootWatchdog();
    // Pane overlays are document state with no restore path.
    agentSocketMod?.closeAllPaneOverlays();
    // So are Explorer watches: the new document arms the roots it shows, and a
    // root it no longer shows would otherwise stay watched until the window
    // closes.
    fsWatcher.disposeForWebContents(windowContents);
  });
  // The page itself failed to load (dead dev server, missing asset). Retry via
  // the same escalation ladder after a short delay — an immediate reload against
  // a dead server would just fail again in a tight loop.
  windowContents.on(
    "did-fail-load",
    (_e, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 /* ERR_ABORTED: reload/navigation race */) return;
      logMain("boot", `main frame failed to load: ${errorCode} ${errorDescription}`);
      if (bootWatchdog) {
        clearTimeout(bootWatchdog);
        bootWatchdog = null;
      }
      const retry = setTimeout(() => onBootFailure(`did-fail-load:${errorCode}`), 2000);
      retry.unref();
    },
  );
  mainWindow.webContents.on("preload-error", (_e, preloadPath, error) => {
    console.error("[main] preload error", preloadPath, error);
  });
  mainWindow.webContents.on("console-message", (details) => {
    const entry = errorBoundaryLogEntry(details.level, details.message);
    if (entry) logMain("error-boundary", entry);
  });

  // The renderer entry is loaded through loadURL(pathToFileURL(...)) rather than
  // loadFile() deliberately. loadFile builds its URL with the legacy
  // url.format(), which does NOT percent-escape a literal "%" in the path, while
  // the allowlist's fileURLToPath DECODES "%NN", so an install directory
  // containing a literal "%" round-trips to a different path and the app's own
  // entry fails its own allowlist. pathToFileURL escapes it ("%" -> "%25"), so
  // the round-trip is exact and such an install boots normally.
  //
  // Then prove it: run the EXACT string we are about to commit through the same
  // predicate the sender gate keys off. Checking the literal URL rather than
  // re-deriving one leaves no gap between what we load and what we validated.
  const rendererUrl =
    isDev && process.env.ELECTRON_RENDERER_URL
      ? process.env.ELECTRON_RENDERER_URL
      : pathToFileURL(rendererEntryPath).href;
  if (!isAllowedMainWindowUrl(rendererUrl, navAllowlistConfig)) {
    reportRendererEntryRejected(rendererUrl, rendererEntryPath, navAllowlistConfig);
  }
  mainWindow.loadURL(rendererUrl);
}

app.whenReady().then(async () => {
  // Lost the single-instance lock: another Codara Studio owns it. Unless that
  // one said it is quitting and then let go, bail before doing any startup
  // work or opening a window.
  if (!ownsSingleInstanceLock) {
    // The hand-off handler above exits or relaunches this process.
    if (!(await lockHandoff) || process.platform === "darwin") return;
    ownsSingleInstanceLock = true;
    startCrashReporterEarly();
  }

  // macOS bounces an app into the Dock and activates it on launch even when it
  // opens no visible window. "accessory" keeps the process out of the Dock and
  // out of the activation queue entirely, so a test run leaves no trace on the
  // desktop at all.
  if (E2E_BACKGROUND && process.platform === "darwin") {
    app.setActivationPolicy("accessory");
  }

  ensureCodaraHomeSync();
  const preferencesPromise = loadPreferences().catch(() => null);
  startGpuDrawingSafetyNet();
  // The crash and freeze black box: before anything slow runs, so a freeze
  // during startup is caught, and before the window, so Crashpad watches it
  // on a first run too.
  startDiagnostics();
  logMain(
    "boot",
    `app start pid=${process.pid} packaged=${app.isPackaged} relaunched=${process.argv.includes(RELAUNCHED_FLAG)}`,
  );
  // Chromium installed its signal handlers before ready, so this makes ours
  // the last installed. Only once: see app-exit.ts.
  installQuitSignals(onQuitSignal);
  // `npm run dev`: the electron-vite process that spawned us also serves the
  // renderer. Once it is gone the window can never load again, so go too
  // rather than hold the single-instance lock behind a dead window.
  if (
    shouldWatchDevParent({
      isPackaged: app.isPackaged,
      rendererUrl: process.env.ELECTRON_RENDERER_URL,
      parentPid: bootParentPid,
    })
  ) {
    logMain("lifecycle", `dev mode: watching the launcher (pid ${bootParentPid})`);
    watchParentProcess({
      parentPid: bootParentPid,
      currentParentPid: () => process.ppid,
      isAlive: (pid) => isProcessAlive(pid),
      onGone: (reason) => quitWithoutPrompt(`dev launcher ${reason}`),
    });
  }
  if (!gpuDrawing.hardware) {
    logMain("boot", `graphics backend=wayland-software (source=${gpuDrawing.source})`);
  } else if (usesNativeWayland) {
    logMain("boot", "graphics backend=wayland-hardware (Vulkan disabled, ANGLE=OpenGL)");
  }

  // Codara's hooks, its MCP server and Codex's notify program reach only the
  // sessions Codara starts, on their command line. First take back what
  // earlier builds wrote into the user's own CLI configs (exact Codara
  // entries only, with a backup), then write the per-launch files; the
  // cleanup runs first so the user's own Codex notify, restored by it, is
  // the one the injected notify chains to. SPARK_CODEX_NOTIFY=0 leaves the
  // notify program out.
  setManagedGrokConfigTransform((source) =>
    withCodaraStudioGrokBlock(source, !readSparkBuiltinOptOuts().has("grok")),
  );
  setIntegrationBootPass(
    (async () => {
      try {
        const [settings, { watchStudioToolsInOtherApps }, { runGlobalConfigCleanup }] = await Promise.all([
          loadSettings(),
          import("./builtin-mcp-actions"),
          import("./global-config-cleanup"),
        ]);
        watchStudioToolsInOtherApps(settings);
        await runGlobalConfigCleanup({ keepMcpEntries: settings.studioToolsInOtherApps === true });
      } catch (err) {
        console.warn("[main] global config cleanup failed:", err);
      }
      try {
        const keep = await import("./browser/chrome/keep-agents-in-chrome");
        const summary = await writeIntegrationFiles({
          codexNotify: process.env.SPARK_CODEX_NOTIFY !== "0",
          separateBrowserTools: await keep.separateBrowserToolsGuardForLaunch().catch(() => null),
        });
        noteCodexNotifyInstalled(summary.codexNotify);
        // The pane mailbox's hooks once the Claude Code version is read, not awaited; never under e2e (the host's version).
        if (process.env.SPARK_E2E_BACKGROUND === undefined) void import("./claude-mailbox-gate-live").then((gate) => gate.claudeMailboxGate.check()).catch((err) => console.warn("[main] claude mailbox gate failed:", err));
        // A browser server added in the Capability Center is off for the
        // next session too.
        const { onAgentAssetsChanged } = await import("./agent-sync");
        onAgentAssetsChanged(() => void keep.applyKeepAgentsInChrome().catch(() => undefined));
      } catch (err) {
        console.warn("[main] agent integration files failed:", err);
      }
      try {
        // The interpreter Cora's Pi processes use: on macOS the main binary
        // run as node puts a Dock tile up for every `codara-pane` call.
        const [{ electronAsNodeInterpreter }, { writePaneHelperFiles }] = await Promise.all([
          import("./orchestration/pi-runtime-electron"),
          import("./pane-helper"),
        ]);
        await writePaneHelperFiles({ nodePath: electronAsNodeInterpreter() });
      } catch (err) {
        console.warn("[main] pane helper files failed:", err);
      }
    })(),
  );

  // Warm the enriched-PATH cache. Electron from Finder/Dock/Explorer inherits
  // a sparse PATH that doesn't include npm-global, nvm, scoop, etc. The first
  // call sources the user's login shell (or reads the Windows registry) and
  // caches the result; later PTY spawns and binary lookups read the cached
  // value synchronously via getCachedEnrichedPath(). Fire-and-forget: we
  // don't block startup; pre-warm callers just see process.env.PATH until
  // the lookup finishes, which is fine.
  void getEnrichedPath().catch((err) =>
    console.error("[main] path enrichment failed:", err),
  );

  // Start the JSON-RPC agent socket as early as possible so its env vars are
  // populated before pty-manager spawns its first session (user terminal or
  // worker pane). Failures here are non-fatal: Codara itself works without
  // the socket; sub-agents just won't be able to dial back in.
  try {
    agentSocketMod = await import("./agent-socket");
    await agentSocketMod.startAgentSocket();
  } catch (err) {
    console.error("[main] failed to start agent socket", err);
  }

  // Resolve durable PR-import transactions before any renderer/phone can
  // issue a competing import and before the filesystem sandbox snapshots its
  // workspace roots. Recovery is repair-only: it never calls GitHub, checks
  // out code, creates/starts Cora, or treats restart as user consent.
  // Skip importing the heavy PR-workspace module when no active journal exists.
  try {
    const prJournalActiveDir = join(codaraHome(), "transactions", "github-pr-import", "active");
    const prJournalEntries = await fsp.readdir(prJournalActiveDir).catch(() => null);
    if (prJournalEntries && prJournalEntries.length > 0) {
      const { recoverGitHubPullRequestImports } = await import(
        "./github-pull-request-workspace"
      );
      await recoverGitHubPullRequestImports();
    }
  } catch (err) {
    console.warn("[main] pull-request import recovery failed:", err);
  }

  // Seed the fs sandbox allowlist from saved workspaces BEFORE registering
  // IPC. The renderer's own ui:setAllowedRoots push (App.tsx) only fires
  // AFTER FileTree/ChatComposer mount and call fs:list / fs:setWatchRoot
  // (effects fire bottom-up: child effects run before parent effects).
  // The seed is kept in its own list inside fs-sandbox.ts so renderer pushes
  // can't accidentally shrink it during boot. The renderer still owns the
  // live workspaceRoots list for runtime add/remove.
  try {
    const state = await loadState();
    const roots = state.workspaces
      .flatMap((w) => [w.cwd, ...(w.extraFolders ?? [])])
      .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0);
    setSeededRoots(roots);
  } catch (err) {
    console.error("[main] failed to seed fs sandbox roots:", err);
  }

  registerIpc();
  // Accounts: migrate an earlier build's registry once, project the Active
  // accounts and start the credential mirror. Every account handler
  // registered above awaits this pass, so it must start before any of them
  // can run, which is why it follows registerIpc() synchronously.
  void startUnifiedAccountMigration();
  // The live Claude login gets one refresher ahead of Claude Code and Cora,
  // so the two never race for its single-use refresh token.
  startStudioClaudeLoginKeeper();
  claudeLoginKeeperStarted = true;
  // A plain `claude` in other terminals follows the active account, set up
  // only by an installed app (claude-follow/claude-follow.ts).
  void import("./claude-follow/claude-follow-service")
    .then((mod) => {
      claudeFollowModCached = mod;
      if (!isQuitting) mod.startClaudeFollow(unifiedAccountsReady());
    })
    .catch((err) => console.warn("[main] claude follow failed to start:", err));
  // Earlier builds installed a copy of Pi of their own under the Codara
  // home. Cora now runs the user's Pi (or the bundled one) and nothing
  // reads that copy any more.
  void import("./orchestration/pi-runtime-install")
    .then(({ retiredPiRuntimeRoot }) =>
      import("node:fs/promises").then((fsp) =>
        fsp.rm(retiredPiRuntimeRoot(), { recursive: true, force: true }),
      ),
    )
    .catch(() => undefined);
  // One-time tidy-up after the retired "Active account in your terminal"
  // feature: delete the pointer symlinks and generated env.sh it kept under
  // <codara-home>/cli/active/. Once they are gone this is a no-op, and
  // anything unrecognized in that directory is left alone and logged.
  void cleanupNativeCliActivePointerArtifacts(codaraHome())
    .then((result) => {
      for (const refusal of result.refused) {
        console.warn(
          `[main] native CLI pointer cleanup left ${refusal.path} in place: ${refusal.reason}`,
        );
      }
    })
    .catch((err) => {
      console.error("[main] native CLI pointer cleanup failed:", err);
    });
  // Give the IPC layer a handle on ensureTray/destroyTray so the
  // preferences:set handler can react to keepRunningInBackground changes
  // without creating a circular import (index → ipc is safe; ipc → index
  // would cycle).
  setTrayHook({ ensure: ensureTray, destroy: destroyTray });
  // Re-enable the phone Remote Access listener when the user left the
  // setting on. Read from the async preferences load so cold boot avoids a
  // redundant synchronous file read, and skip the hyperswarm import when off.
  void preferencesPromise
    .then((prefs) => {
      if (prefs?.remoteAccessEnabled === true) {
        return import("./remote-access/production")
          .then(({ initRemoteAccessAtBoot }) => initRemoteAccessAtBoot())
          .catch((err) => console.warn("[main] remote access boot init failed:", err));
      }
      return undefined;
    })
    .catch((err) => console.warn("[main] remote access boot check failed:", err));
  registerPreviewBridge();
  registerTerminalBridge();
  onHeldTerminalOp((event) =>
    logMain(
      "terminal-bridge",
      event.phase === "held"
        ? `held ${event.op} until the window is ready`
        : `held ${event.op} ${event.heldMs} ms, ${
            event.phase === "copy" ? "answered from main's copy" : event.phase === "sent" ? "sent to the window" : "gave up"
          }`,
    ),
  );
  // Non-fatal: Studio's own chords work without it, and a desktop script that
  // cannot connect falls back to typing the key.
  if (process.platform === "linux") {
    registerDesktopCommandBridge();
    void startDesktopCommandSocket({
      socketPath: join(codaraHome(), DESKTOP_COMMAND_SOCKET_NAME),
      newTerminal: requestDesktopNewTerminal,
      openPath: (target) => requestDesktopOpenPath(target, { home: homedir, codaraHome }),
    })
      .then((socket) => {
        desktopCommandSocket = socket;
      })
      .catch((err) => console.warn("[main] desktop command socket unavailable:", err));
  }
  // Every preview guest gets its DevTools protocol session (and console and
  // network recording) as Chromium attaches it; the computer-use executor
  // binds announced guests to their tabs.
  registerPreviewCdpSessions();
  registerPreviewTargets();
  registerAgentDelivery();
  registerPreviewInput();
  startEmulationRelease({ subscribeToEvents, onTerminalAgentReport, onTerminalPaneRemoved });

  // Hook RPC server for sub-agents (big-bet "Hook contract for sub-agents to
  // self-report"). Starts before createWindow so the very first worker pty
  // sees SPARK_HOOK_* env vars in pty-manager.spawn(). Failures here MUST NOT
  // block startup — if the port bind fails for any reason, we log loudly and
  // continue; sub-agents will fall back to regex-tail detection. The
  // onStateReport handler dynamically imports run-store so we don't pay its
  // module-load cost on cold start unless a worker actually phones in.
  try {
    const { port } = await startHookRpc({
      onStateReport: (report) => {
        void (async () => {
          try {
            const runStore = await getRunStore();
            runStore.applyHookStateReport(report);
          } catch (err) {
            console.warn("[main] hook RPC apply threw:", err);
          }
        })();
      },
    });
    console.log(`[main] hook RPC listening on 127.0.0.1:${port}`);
  } catch (err) {
    console.warn("[main] hook RPC failed to start:", err);
  }

  // Pane → session-identity registry, fed by SessionStart hook events. Must
  // be initialized (persisted map loaded) BEFORE the hook watcher below
  // replays its boot backlog, so backlog records merge newest-wins against
  // the previous run instead of racing an empty map. The broadcast lands in
  // the renderer as `agentSession:started` so live panes track `/clear` and
  // `/resume` id changes the moment they happen.
  try {
    await initAgentSessionRegistry({
      dir: codaraHome(),
      log: (line) => logMain("restore", line),
      broadcast: (rec) => {
        liveMainWebContents()?.send("agentSession:started", rec);
      },
    });
  } catch (err) {
    console.warn("[main] agent-session registry failed to init:", err);
  }
  codexSessionTracker.start();
  piSessionTracker.start();
  // Saved terminal output, replayed into panes the renderer restores. Loads
  // its index in the background; the first restore request waits for it.
  void initTerminalScrollback().catch((err) => {
    console.warn("[main] terminal scrollback store failed to init:", err);
  });

  // CLI hook ingestion watcher (big-bet "CLI hook ingestion — free
  // observability"). The installer (called earlier in app.whenReady) drops
  // codara-hook.py into ~/.claude/settings.json; the watcher consumes the
  // resulting JSON files from <spark-home>/hooks/. Started AFTER IPC + the
  // hook RPC so dispatching events into run-store can immediately fan out
  // to renderer listeners.
  try {
    await startHookWatcher();
  } catch (err) {
    console.warn("[main] hook watcher failed to start:", err);
  }

  // Wait for the async preferences cache started at boot so the window `close`
  // handler can read keepRunningInBackground synchronously via getPreferenceCached().
  await preferencesPromise;

  createWindow();
  // Defer agent turn ledger load off the pre-window critical path using async I/O.
  setImmediate(() => {
    if (isQuitting) return;
    void persistAgentTurnsAsync(join(codaraHome(), "agent-turns.json")).catch((err) =>
      console.warn("[main] agent turn ledger load failed:", err),
    );
  });
  startServers();
  void import("./browser/chrome")
    .then((mod) => {
      chromeLinkModCached = mod;
      if (!isQuitting) mod.startChromeLink();
    })
    .catch((err) => console.warn("[main] chrome link failed to start:", err));
  startKeepAwake();

  // System sleep/wake handling. On suspend, checkpoint renderer state (its tab
  // tree + scrollback), flush main's stores, and pause PTY delivery into a
  // bounded main-process backlog. Treat lock as the beginning of the vulnerable
  // window too: macOS can lock before the actual suspend event while remote
  // PTYs are still producing final bytes.
  powerMonitor.on("lock-screen", () => pauseTerminalDelivery("lock-screen"));
  // A logout or shutdown must not stall behind the live-work quit prompt.
  powerMonitor.on("shutdown", () => {
    quitWithLiveWorkConfirmed = true;
    quitPrompt?.abort();
  });
  powerMonitor.on("suspend", () => {
    logMain("power", "system suspend");
    pauseTerminalDelivery("suspend");
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      try {
        mainWindow.webContents.send("app:checkpoint");
      } catch {
        /* ignore */
      }
    }
    void flushAllStores().catch(() => undefined);
  });
  let resumeTimer: NodeJS.Timeout | null = null;
  powerMonitor.on("resume", () => {
    logMain("power", "system resume");
    // Repair/refit renderer-owned xterms before they acknowledge the pause and
    // drain queued PTY bytes. The delayed sweep below separately handles PTYs
    // the OS killed and a renderer/GPU process that returned wedged.
    notifyRenderersOfHostResume("resume");
    // Restart the terminal-agent quiet windows before the 1s sweep can read
    // the sleep gap as "the agent went silent → finished".
    noteHostResume();
    // fs.watch handles do not always survive a sleep; re-create the credential
    // watchers so a token rotated while asleep is noticed.
    credentialMirror.rearm();
    if (resumeTimer) return; // coalesce duplicate resume events
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      void onSystemResume();
      // A login that lapsed during sleep is renewed before Claude Code and
      // Cora both reach for it on the first request after waking.
      if (claudeLoginKeeperStarted) {
        void import("./orchestration/claude-login-keeper")
          .then((m) => m.nudgeClaudeLoginKeeper())
          .catch(() => undefined);
      }
      // Waking the machine is exactly when remote state is stale: bring every
      // repository's next background fetch forward (short jitter, not now).
      gitAutoFetchModCached?.nudgeGitAutoFetch("resume");
      githubPushWatchModCached?.nudgeGitHubPushWatch();
      // CI that failed while the lid was shut is news now, not at the next
      // tick (up to five minutes after an idle stretch).
      githubCiWatchModCached?.nudgeGitHubCiWatch();
      // Scheduled automations whose time passed during the sleep follow
      // their missed-run policy: one catch-up pass or one skip record.
      const loadedScheduler = schedulerModCached ?? getLoadedScheduler();
      if (loadedScheduler) {
        void loadedScheduler.catchUpScheduledJobs("wake").catch(() => undefined);
      }
    }, 1500);
    resumeTimer.unref();
  });
  // Coming back to the app after a while (alt-tab from a long meeting) is the
  // other "fresh data wanted now" moment. nudge() is a no-op unless the last
  // pass is older than one interval, so ordinary focus churn costs nothing.
  app.on("browser-window-focus", () => {
    gitAutoFetchModCached?.nudgeGitAutoFetch("focus");
  });
  powerMonitor.on("unlock-screen", () =>
    notifyRenderersOfHostResume("unlock-screen"),
  );

  // GPU process death is the classic post-sleep blank-window symptom on Windows
  // (lost graphics context). Reloading re-initialises the WebGL contexts
  // xterm's renderer uses. Ignore non-GPU utility-process deaths — they don't
  // blank the UI and recover on their own.
  app.on("child-process-gone", (_e, details) => {
    if (details.type === "GPU") {
      logMain("crash", `GPU process gone: ${details.reason} (exitCode ${details.exitCode})`);
      recoverRenderer("gpu-process-gone");
    }
  });

  // System tray so the app stays reachable while running in the background
  // (close-to-tray). Only created when the user has opted into background
  // running — without it the tray is just menu-bar clutter with no escape
  // hatch needed. Best-effort — ensureTray() swallows its own failures.
  if (getPreferenceCached("keepRunningInBackground")) ensureTray();

  // Global accelerator to jump straight to the Automations view, even when
  // Codara is hidden in the tray. Mirrors the tray menu's "Open Automations".
  const ok = globalShortcut.register("CommandOrControl+Shift+A", () => {
    showMainWindow();
    mainWindow?.webContents.send("window:open-automations");
  });
  if (!ok) console.warn("[main] failed to register global automations shortcut");

  // Every guest: popups open in Codara's own tabs, chord keys reach the
  // app's shortcuts (browser/guest-chords.ts), and Ctrl+wheel reaches its tab.
  app.on("web-contents-created", (_e, contents) => {
    if (contents.getType() !== "webview") return;
    routeGuestPopups(contents, () => contents.hostWebContents);
    forwardGuestChords(contents);
    // Ctrl+wheel and pinch in a page: Electron only reports them, and the
    // tab applies its own zoom (renderer Preview/BrowserPageZoom.tsx).
    // Electron reports one wheel event twice in the same task, so a task's
    // reports count once.
    let wheelZoom: "in" | "out" | null = null;
    let lastWheelZoom = { at: 0, direction: "in" as "in" | "out" };
    contents.on("zoom-changed", (_event, direction) => {
      // One wheel event is reported twice in a task; a touchpad pinch sends
      // dozens a second, each a whole 10% step, so at most one step per
      // 60 ms in one direction reaches the tab (a turn back always does).
      const now = Date.now();
      if (wheelZoom || (direction === lastWheelZoom.direction && now - lastWheelZoom.at < 60)) return;
      lastWheelZoom = { at: now, direction };
      wheelZoom = direction;
      setImmediate(() => {
        const host = contents.isDestroyed() ? null : contents.hostWebContents;
        if (host && !host.isDestroyed()) host.send("webview:wheel-zoom", { webContentsId: contents.id, direction: wheelZoom });
        wheelZoom = null;
      });
    });
  });

  // Start the four-channel notifier subscription to run-store events. The
  // BrowserWindow getter is already wired by registerMainWindow() inside
  // createWindow(); this kicks off the event subscription. Idempotent.
  startNotifications();

  // Gate non-paint-critical background boot tasks behind app:renderer-ready
  // (with a 2.5s safety fallback timer so headless/E2E or slow boots never
  // stall). Keeping these heavy dynamic imports and scans off the first-paint
  // window cuts startup CPU contention during renderer hydration.
  const underTest = E2E_BACKGROUND || process.env.SPARK_E2E_BACKGROUND !== undefined;
  const devUpdateDir = underTest ? process.env.CODARA_E2E_DEV_UPDATE_DIR : app.getAppPath();
  runDeferredBackgroundBoot = () => {
    if (backgroundBootStarted || isQuitting) return;
    backgroundBootStarted = true;
    if (backgroundBootFallbackTimer) {
      clearTimeout(backgroundBootFallbackTimer);
      backgroundBootFallbackTimer = null;
    }

    // Background auto-fetch + "teammate pushed" alerts. Lazy-imported to keep
    // it out of the eager main bundle; the electron-only probes are injected so
    // the module itself stays electron-free (and unit-testable). Its first pass
    // is delayed ~30s after boot so launch isn't network-heavy.
    void import("./git-auto-fetch")
      .then((m) => {
        gitAutoFetchModCached = m;
        if (isQuitting) return;
        return m.startGitAutoFetch({
          broadcastRemoteUpdated: broadcastGitRemoteUpdated,
          isOnline: () => net.isOnline(),
          idleSeconds: () => {
            try {
              return powerMonitor.getSystemIdleTime();
            } catch {
              return 0;
            }
          },
        });
      })
      .catch((err) => {
        logMain("git-auto-fetch", `failed to start: ${String(err)}`);
      });

    // A dev build has no auto-updater: the status bar says when the folder it
    // runs from is behind its upstream (dev-update-hint.ts). The e2e suite runs
    // a dev build too, visible windows included (SPARK_E2E_BACKGROUND=0), and
    // starts it only for the spec that points it at a generated repository.
    if (!app.isPackaged && devUpdateDir) {
      void Promise.all([import("./dev-update-hint"), import("./git-exec")])
        .then(([m, git]) => {
          if (isQuitting) return;
          return m.startDevUpdateHint({
            packaged: app.isPackaged,
            appDir: devUpdateDir,
            runGit: git.runGit,
            autoFetched: async () =>
              (gitAutoFetchModCached ?? (await import("./git-auto-fetch")))
                .getGitAutoFetchSnapshot()
                .flatMap((repo) => repo.cwds.map((cwd) => ({ cwd, remote: repo.remote }))),
            broadcast: (hint) => {
              for (const window of BrowserWindow.getAllWindows()) {
                if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send("devUpdate:changed", hint);
              }
            },
            log: (line) => logMain("dev-update", line),
            now: () => Date.now(),
          });
        })
        .catch((err) => logMain("dev-update", `failed to start: ${String(err)}`));
    }

    // Keep Claude Code, Codex and Grok up to date (agent-cli-updates/). Off for
    // test launches, so a suite never updates the machine's own tools. Staggered
    // by 15s (its internal 20s delay fires at t = 35s) so it does not collide
    // with dev-update-hint at t = 20s.
    cliUpdatesTimer = setTimeout(() => {
      cliUpdatesTimer = null;
      if (isQuitting) return;
      void import("./agent-cli-updates")
        .then((m) => m.startAgentCliUpdates((line) => logMain("agent-cli-updates", line)))
        .catch((err) => logMain("agent-cli-updates", `failed to start: ${String(err)}`));
    }, 15_000);
    cliUpdatesTimer.unref?.();

    // Agent session search: the local index of agent transcripts. Its first
    // pass waits out the launch and runs on its own low-priority thread.
    void import("./session-search/service")
      .then((m) => {
        sessionSearchModCached = m;
        if (!isQuitting) m.startSessionSearch();
      })
      .catch((err) => {
        logMain("session-search", `failed to start: ${String(err)}`);
      });

    // "A teammate pushed" alerts, sourced from GitHub's Events API so the
    // pusher's identity is read rather than guessed from commit emails. Separate
    // from the fetcher above: that one keeps local git state fresh, this one
    // decides what is worth telling the user about. Staggered by 30s (its
    // internal 20s delay fires at t = 50s) to avoid the t = 20s thundering herd.
    githubPushWatchTimer = setTimeout(() => {
      githubPushWatchTimer = null;
      if (isQuitting) return;
      void import("./github-push-watch")
        .then((m) => {
          githubPushWatchModCached = m;
          if (!isQuitting) m.startGitHubPushWatch({ isOnline: () => net.isOnline() });
        })
        .catch((err) => {
          logMain("github-push-watch", `failed to start: ${String(err)}`);
        });
    }, 30_000);
    githubPushWatchTimer.unref?.();

    // "CI failed on your pull request" alerts (Settings, Git).
    void import("./github-ci-watch")
      .then((m) => {
        githubCiWatchModCached = m;
        if (!isQuitting) m.startGitHubCiWatch();
      })
      .catch((err) => {
        logMain("github-ci-watch", `failed to start: ${String(err)}`);
      });

    // Re-reads the providers' model lists every few hours so a model released
    // while Codara runs appears in the worker list, switched off. Its first pass
    // waits out the launch.
    void import("./orchestration/worker-model-catalog")
      .then((m) => {
        workerModelCatalogModCached = m;
        if (!isQuitting) m.startWorkerModelCatalogRefresh();
      })
      .catch((err) => {
        logMain("worker-model-catalog", `failed to start: ${String(err)}`);
      });

    // Arm automations (cron / interval / folder-watch triggers) and resume any
    // queue items left mid-flight by a previous session. Runs asynchronously
    // after renderer-ready with single-pass boot scanning; dynamic imports keep
    // the heavy orchestration graph out of the eager main bundle.
    // NOTE: these fire only while the app is open.
    void (async () => {
      if (isQuitting) return;
      try {
        // Re-arm manager stages whose linked answer was persisted before the
        // previous process exited. The durable record is claimed idempotently by
        // run-store immediately before the intended stage starts.
        // Through getRunStore, so the quit guard and the quit-time worker drain
        // (which only consult an already loaded run-store) see this session's runs.
        const runStore = await getRunStore();
        // Ensure memory:items-changed broadcast is attached once run-store loads memory-items.
        void getMemoryItems().catch(() => undefined);
        await runStore.withBootRunScan(async () => {
          await runStore.recoverPendingConversationRewinds();
          await runStore.recoverAbandonedActiveRpcQuestions();
          await runStore.recoverOrphanedManagerTurns();
          await runStore.recoverManagerTurnRecoveries();
          await runStore.recoverPendingManagerResumes();
          await runStore.recoverQueuedManagerInputs();
          // Managed runs' workers die with this process and nothing re-arms their
          // exit detection, so an attempt left "running" by the previous session
          // would otherwise stay "running" forever AND wedge the run shut (see
          // startAutopilot's attemptInFlight guard). Must run before the scheduler
          // and the queue below, so both see a coherent world.
          await runStore.recoverOrphanedManagedWorkerAttempts();
          // ...then close out runs whose work was already finished when the process
          // died. Must sit between the attempt recovery (which settles the dead
          // workers this pass reads) and the pause below (which would otherwise
          // park a finished run as "press Resume"). Starts nothing.
          await runStore.completeSettledManagedRunsAfterRestart();
          // ...then park what the restart interrupted. Nothing above re-drives a
          // run any more: relaunching the app never resumes Cora on its own, so
          // every recovery step is repair-only and the user's Resume is the sole
          // way work restarts.
          await runStore.pauseManagedRunsAfterRestart();
        });
      } catch (err) {
        console.warn("[main] pending manager-resume recovery failed:", err);
      }
      if (isQuitting) return;
      try {
        // Looms v2: claim direct-run worker ptys in main (no renderer tab) and
        // settle any direct runs orphaned by the previous session BEFORE the
        // scheduler's resumeLoops re-attaches loop drivers to them.
        const dw = await import("./orchestration/direct-worker");
        dw.installAutomationWorkerSpawnHandler();
        await dw.recoverDirectRuns();
      } catch (err) {
        console.warn("[main] direct-worker recovery failed:", err);
      }
      if (isQuitting) return;
      try {
        // Workflow runs are direct runs that recoverDirectRuns skips: park the
        // ones the previous session left running. Starts nothing.
        const wf = await import("./orchestration/workflow-driver");
        workflowDriverModCached = wf;
        await wf.installWorkflowDriver();
        await wf.recoverWorkflowRuns();
      } catch (err) {
        console.warn("[main] workflow recovery failed:", err);
      }
      if (isQuitting) return;
      // The cap messages the scheduler writes are in euros. Not awaited: a slow
      // ECB must not hold the scheduler back (the built-in rate covers the gap).
      void import("./fx-rate")
        .then(({ refreshFxRate }) => refreshFxRate(codaraHome()))
        .catch((err) => console.warn("[main] euro rate failed to load:", err));
      try {
        const scheduler = await import("./orchestration/scheduler");
        schedulerModCached = scheduler;
        if (!isQuitting) await scheduler.startScheduler();
      } catch (err) {
        console.warn("[main] scheduler failed to start:", err);
      }
      if (isQuitting) return;
      try {
        // Cora Board. Purely event-driven: when cards are queued on a chat's
        // board and that chat's manager is idle, the nudge hands them to the
        // manager. Deliberately does nothing at boot: like the queue above, a
        // restart is not consent to start agents; still-queued cards are picked
        // up on the next board change or user interaction.
        //
        // ORDERING IS LOAD-BEARING: this must start AFTER every recovery pass
        // above (manager-turn recovery, settled-run completion, restart pause,
        // direct-run recovery, scheduler, queue reconcile). The nudge treats a
        // run's first event of the session as a board check; started earlier,
        // recovery's own status events would count as that first event and turn
        // a restart into consent to nudge idle runs with queued cards.
        const boardNudge = await import("./orchestration/board-nudge");
        boardNudgeModCached = boardNudge;
        if (!isQuitting) await boardNudge.startBoardNudge();
      } catch (err) {
        console.warn("[main] board nudge failed to start:", err);
      }
    })();
  };
  if (rendererReadyForCurrentLoad) {
    runDeferredBackgroundBoot();
  } else {
    backgroundBootFallbackTimer = setTimeout(() => {
      backgroundBootFallbackTimer = null;
      runDeferredBackgroundBoot?.();
    }, 2_500);
    backgroundBootFallbackTimer.unref?.();
  }

  // macOS dock-click / app re-activation. In background mode the window still
  // EXISTS while hidden to the tray, so the old "create only if no windows"
  // check did nothing on dock-click — the hidden window stayed hidden. Always
  // re-reveal an existing (possibly hidden) window via showMainWindow(); fall
  // back to creating one if it was genuinely destroyed or never existed. This
  // is the primary "reopen on demand" path on macOS.
  app.on("activate", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
    } else if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Drain every on-disk store before the process goes away. storage.flush()
// covers spark-state.json / spark-settings.json, but preferences-store keeps
// its own independent async write-queue that nothing else flushes — without
// this await a quit can drop the last preference toggle.
async function flushAllStores(): Promise<void> {
  await Promise.all([
    flush(),
    flushPreferences(),
    flushNotificationCenter(),
    // Post-completion bookkeeping (result manifest, memory + lessons ledgers)
    // runs detached from the manager turn that completed the run, so a quit can
    // land while it is still in flight. Only when run-store was already loaded:
    // quitting must not pull the heavy module in just to flush nothing.
    runStoreMod?.flushRunCompletionTails().catch(() => undefined) ?? Promise.resolve(),
    flushTerminalScrollback().catch(() => undefined),
    flushCatchUpStore().catch(() => undefined),
  ]);
}

// The steps after the quit cleanup, written at once: when a process outlives
// its quit, main.log shows how far it got before Chromium's own shutdown.
app.on("will-quit", () => {
  quitStep = "will-quit";
  logMainSync("lifecycle", `will-quit (pid ${process.pid})`);
  flushAgentTurns();
});
app.on("quit", (_event, exitCode) => {
  // Every quit Studio makes either runs its cleanup (before-quit below) or
  // goes through exitWithReason.
  const unrequested = describeUnrequestedQuit({
    beforeQuit: cleanupRan,
    studioExit: studioExitReason,
    platform: process.platform,
    sockets: () => describeSessionSockets({ platform: process.platform, display: usesNativeWayland ? "wayland" : "x11", env: process.env }),
    mainThread: describeMainThreadBeforeQuit,
  });
  if (unrequested) logMainSync("lifecycle", `${unrequested} (pid ${process.pid})`);
  quitStep = "quit";
  logMainSync("lifecycle", `quit (pid ${process.pid}, exit code ${exitCode}): Chromium's shutdown follows`);
  if (unrequested && process.platform === "linux") handOverAfterSessionLoss();
});

// Node stops at the next idle moment, so only synchronous writes land: the
// agent sessions to resume and the breadcrumbs (the stores are written as they
// change). An outside helper then ends a hung shutdown and relaunches Studio
// (session-loss-relaunch.ts).
function handOverAfterSessionLoss(): void {
  const startedAt = Date.now();
  snapshotAgentSessionsForQuit(null);
  flushAgentSessionRegistrySync();
  flushBreadcrumbsSync();
  flushCatchUpStoreSync();
  const plan = relaunchPlan({ env: process.env, isPackaged: app.isPackaged, devRequestFile: devRelaunchRequestFile });
  if (!plan.startHelper) {
    logMainSync("lifecycle", `session lost: agent sessions and breadcrumbs saved in ${Date.now() - startedAt} ms; no helper started (${plan.why}) (pid ${process.pid})`);
    return;
  }
  const sockets = { platform: process.platform, display: usesNativeWayland ? "wayland" : "x11", env: process.env } as const;
  const { command, args } = relaunchCommand({ execPath: process.execPath, argv: process.argv, env: process.env });
  const config: RelauncherConfig = {
    mode: plan.mode,
    pid: process.pid,
    startTime: processStartTime(process.pid),
    killAfterMs: SESSION_LOSS_KILL_AFTER_MS,
    logFile: mainLogPath(),
    historyFile: join(app.getPath("userData"), RELAUNCH_HISTORY_FILE),
    maxPerHour: MAX_RELAUNCHES_PER_HOUR,
    displaySocket: displaySocketPath(sockets),
    busSocket: process.env.DBUS_SESSION_BUS_ADDRESS ? busSocketPath(sockets) : null,
    socketWaitMs: SOCKET_WAIT_MS,
    launch: plan.mode === "spawn" ? { command, args, cwd: process.cwd() } : null,
  };
  const helperPath = unpackedPath(join(__dirname, "session-loss-relauncher.js"));
  try {
    if (plan.devRequestFile) writeFileSync(plan.devRequestFile, JSON.stringify({ helperPath, config: { ...config, mode: "decide", killAfterMs: null, launch: null } }));
  } catch {
    /* scripts/dev.cjs then just ends, as before */
  }
  const helper = spawnDetached(process.execPath, [helperPath, JSON.stringify(config)], { ...process.env, ELECTRON_RUN_AS_NODE: "1" });
  const busUnchecked = process.env.DBUS_SESSION_BUS_ADDRESS && !config.busSocket ? ", session bus not checked (no socket file in its address)" : "";
  const then = plan.mode === "spawn" ? `then relaunches Studio${busUnchecked}` : `no relaunch from it (${plan.why})`;
  logMainSync(
    "lifecycle",
    `session lost: agent sessions and breadcrumbs saved in ${Date.now() - startedAt} ms; ` +
      (helper ? `helper pid ${helper} ends this process if it is still running in ${SESSION_LOSS_KILL_AFTER_MS} ms, ${then}` : "the helper failed to start") +
      ` (pid ${process.pid})`,
  );
}

app.on("window-all-closed", () => {
  // A real quit already owns cleanup via before-quit — never start a second,
  // unbounded teardown here (the old duplicate could hang with no hard-exit
  // fallback, stranding a live process behind a closed window).
  if (isQuitting) return;
  // Close-to-tray: while background running is enabled, the process survives
  // its last window. The window `close` handler hides rather than closes, so
  // this rarely fires; kept as defense in depth so automation timers survive
  // even if a close path slips past the hide. macOS needs no tray (the dock
  // is the way back); elsewhere a missing tray would strand a headless
  // process, so fall through and quit.
  if (
    getPreferenceCached("keepRunningInBackground") &&
    (tray || process.platform === "darwin")
  ) {
    logMain("lifecycle", "every window closed while not quitting: running on in the background");
    return;
  }
  // Last window gone with background running off: quit for real. before-quit
  // runs the full guarded cleanup (worker drain, PTY flush, store flush, 5s
  // hard-exit fallback).
  logMain("lifecycle", "every window closed while not quitting: quitting");
  app.quit();
});

const codexSessionTracker = createCodexSessionTracker({
  codexHome: defaultPersonalCodexHomeDir,
  panes: () => {
    const manual = manualTerminalPaneIds();
    return pty.resourceSnapshot().sessions
      .filter((session) => manual.has(session.id) && !session.remote)
      .map((session) => ({ paneId: session.id, pid: session.pid,
        generationId: session.generationId, nativeCodexProfileId: pty.nativeCodexProfileId(session.id) }));
  },
});

const piSessionTracker = createPiSessionTracker({
  panes: () => {
    const manual = manualTerminalPaneIds();
    return pty.resourceSnapshot().sessions
      .filter((session) => manual.has(session.id) && !session.remote)
      .map((session) => ({ paneId: session.id, pid: session.pid, generationId: session.generationId }));
  },
});

// Electron does NOT await async before-quit listeners, so everything after the
// first await would race process teardown — dropping the final flushAllStores()
// on macOS Cmd+Q, updater quitAndInstall, and OS-initiated quits. Use the
// standard preventDefault pattern: cancel the first quit, run the full async
// cleanup, then quit again (cleanQuit short-circuits the second pass).
let cleanQuit = false;
let cleanupRan = false;
// Set once a quit is allowed to kill live Cora work, so the second before-quit
// pass (and a quit the OS forces at shutdown) never asks twice.
let quitWithLiveWorkConfirmed = false;

// Cora runs with a turn or a worker in flight, and terminal agents in the
// middle of a turn. Memory-only, so before-quit and the update restart gate
// can ask synchronously; run-store is only consulted once it has loaded.
function currentLiveWork(): LiveWork {
  return collectLiveWork(
    runStoreMod?.liveWorkForQuit(),
    terminalAgentsMidTurn(),
    busyTools().map((tool) => AGENT_CLI_LABELS[tool as keyof typeof AGENT_CLI_LABELS] ?? tool),
  );
}

function describeLiveWork(live: LiveWork): string {
  return `${live.chats} chat(s), ${live.automations} automation(s), ${live.workers} worker(s), ${live.terminalAgents.length} terminal agent(s)`;
}

// The live-work prompt, while it is open. Aborting it closes the dialog.
let quitPrompt: AbortController | null = null;
// Why a quit skipped the prompt; set once.
let forcedQuitReason: string | null = null;
// A broken instance handed over to a new launch with no live work: after its
// cleanup an outside watcher ends it if Chromium's shutdown holds it (app-exit.ts).
let quitBackstopWanted = false;
// The last lifecycle step this process reached after its quit cleanup.
let quitStep = "quit cleanup";

// Quits nobody is there to confirm (a termination signal, the dev launcher
// gone, a newer launch replacing a broken window) skip the live-work prompt
// and close an open one. The quit itself is the ordinary guarded cleanup, so
// terminal output and agent sessions are saved as on any quit.
function onQuitSignal(signal: NodeJS.Signals): void {
  quitWithoutPrompt(`received ${signal}`);
}

function quitWithoutPrompt(reason: string): void {
  if (forcedQuitReason) return;
  forcedQuitReason = reason;
  logMain("lifecycle", `${reason}: quitting without the live-work prompt (live: ${describeLiveWork(currentLiveWork())})`);
  quitWithLiveWorkConfirmed = true;
  quitPrompt?.abort();
  isQuitting = true;
  app.quit();
}

// Quitting stops every manager turn, worker and terminal agent in seconds:
// runs come back paused with half-applied edits, and a terminal agent loses
// the turn it was in. Ask first. The check is synchronous and memory-only, so
// it can decide inside before-quit; the question itself is asynchronous, so a
// signal or a second launch still reaches this process while it is open, and
// a yes quits again.
function confirmQuitWithLiveWork(): boolean {
  if (quitWithLiveWorkConfirmed || E2E_BACKGROUND) return true;
  // Restart now on a waiting update restart already answered this.
  if (updaterModCached?.isInstallForced() === true) return true;
  const live = currentLiveWork();
  if (!hasLiveWork(live)) return true;
  askToQuitWithLiveWork(live);
  return false;
}

function askToQuitWithLiveWork(live: LiveWork): void {
  if (quitPrompt) return;
  const restartingForUpdate = updaterModCached?.isInstallRequested() === true;
  const prompt = quitPromptText(live, {
    restartingForUpdate,
    resumesTerminalAgents: getPreferenceCached("restoreAgentSessions") === true,
    keepsTerminalOutput: getPreferenceCached("restoreTerminalOutput") !== false,
  });
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    buttons: [prompt.confirmLabel, prompt.cancelLabel],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: prompt.message,
    detail: prompt.detail,
  };
  const asking = new AbortController();
  quitPrompt = asking;
  // On macOS the prompt needs a window to attach to (a parentless one blocks
  // the main thread, see showMessageBoxWithoutBlocking): open it if closed.
  if (process.platform === "darwin" && (!mainWindow || mainWindow.isDestroyed())) showMainWindow();
  void showMessageBoxWithoutBlocking({ ...options, signal: asking.signal })
    .then((answer) => {
      if (asking.signal.aborted) return;
      // Not answered (nothing shown, or the window went away under it) is a no.
      if (!answer || answer.response !== 0) {
        if (restartingForUpdate) updaterModCached?.cancelInstallRequest();
        return;
      }
      quitWithLiveWorkConfirmed = true;
      isQuitting = true;
      app.quit();
    })
    .finally(() => {
      if (quitPrompt === asking) quitPrompt = null;
    });
}

app.on("before-quit", (event) => {
  if (cleanQuit) return;
  if (!cleanupRan && !confirmQuitWithLiveWork()) {
    event.preventDefault();
    // The tray's Quit flags isQuitting before calling app.quit(); undo it so
    // a later window close hides or quits as it normally would.
    isQuitting = false;
    return;
  }
  // Past the prompt this quit ends the process: a GPU exit is no crash now.
  gpuDrawingQuitGoingAhead("before-quit");
  flushAgentTurns();
  flushCatchUpStoreSync();
  // Flag the quit BEFORE anything else. Otherwise the async cleanup below
  // preventDefault()s this quit, then later re-calls app.quit() — and on that
  // second pass the window `close` handler would still see isQuitting === false
  // and hide-to-tray instead of letting the window close, so the quit would
  // never complete in background mode. Setting it here makes every subsequent
  // window `close` (and the window-all-closed guard) take the real-quit path.
  isQuitting = true;
  event.preventDefault();
  if (cleanupRan) return; // cleanup already in flight from an earlier quit attempt
  cleanupRan = true;
  const cleanupStartedAt = Date.now();
  // An update restart still waiting for agents ends with this quit. Its
  // timer would otherwise see the agents stop during cleanup and turn this
  // plain quit into an install that reopens the app. (A restart the gate
  // started itself is no longer waiting, so this leaves it alone.)
  updaterModCached?.cancelUpdateRestart();

  // Hard-exit fallback: if cleanup hangs (e.g. a wedged fs handle), force the
  // process to die rather than block quit forever. Mirrors the headless
  // branch's exit-grace idiom.
  const hardExitTimer = setTimeout(() => {
    process.stderr.write("spark: forcing process.exit(0) after quit-cleanup grace\n");
    // process.exit is app.exit(0) in Electron's main process.
    exitWithReason("the quit cleanup was still running after 5 s: forcing the exit");
  }, 5000);
  hardExitTimer.unref();

  // Tell the renderer we're quitting BEFORE the async cleanup kills the PTYs, so
  // it marks teardown and doesn't deactivate running agents' restore pointers as
  // their shells die (which would drop the boot-once resume). Sent here — while
  // the renderer is still alive — because on a Cmd+Q / tray Quit the PTYs are
  // killed before any window unload fires.
  signalRendererBeforeQuit();

  void (async () => {
    try {
      let censusDeadline: NodeJS.Timeout | undefined;
      const [, , processes] = await Promise.all([
        codexSessionTracker.flush(),
        piSessionTracker.flush(),
        Promise.race([
          listProcessesWithCommands(),
          new Promise<null>((resolve) => { censusDeadline = setTimeout(() => resolve(null), 1000); }),
        ]),
      ]);
      if (censusDeadline) clearTimeout(censusDeadline);
      const live = processes ? new Map<string, string>() : null;
      if (processes && live) {
        const manual = manualTerminalPaneIds();
        for (const session of pty.resourceSnapshot().sessions) {
          if (!manual.has(session.id) || session.remote) continue;
          const agent = agentProcessForPane(session.pid, processes);
          if (agent) live.set(session.id, agent.runtime);
        }
        // Agents Codara put to sleep (agent hibernation) are running
        // sessions too: the relaunch restore must bring them back.
        for (const [paneId, runtime] of sleepingAgentPanes()) live.set(paneId, runtime);
      }
      snapshotAgentSessionsForQuit(live);
      if (live) signalRendererBeforeQuit([...live.keys()]);
      await flushAgentSessionRegistry();
      // Each pane's output, saved as it stands now. Not awaited: the writes
      // run alongside the agent drain and the graceful PTY teardown below,
      // which need the 5s budget to let agents save their sessions, and
      // flushAllStores waits for any still running.
      void flushTerminalScrollback().catch(() => undefined);
      if (backgroundBootFallbackTimer) {
        clearTimeout(backgroundBootFallbackTimer);
        backgroundBootFallbackTimer = null;
      }
      if (cliUpdatesTimer) {
        clearTimeout(cliUpdatesTimer);
        cliUpdatesTimer = null;
      }
      if (githubPushWatchTimer) {
        clearTimeout(githubPushWatchTimer);
        githubPushWatchTimer = null;
      }
      // Drain orchestration-owned workers and all provider sessions before the
      // broad PTY sweep. This drain is single-flight and bounded (<=2s), leaving
      // room for graceful PTY teardown inside the 5s hard-exit fallback.
      if (runStoreMod) {
        // Workflow runs first, so the agents this drain kills are not taken
        // for their answers.
        if (workflowDriverModCached) {
          try {
            workflowDriverModCached.suspendWorkflowRunsForQuit();
          } catch {
            // Best effort during quit drain.
          }
        }
        await runStoreMod.shutdownRunRuntimeResources().catch(() => undefined);
      }
      // Graceful (bounded <=1.5s) PTY teardown so agent CLIs can flush their
      // session transcripts before any force-kill: fits comfortably inside
      // the 5s hard-exit fallback above. See disposeAllGraceful.
      await pty.disposeAllGraceful();
      disposeAllTerminalAgentWatchers();
      const loadedSessionSearch = sessionSearchModCached ?? getLoadedSessionSearch();
      if (loadedSessionSearch) {
        await loadedSessionSearch.stopSessionSearch().catch(() => undefined);
      }
      fsWatcher.disposeAll();
      disposeAllConnections();
      // Stop background pollers and watchers strictly via cached-module guards
      // so quitting never eagerly imports modules that never started.
      gitAutoFetchModCached?.stopGitAutoFetch();
      githubPushWatchModCached?.stopGitHubPushWatch();
      githubCiWatchModCached?.stopGitHubCiWatch();
      workerModelCatalogModCached?.stopWorkerModelCatalogRefresh();
      boardNudgeModCached?.stopBoardNudge();
      credentialMirror.stop();
      if (claudeLoginKeeperStarted) {
        await import("./orchestration/claude-login-keeper")
          .then((m) => m.stopClaudeLoginKeeper())
          .catch(() => undefined);
      }
      if (agentSocketMod) {
        await Promise.all([
          import("./preview-tools/cdp")
            .then((m) => m.closeCdpSubscriptions())
            .catch(() => undefined),
          import("./browser/code/sessions")
            .then((m) => m.closeBrowserCodeSessions())
            .catch(() => undefined),
        ]);
      }
      // Close the hook RPC alongside ptys so any in-flight worker post (which
      // can only land on 127.0.0.1) gets a clean close instead of a connection
      // reset during shutdown.
      await stopHookRpc().catch(() => undefined);
      // Stop the hook file watcher so fs.watch handles release before the event
      // loop drains. Without this an in-flight `fs.rename` to processed/ can
      // keep the process alive briefly past quit.
      await stopHookWatcher().catch(() => undefined);
      // Tear down automation timers/watchers (cached module if it was started).
      (schedulerModCached ?? getLoadedScheduler())?.stopScheduler();
      await agentSocketMod?.stopAgentSocket().catch(() => undefined);
      await desktopCommandSocket?.close().catch(() => undefined);
      await Promise.all([
        claudeFollowModCached?.flushClaudeFollow().catch(() => undefined) ?? Promise.resolve(),
        isMemoryItemsLoaded() || runStoreMod || agentSocketMod
          ? import("./orchestration/memory-items")
              .then((m) => m.flushMemoryItemUse())
              .catch(() => undefined)
          : Promise.resolve(),
        chromeLinkModCached || agentSocketMod
          ? import("./browser/chrome/activity")
              .then((m) => m.flushChromeActivity())
              .catch(() => undefined)
          : Promise.resolve(),
      ]);
      // Release the global accelerator and tear down the tray icon (best-effort)
      // so no handles linger past quit.
      globalShortcut.unregisterAll();
      tray?.destroy();
      tray = null;
      await flushAllStores();
      // Studio's part of the quit ends here, on disk before the window closes;
      // what follows is the window close and Chromium's own shutdown, which a
      // loaded macOS can hold for a minute (#170). The e2e exit test waits on
      // this line, per pid.
      logMain("lifecycle", `quit cleanup done (pid ${process.pid}, ${Date.now() - cleanupStartedAt} ms)`);
      await flushMainLog();
      quitStep = "quit cleanup done";
      armQuitStallReport({
        cleanupDoneAt: Date.now(),
        phase: () => quitStep,
        resources: () => process.getActiveResourcesInfo(),
        windows: () => BrowserWindow.getAllWindows().length,
        log: (message) => logMainSync("lifecycle", message),
      });
      // Checked again: a reload in flight may have booted the window during cleanup.
      if (quitBackstopWanted && rendererCannotBoot()) {
        const watcher = armQuitBackstop({ pid: process.pid, logFile: mainLogPath(), why: "a broken instance handed over to a new launch; backstop" });
        logMainSync("lifecycle", watcher ? `quit backstop armed (watcher pid ${watcher})` : process.platform === "win32" ? "quit backstop unavailable on this platform" : "quit backstop failed to start");
      }
    } catch (err) {
      console.error("[main] quit cleanup failed:", err);
    } finally {
      clearTimeout(hardExitTimer);
      cleanQuit = true;
      // A quit that was started by the update chip ends in Squirrel's hands:
      // it applies the downloaded update and relaunches the app. Everything
      // else is a plain quit. cleanQuit is already true, so the quit Squirrel
      // issues passes straight through this handler.
      // The second quit still closes the window, and a renderer that hangs in
      // its unload would hold that close (and the process) forever.
      const plainQuit = (): void => {
        const lastResort = setTimeout(() => {
          process.stderr.write("spark: forcing exit after the window did not close\n");
          exitWithReason("the window did not close 3 s after the quit cleanup: forcing the exit");
        }, 3000);
        lastResort.unref();
        app.quit();
      };
      if (app.isPackaged && updaterModCached?.isInstallRequested()) {
        updaterModCached.performQuitAndInstall();
      } else {
        plainQuit();
      }
    }
  })();
});
