import { app } from "electron";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { OPEN_WITH_FLAG, OPEN_WITH_TYPES, type TakenOpenPaths } from "@shared/open-with";
import { acquireLockAfterHandoff, type HandoffAnswer } from "./app-exit";
import { logMain } from "./file-log";
import { windowsRegExe } from "./path-reconstruction";
import { resolveOpenTarget, type PathDeps } from "./quick-open-path";

const execFileAsync = promisify(execFile);

// ── Files handed to Studio by the OS ───────────────────────────────────────
// Paths arrive from three places: macOS `open-file` events (Finder "Open
// With", the Dock, `open -a`), this process's own argv (Explorer launching a
// packaged build), and a second launch forwarded through the single-instance
// lock. Each can land before the renderer exists, so they queue here, and the
// renderer takes them once a workspace is on screen and whenever it is told
// more arrived. Nothing touches the disk until then: a file on a drive that
// stopped answering must not hold up startup.

const pending: string[] = [];
// A launch waiting for a quitting Studio to let go of the lock asks for it
// again and again, and each try carries its files to whoever holds it now.
const seenLaunches = new Set<string>();

// More files can arrive while a takeover waits for the old process to exit.
// Collect them synchronously with the relaunch, preserving any Electron flags.
export function relaunchWithPendingPaths(argv: readonly string[], collected: readonly string[] = []): string[] {
  const paths = new Set([...collected, ...pending.splice(0)]);
  return [...argv, ...[...paths].filter((file) => path.isAbsolute(file) && !argv.includes(file))];
}

export function queueOpenPaths(paths: readonly string[], launchId: string | null = null): void {
  if (paths.length === 0) return;
  if (launchId) {
    if (seenLaunches.has(launchId)) return;
    seenLaunches.add(launchId);
  }
  for (const file of paths) if (!pending.includes(file)) pending.push(file);
  logMain("open-with", `queued ${paths.length} file(s)`);
}

// macOS passes a launch its files as events that can only arrive once its event
// loop turns, after a launch that lost the lock already has its answer.
export const LATE_OPEN_PATHS_WAIT_MS = 1_500;
const LATE_OPEN_PATHS_STEP_MS = 100;

/**
 * Empties the queue of a process that is about to exit, for whoever opens the
 * files instead. Waits up to waitMs for the first one, then until a step
 * passes with no more: several files come as one event each.
 */
export async function takeLateOpenPaths(
  waitMs: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string[]> {
  let seen = 0;
  for (let waited = 0; waited < waitMs; waited += LATE_OPEN_PATHS_STEP_MS) {
    if (pending.length > 0 && pending.length === seen) break;
    seen = pending.length;
    await sleep(LATE_OPEN_PATHS_STEP_MS);
  }
  return pending.splice(0, pending.length);
}

export interface ForwardOpenPathsDeps {
  requestLock: (data: { codaraHandoff: string; openPaths: readonly string[] }) => boolean;
  readAnswer: (nonce: string) => HandoffAnswer | null;
  waitForHolderExit?: (nonce: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Sends files to the Studio that kept the lock. The nonce is a new one because
 * the holder takes files once per nonce. Resolves true when that Studio quit
 * meanwhile, so this process now holds the lock and still has the files.
 */
export async function forwardOpenPaths(paths: readonly string[], deps: ForwardOpenPathsDeps): Promise<boolean> {
  if (paths.length === 0) return false;
  const nonce = randomUUID();
  const requestLock = (): boolean => deps.requestLock({ codaraHandoff: nonce, openPaths: paths });
  const owned = requestLock() || await acquireLockAfterHandoff({
    requestLock, readAnswer: () => deps.readAnswer(nonce), sleep: deps.sleep,
  });
  if (owned) await deps.waitForHolderExit?.(nonce);
  return owned;
}

// The first read of a cloud-only file downloads it, which outlasts the
// deadline Quick Open uses for a drive that stopped answering.
const OS_OPEN_TIMEOUT_MS = 8_000;

export interface TakeOpenPathsDeps extends PathDeps {
  grantResolvedFile: (file: string, real: string) => void;
}

/**
 * Empties the queue. Each file passes the checks of every other "open this
 * path" request and becomes readable alone, never its folder. One at a time:
 * resolveOpenTarget's deadline counts the wait for a disk slot, so a slow
 * drive must not run out the clock of the files behind it.
 */
export async function takeOpenPaths(deps: TakeOpenPathsDeps): Promise<TakenOpenPaths> {
  const taken: TakenOpenPaths = { files: [], refused: [] };
  for (const file of pending.splice(0, pending.length)) {
    const target = await resolveOpenTarget(file, deps, OS_OPEN_TIMEOUT_MS);
    if (!target.ok) {
      taken.refused.push({ name: path.basename(file), message: target.message });
    } else if (target.kind === "file") {
      deps.grantResolvedFile(target.path, target.real);
      taken.files.push(target.path);
    }
  }
  return taken;
}

function isPlainArg(arg: string): boolean {
  return arg.length > 0 && !arg.startsWith("-") && !/^[a-z][a-z0-9+.-]+:\/\//i.test(arg);
}

// Chromium's switches and links are dropped; what is left is checked when the
// renderer takes it. An unpackaged Electron gets its app folder (or main
// script) as the first plain argument.
export function openPathsFromArgv(argv: readonly string[], cwd: string, packaged: boolean): string[] {
  const flag = argv.indexOf(OPEN_WITH_FLAG);
  const plain = argv
    .slice(flag > 0 ? flag + 1 : 1)
    .filter(isPlainArg);
  return (packaged || flag > 0 ? plain : plain.slice(1)).map((arg) => path.resolve(cwd, arg));
}

/**
 * Explorer starts its verb in the opened file's own folder, and Windows looks
 * for a bare program name (git, taskkill) in the current folder before PATH, so
 * a program downloaded beside a document would run as Studio's. Moves to the
 * install folder, where the Start menu shortcut starts Studio. Returns the argv
 * a relaunch can reuse there: relative files made absolute.
 */
export function leaveLaunchFolder(
  argv: readonly string[],
  cwd: string,
  deps: { packaged: boolean; platform: NodeJS.Platform; execPath: string; chdir: (dir: string) => void },
): string[] {
  if (!deps.packaged || deps.platform !== "win32") return [...argv];
  deps.chdir(path.win32.dirname(deps.execPath));
  return argv.map((arg, i) => (i > 0 && isPlainArg(arg) ? path.win32.resolve(cwd, arg) : arg));
}

/** The files a second launch sent along with its request for the lock. */
export function openPathsFromLockData(data: unknown): string[] {
  const openPaths = (data as { openPaths?: unknown } | null)?.openPaths;
  if (!Array.isArray(openPaths)) return [];
  return openPaths.filter((p): p is string => typeof p === "string" && path.isAbsolute(p));
}

// ── Finder and Explorer entries ────────────────────────────────────────────
// Installed by the running Studio for itself. The command relaunches this same
// binary with the files; the single-instance lock forwards them to whichever
// Studio is running and the new process exits. Dev and packaged builds share
// userData and therefore the lock, so either one receives them.
//
// A dev run installs nothing unless CODARA_DEV_OPEN_WITH=1: the entries point
// at one checkout's Electron binary, which no contributor should get on their
// machine just by running `npm run dev`. A test run or an instance on private
// user data never does: it would repoint the entries of the user's own Studio.

const MENU_LABEL = "Open in Codara Studio";
// build.appId in package.json.
const MAC_BUNDLE_ID = "com.codara.app";
const WIN_VERB = "CodaraStudio.Open";
const WIN_PROG_ID = "CodaraStudio.Preview";
const WIN_STAMP = "CodaraEntries";

// The command that relaunches this exact build: a dev Electron binary needs
// the app directory as its first argument, a packaged one does not.
function relaunchArgs(): string[] {
  return app.isPackaged ? [] : [app.getAppPath()];
}

export function mayInstallOpenWith(packaged: boolean, env: NodeJS.ProcessEnv): boolean {
  if (env.SPARK_E2E_BACKGROUND !== undefined || env.SPARK_USER_DATA_DIR) return false;
  return packaged || env.CODARA_DEV_OPEN_WITH === "1";
}

export async function installOpenWithIntegration(): Promise<void> {
  if (!mayInstallOpenWith(app.isPackaged, process.env)) return;
  try {
    if (process.platform === "darwin") {
      await installFinderQuickAction();
      // A packaged build declares its document types itself; the stock
      // Electron.app a dev run uses declares none, so Finder's Open With would
      // never list it without this stand-in.
      if (!app.isPackaged) await installDevOpenWithApp();
    } else if (process.platform === "win32") {
      await installExplorerVerbs();
    }
  } catch (err) {
    logMain("open-with", `install failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ── macOS: a Finder Quick Action ───────────────────────────────────────────

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function quickActionScript(): string {
  // A packaged build goes through LaunchServices so a closed Studio is started
  // and receives the files as `open-file` events.
  if (app.isPackaged) return `open -b ${MAC_BUNDLE_ID} "$@"`;
  return `${devForwardCommand()} "$@" >/dev/null 2>&1 &`;
}

function devForwardCommand(): string {
  return [process.execPath, ...relaunchArgs(), OPEN_WITH_FLAG].map(shellQuote).join(" ");
}

export function quickActionInfoPlist(): string {
  const utis = [...new Set(OPEN_WITH_TYPES.map((t) => t.uti))];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSIconName</key>
			<string>NSActionTemplate</string>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>${MENU_LABEL}</string>
			</dict>
			<key>NSMessage</key>
			<string>runWorkflowAsService</string>
			<key>NSRequiredContext</key>
			<dict>
				<key>NSApplicationIdentifier</key>
				<string>com.apple.finder</string>
			</dict>
			<key>NSSendFileTypes</key>
			<array>
${utis.map((uti) => `				<string>${uti}</string>`).join("\n")}
			</array>
		</dict>
	</array>
</dict>
</plist>
`;
}

export function quickActionDocument(script: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AMApplicationBuild</key>
	<string>534</string>
	<key>AMApplicationVersion</key>
	<string>2.10</string>
	<key>AMDocumentVersion</key>
	<string>2</string>
	<key>actions</key>
	<array>
		<dict>
			<key>action</key>
			<dict>
				<key>AMAccepts</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Optional</key>
					<true/>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>AMActionVersion</key>
				<string>2.0.3</string>
				<key>AMApplication</key>
				<array>
					<string>Automator</string>
				</array>
				<key>AMParameterProperties</key>
				<dict>
					<key>COMMAND_STRING</key>
					<dict/>
					<key>CheckedForUserDefaultShell</key>
					<dict/>
					<key>inputMethod</key>
					<dict/>
					<key>shell</key>
					<dict/>
					<key>source</key>
					<dict/>
				</dict>
				<key>AMProvides</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>ActionBundlePath</key>
				<string>/System/Library/Automator/Run Shell Script.action</string>
				<key>ActionName</key>
				<string>Run Shell Script</string>
				<key>ActionParameters</key>
				<dict>
					<key>COMMAND_STRING</key>
					<string>${xmlEscape(script)}</string>
					<key>CheckedForUserDefaultShell</key>
					<true/>
					<key>inputMethod</key>
					<integer>1</integer>
					<key>shell</key>
					<string>/bin/sh</string>
					<key>source</key>
					<string></string>
				</dict>
				<key>BundleIdentifier</key>
				<string>com.apple.RunShellScript</string>
				<key>CFBundleVersion</key>
				<string>2.0.3</string>
				<key>CanShowSelectedItemsWhenRun</key>
				<false/>
				<key>CanShowWhenRun</key>
				<true/>
				<key>Category</key>
				<array>
					<string>AMCategoryUtilities</string>
				</array>
				<key>Class Name</key>
				<string>RunShellScriptAction</string>
				<key>InputUUID</key>
				<string>3C1E2A8B-5D47-4F0A-9B61-2E7C4D9F1A01</string>
				<key>Keywords</key>
				<array>
					<string>Shell</string>
					<string>Script</string>
					<string>Command</string>
					<string>Run</string>
					<string>Unix</string>
				</array>
				<key>OutputUUID</key>
				<string>3C1E2A8B-5D47-4F0A-9B61-2E7C4D9F1A02</string>
				<key>UUID</key>
				<string>3C1E2A8B-5D47-4F0A-9B61-2E7C4D9F1A03</string>
				<key>UnlocalizedApplications</key>
				<array>
					<string>Automator</string>
				</array>
				<key>arguments</key>
				<dict>
					<key>0</key>
					<dict>
						<key>default value</key>
						<integer>0</integer>
						<key>name</key>
						<string>inputMethod</string>
						<key>required</key>
						<string>0</string>
						<key>type</key>
						<string>0</string>
						<key>uuid</key>
						<string>0</string>
					</dict>
					<key>1</key>
					<dict>
						<key>default value</key>
						<false/>
						<key>name</key>
						<string>CheckedForUserDefaultShell</string>
						<key>required</key>
						<string>0</string>
						<key>type</key>
						<string>0</string>
						<key>uuid</key>
						<string>1</string>
					</dict>
					<key>2</key>
					<dict>
						<key>default value</key>
						<string></string>
						<key>name</key>
						<string>source</string>
						<key>required</key>
						<string>0</string>
						<key>type</key>
						<string>0</string>
						<key>uuid</key>
						<string>2</string>
					</dict>
					<key>3</key>
					<dict>
						<key>default value</key>
						<string></string>
						<key>name</key>
						<string>COMMAND_STRING</string>
						<key>required</key>
						<string>0</string>
						<key>type</key>
						<string>0</string>
						<key>uuid</key>
						<string>3</string>
					</dict>
					<key>4</key>
					<dict>
						<key>default value</key>
						<string>/bin/sh</string>
						<key>name</key>
						<string>shell</string>
						<key>required</key>
						<string>0</string>
						<key>type</key>
						<string>0</string>
						<key>uuid</key>
						<string>4</string>
					</dict>
				</dict>
				<key>conversionLabel</key>
				<integer>0</integer>
				<key>isViewVisible</key>
				<integer>1</integer>
				<key>location</key>
				<string>309.000000:305.000000</string>
				<key>nibPath</key>
				<string>/System/Library/Automator/Run Shell Script.action/Contents/Resources/Base.lproj/main.nib</string>
			</dict>
			<key>isViewVisible</key>
			<integer>1</integer>
		</dict>
	</array>
	<key>connectors</key>
	<dict/>
	<key>workflowMetaData</key>
	<dict>
		<key>applicationBundleID</key>
		<string>com.apple.finder</string>
		<key>applicationBundleIDsByPath</key>
		<dict>
			<key>/System/Library/CoreServices/Finder.app</key>
			<string>com.apple.finder</string>
		</dict>
		<key>applicationPath</key>
		<string>/System/Library/CoreServices/Finder.app</string>
		<key>applicationPaths</key>
		<array>
			<string>/System/Library/CoreServices/Finder.app</string>
		</array>
		<key>inputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>outputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>presentationMode</key>
		<integer>15</integer>
		<key>processesInput</key>
		<false/>
		<key>serviceApplicationBundleID</key>
		<string>com.apple.finder</string>
		<key>serviceApplicationPath</key>
		<string>/System/Library/CoreServices/Finder.app</string>
		<key>serviceInputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>serviceOutputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>serviceProcessesInput</key>
		<false/>
		<key>systemImageName</key>
		<string>NSActionTemplate</string>
		<key>useAutomaticInputType</key>
		<false/>
		<key>workflowTypeIdentifier</key>
		<string>com.apple.Automator.servicesMenu</string>
	</dict>
</dict>
</plist>
`;
}

async function writeIfChanged(file: string, content: string): Promise<boolean> {
  const current = await fsp.readFile(file, "utf8").catch(() => null);
  if (current === content) return false;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content, "utf8");
  return true;
}

async function installFinderQuickAction(): Promise<void> {
  const contents = path.join(os.homedir(), "Library", "Services", `${MENU_LABEL}.workflow`, "Contents");
  const changedInfo = await writeIfChanged(path.join(contents, "Info.plist"), quickActionInfoPlist());
  const changedDoc = await writeIfChanged(path.join(contents, "document.wflow"), quickActionDocument(quickActionScript()));
  if (!changedInfo && !changedDoc) return;
  // Finder reads the Services list from the pasteboard server's cache; without
  // a refresh a new Quick Action only shows up after the next login.
  await execFileAsync("/System/Library/CoreServices/pbs", ["-update"]).catch(() => undefined);
  logMain("open-with", "installed Finder Quick Action");
}

// ── macOS dev: an Open With stand-in app ───────────────────────────────────
// Finder only offers apps whose bundle declares the file type. A tiny
// AppleScript applet does, and its `open` handler runs the same forwarding
// command as the Quick Action. It lives in userData (out of /Applications and
// Launchpad), stays out of the Dock (LSUIElement), and is rebuilt only when
// the command or the type list changes.

const DEV_APP_NAME = "Codara Studio (dev)";
const DEV_APP_BUNDLE_ID = "com.codara.app.dev-open-with";
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function devOpenWithAppleScript(command: string): string {
  return [
    "on open theFiles",
    '  set args to ""',
    "  repeat with f in theFiles",
    '    set args to args & " " & quoted form of POSIX path of f',
    "  end repeat",
    `  do shell script ${appleScriptString(command)} & args & " >/dev/null 2>&1 &"`,
    "end open",
    "",
    "on run",
    `  do shell script ${appleScriptString(command)} & " >/dev/null 2>&1 &"`,
    "end run",
    "",
  ].join("\n");
}

export function devOpenWithDocumentTypes(): object[] {
  return [
    {
      CFBundleTypeName: "Codara Studio preview",
      CFBundleTypeRole: "Viewer",
      LSHandlerRank: "Alternate",
      CFBundleTypeExtensions: OPEN_WITH_TYPES.map((t) => t.ext),
    },
  ];
}

async function installDevOpenWithApp(): Promise<void> {
  const command = devForwardCommand();
  const stamp = JSON.stringify({ command, exts: OPEN_WITH_TYPES.map((t) => t.ext) });
  const root = path.join(app.getPath("userData"), "open-with");
  const target = path.join(root, `${DEV_APP_NAME}.app`);
  const stampFile = path.join(target, "Contents", "Resources", "codara-open-with.json");
  if ((await fsp.readFile(stampFile, "utf8").catch(() => null)) === stamp) return;

  const staging = path.join(root, `staging-${process.pid}`);
  const stagedApp = path.join(staging, `${DEV_APP_NAME}.app`);
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.mkdir(staging, { recursive: true });
  try {
    const script = path.join(staging, "open-with.applescript");
    await fsp.writeFile(script, devOpenWithAppleScript(command), "utf8");
    await execFileAsync("/usr/bin/osacompile", ["-o", stagedApp, script]);
    const plist = path.join(stagedApp, "Contents", "Info.plist");
    const set = (key: string, type: string, value: string) =>
      execFileAsync("/usr/bin/plutil", ["-replace", key, type, value, plist]);
    await set("CFBundleIdentifier", "-string", DEV_APP_BUNDLE_ID);
    await set("CFBundleName", "-string", DEV_APP_NAME);
    await set("CFBundleDisplayName", "-string", DEV_APP_NAME);
    await set("LSUIElement", "-bool", "true");
    await set("CFBundleDocumentTypes", "-json", JSON.stringify(devOpenWithDocumentTypes()));
    const icon = path.join(app.getAppPath(), "build", "icon.png");
    const icns = path.join(stagedApp, "Contents", "Resources", "applet.icns");
    await execFileAsync("/usr/bin/sips", ["-s", "format", "icns", icon, "--out", icns]).catch(() => undefined);
    await fsp.writeFile(path.join(stagedApp, "Contents", "Resources", "codara-open-with.json"), stamp, "utf8");
    // Editing Info.plist and Resources broke osacompile's ad-hoc signature;
    // an unsigned or mis-signed applet is refused at launch.
    await execFileAsync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", stagedApp]);
    await fsp.rm(target, { recursive: true, force: true });
    await fsp.rename(stagedApp, target);
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
  await execFileAsync(LSREGISTER, ["-f", target]);
  logMain("open-with", "registered dev Open With app");
}

// ── Windows: Explorer verbs and Open With ──────────────────────────────────
// Everything lives under HKCU\Software\Classes, so no elevation is needed and
// no file type's default app changes: the verb is added beside the existing
// ones (SystemFileAssociations) and Studio joins each type's Open With list
// (OpenWithProgids). build/installer.nsh removes the same keys on uninstall.

function regString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function explorerCommand(): string {
  const quoted = [process.execPath, ...relaunchArgs()].map((part) => `"${part}"`);
  return [...quoted, OPEN_WITH_FLAG, `"%1"`].join(" ");
}

/** Names one exact set of entries, so an update that adds a file type writes them again. */
export function explorerStamp(command: string): string {
  const types = OPEN_WITH_TYPES.map((type) => type.ext).join(",");
  return createHash("sha256").update(`${command}\n${types}`).digest("hex");
}

export function explorerRegFile(command: string): string {
  const classes = "HKEY_CURRENT_USER\\Software\\Classes";
  const icon = `${process.execPath},0`;
  const lines = ["Windows Registry Editor Version 5.00", ""];
  lines.push(
    `[${classes}\\${WIN_PROG_ID}]`,
    `@=${regString("Codara Studio document")}`,
    `${regString(WIN_STAMP)}=${regString(explorerStamp(command))}`,
    "",
    `[${classes}\\${WIN_PROG_ID}\\DefaultIcon]`,
    `@=${regString(icon)}`,
    "",
    `[${classes}\\${WIN_PROG_ID}\\Application]`,
    `"ApplicationName"=${regString("Codara Studio")}`,
    "",
    `[${classes}\\${WIN_PROG_ID}\\shell\\open]`,
    `"FriendlyAppName"=${regString("Codara Studio")}`,
    "",
    `[${classes}\\${WIN_PROG_ID}\\shell\\open\\command]`,
    `@=${regString(command)}`,
    "",
  );
  for (const { ext } of OPEN_WITH_TYPES) {
    const verb = `${classes}\\SystemFileAssociations\\.${ext}\\shell\\${WIN_VERB}`;
    lines.push(
      `[${verb}]`,
      `@=${regString(MENU_LABEL)}`,
      `"Icon"=${regString(icon)}`,
      "",
      `[${verb}\\command]`,
      `@=${regString(command)}`,
      "",
      `[${classes}\\.${ext}\\OpenWithProgids]`,
      `${regString(WIN_PROG_ID)}=""`,
      "",
    );
  }
  return lines.join("\r\n");
}

async function installExplorerVerbs(): Promise<void> {
  const command = explorerCommand();
  // One read decides whether anything needs writing, so a normal boot spawns a
  // single reg.exe. A hash, because reg.exe prints paths in the console's code
  // page, where an accented install folder would never compare equal.
  const stamp = explorerStamp(command);
  const current = await execFileAsync(
    windowsRegExe(),
    ["query", `HKCU\\Software\\Classes\\${WIN_PROG_ID}`, "/v", WIN_STAMP],
    { windowsHide: true },
  ).then((r) => r.stdout, () => "");
  if (current.includes(stamp)) return;
  const file = path.join(app.getPath("temp"), `codara-open-with-${process.pid}.reg`);
  // reg.exe import reads UTF-16LE with a byte order mark; that is the only
  // encoding that keeps non-ASCII install paths intact.
  await fsp.writeFile(file, Buffer.from(`﻿${explorerRegFile(command)}`, "utf16le"));
  try {
    await execFileAsync(windowsRegExe(), ["import", file], { windowsHide: true });
  } finally {
    await fsp.rm(file, { force: true });
  }
  logMain("open-with", "registered Explorer verbs");
}
