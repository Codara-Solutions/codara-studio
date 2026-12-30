import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { writeFileAtomic } from "../../fs-atomic";

// Keeps the server running after the user logs out: a systemd user service on
// Linux, a launch agent on a Mac. The unit format follows T3 Code
// (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.).

export interface Ran { code: number; text: string }
export type Run = (command: string, args: string[]) => Promise<Ran>;

export interface ServiceHost {
  platform: NodeJS.Platform;
  /** The user's home, where the service manager looks. */
  home: string;
  uid: number;
  user: string;
  run: Run;
}

export interface ServicePlan {
  node: string;
  cli: string;
  address?: string;
  /** Null for the usual place. */
  stateHome: string | null;
  log: string;
  path: string;
}

export type ServiceResult = { ok: true; note?: string } | { ok: false; error: string };

const UNIT = "codara-studio.service";
const LABEL = "com.codara.studio.server";

export const run: Run = (command, args) => new Promise((resolve) => {
  execFile(command, args, { timeout: 30_000, env: { ...process.env, LC_ALL: "C" } }, (error, stdout, stderr) => {
    const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
    resolve({ code, text: (String(stderr).trim() || String(stdout).trim()).slice(0, 500) });
  });
});

export const thisHost = (): ServiceHost => ({ platform: process.platform, home: homedir(), uid: process.getuid?.() ?? 0, user: userInfo().username, run });

function plain(...values: string[]): void {
  if (values.some((value) => /[\x00-\x1f\x7f]/.test(value))) throw new Error("A folder name has a line break or another control character in it, so the service cannot be written.");
}

/** systemd reads `%`, `$`, quotes and backslashes in a unit as its own. */
const systemdWord = (value: string, command = false): string =>
  `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, command ? "$$$$" : "$")}"`;

export function systemdUnit({ node, cli, address, stateHome, path }: ServicePlan): string {
  plain(node, cli, address ?? "", stateHome ?? "", path);
  return [
    "[Unit]", "Description=Codara Studio server", "StartLimitIntervalSec=300", "StartLimitBurst=5", "",
    "[Service]", `ExecStart=${systemdWord(node, true)} ${systemdWord(cli, true)} run${address ? ` --address ${systemdWord(address, true)}` : ""}`, "WorkingDirectory=%h",
    `Environment=${systemdWord(`PATH=${path}`)}`, ...(stateHome ? [`Environment=${systemdWord(`CODARA_HOME_DIR=${stateHome}`)}`] : []),
    "Restart=on-failure", "RestartSec=5",
    // Agents share this group. One that runs out of memory must not end the others.
    "KillMode=mixed", "OOMPolicy=continue", "",
    "[Install]", "WantedBy=default.target", "",
  ].join("\n");
}

const xml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchAgent({ node, cli, address, stateHome, path, log }: ServicePlan): string {
  plain(node, cli, address ?? "", stateHome ?? "", path, log);
  const text = (value: string) => `<string>${xml(value)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `<key>Label</key>${text(LABEL)}`,
    `<key>ProgramArguments</key><array>${[node, cli, "run", ...(address ? ["--address", address] : [])].map(text).join("")}</array>`,
    `<key>EnvironmentVariables</key><dict><key>PATH</key>${text(path)}${stateHome ? `<key>CODARA_HOME_DIR</key>${text(stateHome)}` : ""}</dict>`,
    "<key>RunAtLoad</key><true/>",
    "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "<key>ThrottleInterval</key><integer>5</integer>",
    // Without it macOS slows down the agents as background work.
    "<key>ProcessType</key><string>Interactive</string>",
    `<key>StandardOutPath</key>${text(log)}`, `<key>StandardErrorPath</key>${text(log)}`,
    "</dict></plist>", "",
  ].join("\n");
}

const unitFile = ({ platform, home }: ServiceHost): string => (platform === "darwin"
  ? join(home, "Library", "LaunchAgents", `${LABEL}.plist`) : join(home, ".config", "systemd", "user", UNIT));

const NO_SYSTEMD = "This computer has no systemd for your user, so nothing can start the server for you. Keep it running with tmux, or with the tool your system uses.";

/** The service's own variables: a PATH from npx names a cache that npm may empty. */
export const servicePath = (path: string): string => path.split(delimiter).filter((entry) => entry && !/[\\/]_npx[\\/]|[\\/]node_modules[\\/]\.bin$/.test(entry)).join(delimiter);

export async function installService(host: ServiceHost, plan: ServicePlan): Promise<ServiceResult> {
  const file = unitFile(host);
  if (host.platform === "darwin") {
    const target = `gui/${host.uid}/${LABEL}`;
    await fs.mkdir(dirname(file), { recursive: true });
    await writeFileAtomic(file, launchAgent(plan), { mode: 0o600 });
    await host.run("launchctl", ["bootout", target]);
    // The old one may still be ending, and the first try then fails.
    let started = await host.run("launchctl", ["bootstrap", `gui/${host.uid}`, file]);
    for (let tries = 0; started.code !== 0 && tries < 5; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      started = await host.run("launchctl", ["bootstrap", `gui/${host.uid}`, file]);
    }
    if (started.code !== 0) return { ok: false, error: `macOS did not start the service. Log in on its screen once, then try again. (${started.text})` };
    return { ok: true, note: "On a Mac it runs while you are logged in on its screen, and starts again when you log in." };
  }
  if (host.platform !== "linux") return { ok: false, error: "The service needs Linux or macOS." };
  if ((await host.run("systemctl", ["--user", "show-environment"])).code !== 0) return { ok: false, error: NO_SYSTEMD };
  await fs.mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, systemdUnit(plan), { mode: 0o600 });
  for (const args of [["daemon-reload"], ["enable", UNIT], ["restart", UNIT]]) {
    const { code, text } = await host.run("systemctl", ["--user", ...args]);
    if (code !== 0) return { ok: false, error: `systemd did not start the service. (${text})` };
  }
  // Without it systemd ends the user's services when they log out.
  if ((await host.run("loginctl", ["enable-linger", host.user])).code !== 0) {
    return { ok: true, note: `It stops when you log out. To keep it running, run this once:\n\n  sudo loginctl enable-linger ${host.user}` };
  }
  return { ok: true };
}

export async function uninstallService(host: ServiceHost): Promise<ServiceResult> {
  const file = unitFile(host);
  if (!(await fs.stat(file).catch(() => null))) return { ok: false, error: "The service is not installed." };
  if (host.platform === "darwin") await host.run("launchctl", ["bootout", `gui/${host.uid}/${LABEL}`]);
  else await host.run("systemctl", ["--user", "disable", "--now", UNIT]);
  await fs.rm(file, { force: true });
  if (host.platform !== "darwin") await host.run("systemctl", ["--user", "daemon-reload"]);
  return { ok: true };
}

export async function serviceState(host: ServiceHost): Promise<"none" | "running" | "stopped"> {
  if (!(await fs.stat(unitFile(host)).catch(() => null))) return "none";
  const { code } = host.platform === "darwin"
    ? await host.run("launchctl", ["print", `gui/${host.uid}/${LABEL}`]) : await host.run("systemctl", ["--user", "is-active", "--quiet", UNIT]);
  return code === 0 ? "running" : "stopped";
}

/**
 * npx keeps the package in a cache it may empty, so the service gets a copy of
 * its own: this package and the packages it needs. Returns the copy's cli.
 */
export async function copyApp(packageDir: string, appsDir: string, version: string): Promise<string> {
  const target = join(appsDir, version);
  const staged = join(appsDir, `.new-${process.pid}`);
  await fs.rm(staged, { recursive: true, force: true });
  const done = new Set<string>();
  const copy = async (dir: string, name: string): Promise<void> => {
    if (done.has(name)) return;
    done.add(name);
    const real = await fs.realpath(dir);
    await fs.cp(real, join(staged, "node_modules", name), { recursive: true, filter: (path) => path === real || !path.slice(real.length).split(/[\\/]/).includes("node_modules") });
    const needs = JSON.parse(await fs.readFile(join(real, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    for (const needed of Object.keys(needs.dependencies ?? {})) await copy(await findPackage(real, needed), needed);
  };
  try {
    await fs.mkdir(staged, { recursive: true, mode: 0o700 });
    await copy(packageDir, "codara-studio");
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(staged, target);
  } catch (error) {
    await fs.rm(staged, { recursive: true, force: true });
    throw error;
  }
  for (const old of await fs.readdir(appsDir)) if (old !== version) await fs.rm(join(appsDir, old), { recursive: true, force: true });
  return join(target, "node_modules", "codara-studio", "cli.cjs");
}

async function findPackage(from: string, name: string): Promise<string> {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = join(dir, "node_modules", name);
    if (await fs.stat(join(found, "package.json")).catch(() => null)) return found;
    if (dirname(dir) === dir) throw new Error(`The package ${name} is missing. Install codara-studio again.`);
  }
}
