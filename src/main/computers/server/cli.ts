import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { ChatResult } from "@shared/chat-engine";
import type { ComputerAccess, ComputerGuest, ComputerHostStatus, ComputerInvite } from "@shared/computers";
import { AGENT_NAMES } from "../../chat-engine/driver";
import { loadChatDriver } from "../../chat-engine/drivers";
import { ensureRemoteDir, shortKey } from "../../remote-access/identity";
import { isDialable, ownAddresses, type OwnAddress } from "../addresses";
import { computersDir, ComputerHost } from "../host";
import { ServerBackend } from "./backend";
import { askControl, controlSocket, serveControl, type ControlRequest } from "./control";
import { installedAgents, prepareServerLaunch } from "./launch";
import { copyApp, installService, servicePath, serviceState, thisHost, uninstallService } from "./service";

declare const __VERSION__: string;

// `codara-studio`: lets the user's Studio see and use the agents of a computer
// without a screen. The same host, protocol and chat engine as in Studio
// (docs/other-computers-plan.md).

/** What to type again. Never npx for a copy that did not come from it: the name could be somebody else's. */
const SELF = process.env.npm_command === "exec" ? "npx codara-studio" : "codara-studio";

const HELP = `codara-studio ${__VERSION__}
See and use this computer's agents in Codara Studio on another computer.

${([
  ["[folder ...]", "Start, and show a link to paste in Studio."],
  ["", "Without a folder: the folder you are in."],
  ["link", "Show a new link for one more computer."],
  ["status", "Folders, agents and connected computers."],
  ["remove <name or id>", "Do not let a computer in any more."],
  ["service install", "Keep it running after you log out."],
  ["service uninstall", "Stop and remove the service."],
]).map(([command, does]) => `  ${(command ? `${SELF} ${command}` : "").padEnd(SELF.length + 20)}${does}`).join("\n")}

  ${"--chat-only".padEnd(SELF.length + 18)}The new computer can only use chats that exist.
  ${"--address <address>".padEnd(SELF.length + 18)}Listen on this address only.

In Studio: + in the sidebar, "Add a computer".`;

const LEVEL: Record<ComputerAccess, string> = {
  full: `Full control: that computer can make agents run any command here. For less, use ${SELF} link --chat-only.`,
  chat: "Chat only: that computer can use chats that exist, and start none. It can decline what an agent asks to do, not allow it.\nA chat that already works without asking does what its messages say.",
};

interface Status {
  host: ComputerHostStatus;
  port: number;
  guests: ComputerGuest[];
  folders: string[];
  agents: { name: string; problem?: string }[];
}

interface Options { words: string[]; access: ComputerAccess; address?: string }

class Refused extends Error {}

function parse(args: string[]): Options {
  const options: Options = { words: [], access: "full" };
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    // A computer gives itself its name, which can look like an option.
    if (arg === "--") {
      options.words.push(...args.slice(at + 1));
      break;
    }
    if (arg === "--chat-only") options.access = "chat";
    else if (arg === "--address") {
      options.address = args[++at];
      if (!options.address) throw new Refused("Write the address after --address.");
    } else if (arg.startsWith("-")) throw new Refused(`Unknown option ${arg}. See ${SELF} --help.`);
    else options.words.push(arg);
  }
  return options;
}

const say = (text = "") => console.log(text);
const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);

const stateHome = process.env.CODARA_HOME_DIR?.trim() ? resolve(process.env.CODARA_HOME_DIR.trim()) : null;
const dir = join(stateHome ?? join(homedir(), ".codarastudio"), "server");
const socket = controlSocket(dir);

function prepareDir(): void {
  mkdirSync(join(dir, ".."), { recursive: true, mode: 0o700 });
  ensureRemoteDir(dir);
}

async function ask<T>(request: ControlRequest): Promise<T> {
  const answer = await askControl<T & { error?: string }>(socket, request);
  if (!answer) throw new Refused(`The server is not running. Start it with: ${SELF}`);
  if (answer.error) throw new Refused(answer.error);
  return answer;
}

function sayAgents(agents: Status["agents"]): void {
  if (!agents.length) {
    say("No agent is installed here. Install one, for example Claude Code or Codex, and sign in.");
    say("Studio can connect already, and finds the agent later.");
  } else for (const { name, problem } of agents) say(`  ${name}${problem ? `: ${problem}` : ""}`);
}

function sayLink({ link, access, expiresAt }: ComputerInvite): void {
  const time = new Date(expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  say(`\nIn Studio on your computer: + in the sidebar, "Add a computer", and paste this:\n\n${link}\n`);
  say(`It works once, until ${time}. Do not share it.`);
  say(LEVEL[access]);
}

const names = (guests: ComputerGuest[]) => guests.map(({ name, online }) => `${name}${online ? " (connected)" : ""}`).join(", ");

function sayStatus({ host, port, guests, folders, agents }: Status): void {
  say(host.state === "on" ? `Listens on ${host.addresses.join(" and ")}, port ${port}.` : host.detail ?? "Does not listen.");
  say("\nAgents:");
  sayAgents(agents);
  say("\nFolders:");
  for (const folder of folders) say(`  ${folder}`);
  if (!folders.length) say("  None yet. Add one in Studio, or start with a folder.");
  say(`\nComputers:${guests.length ? "" : " none yet"}`);
  for (const { id, name, online } of guests) say(`  ${shortKey(id)}  ${name}${online ? " (connected)" : ""}`);
}

/** Undefined: every private address of this computer. */
function listenOn(address: string | undefined, service: boolean): (() => OwnAddress[]) | undefined {
  if (!address) return undefined;
  const own = () => [...ownAddresses(), { address: "127.0.0.1", tailscale: false }].filter((one) => one.address === address);
  if (!isDialable(address)) throw new Refused("Only an address of your own network or of Tailscale can be used, never a public one.");
  // A service can start before the network is there.
  if (!service && !own().length) throw new Refused(`This computer does not have the address ${address}.`);
  return own;
}

async function serve({ words, access, address }: Options, service: boolean): Promise<void> {
  prepareDir();
  const running = service ? null : await askControl<Status>(socket, { command: "status" });
  if (running) {
    const { failed } = await ask<{ failed: string[] }>({ command: "status", folders: words.map((word) => resolve(word)) });
    if (failed.length) throw new Refused(failed.join("\n"));
    if (address) say("The server runs already, so --address was not used.");
    say("The server runs already.");
    return sayLink(await ask<ComputerInvite>({ command: "link", access }));
  }

  // Assigned before anything can call them: the host starts after both exist.
  let host!: ComputerHost;
  let connected = "";
  const changed = () => {
    host.overviewChanged();
    const now = names(host.guests().filter(({ online }) => online));
    if (now === connected || service) return;
    connected = now;
    say(now ? `Connected: ${now.replaceAll(" (connected)", "")}` : "No computer is connected now.");
  };
  const backend = new ServerBackend({
    dir, log, loadDriver: loadChatDriver, prepare: prepareServerLaunch, agents: installedAgents,
    event: (envelope) => host.chatEvent(envelope), changed: () => host.overviewChanged(),
  });
  const addresses = listenOn(address, service);
  host = new ComputerHost({ dir: computersDir(dir), backend, log, changed, ...(addresses ? { addresses } : {}) });

  const add = async (folders: string[]): Promise<string[]> => {
    const failed: string[] = [];
    for (const folder of folders) {
      const added = await backend.addFolder(folder);
      if (!added.ok) failed.push(`${folder}: ${added.error}`);
    }
    return failed;
  };
  const failed = await add(words.map((word) => resolve(word)));
  if (failed.length) throw new Refused(failed.join("\n"));
  // Started in a project, it means that one. In the home folder it means none yet.
  if (!service && !words.length && !backend.folders.length) await add([process.cwd()]);

  const status = async (): Promise<Status> => ({
    host: host.status(), port: host.listensOn, guests: host.guests(), folders: backend.folders.map(({ folder }) => folder),
    agents: (await backend.agents()).map(({ runtime, problem }) => ({ name: AGENT_NAMES[runtime], ...(problem ? { problem } : {}) })),
  });
  const value = <T>(result: ChatResult<T>) => (result.ok ? result.value : { error: result.error });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    control.close();
    await host.stop();
    await backend.stop();
    process.exit(0);
  };
  const control = await serveControl(socket, async (request) => {
    switch (request.command) {
      case "status": return { ...await status(), failed: await add(Array.isArray(request.folders) ? request.folders.map(String) : []) };
      case "link": return value(host.invite(request.access === "chat" ? "chat" : "full"));
      case "remove": {
        const wanted = String(request.name);
        const guests = host.guests();
        // The id first: a computer could take another one's id as its name.
        const byId = guests.filter(({ id }) => shortKey(id) === wanted);
        const found = byId.length ? byId : guests.filter(({ name }) => name.toLowerCase() === wanted.toLowerCase());
        if (found.length > 1) return { error: `More than one computer has this name. Use the id: ${found.map(({ id }) => shortKey(id)).join(" or ")}` };
        for (const { id } of found) await host.remove(id);
        return { removed: found.map(({ name }) => name) };
      }
      case "stop":
        setImmediate(() => void stop());
        return {};
      default: return { error: "The running server is another version. Restart it." };
    }
  });
  // Under nohup a hangup is ignored, and a handler would undo that.
  for (const signal of ["SIGINT", "SIGTERM", ...(process.stdout.isTTY ? ["SIGHUP"] as const : [])] as const) process.on(signal, () => void stop());
  await host.start();
  if (service) return log("started");

  const now = await status();
  sayStatus(now);
  if (now.host.state !== "on") {
    say("\nConnect it to your network, or put Tailscale on this computer and on yours: tailscale.com");
    say("The server goes on and looks again every minute.");
  } else if (!now.guests.length) {
    const invite = host.invite(access);
    if (invite.ok) sayLink(invite.value);
  }
  say(`\nTo keep it running after you log out: ${SELF} service install`);
  if (!process.stdin.isTTY) return;
  say("Press Enter for a new link, Ctrl+C to stop.");
  createInterface({ input: process.stdin }).on("line", () => {
    const invite = host.invite(access);
    if (invite.ok) sayLink(invite.value);
    else say(invite.error);
  });
}

async function service({ words: [verb, ...words], access, address }: Options): Promise<void> {
  const host = thisHost();
  if (verb === "uninstall") {
    const removed = await uninstallService(host);
    if (!removed.ok) throw new Refused(removed.error);
    return say("The service is stopped and removed. Your chats and connected computers are kept.");
  }
  if (verb !== "install") throw new Refused(`Write ${SELF} service install, or ${SELF} service uninstall.`);
  listenOn(address, false);
  prepareDir();
  // One started by hand would keep the port, and end with this terminal.
  const running = await askControl<Status>(socket, { command: "status" });
  if (running && await serviceState(host) !== "running") {
    await ask({ command: "stop" });
    for (let tries = 0; tries < 40 && await askControl(socket, { command: "status" }).catch(() => null); tries++) await new Promise((next) => setTimeout(next, 250));
  }
  // The first folder, when none was added before.
  if (!running) {
    const backend = new ServerBackend({ dir, log, loadDriver: loadChatDriver, prepare: prepareServerLaunch, agents: installedAgents, event() {}, changed() {} });
    if (!backend.folders.length && !words.length) await backend.addFolder(process.cwd());
    await backend.stop();
  }
  const cli = await copyApp(resolve(__dirname), join(dir, "app"), __VERSION__);
  const installed = await installService(host, { node: process.execPath, cli, stateHome, ...(address ? { address } : {}), path: servicePath(process.env.PATH ?? ""), log: join(dir, "server.log") });
  if (!installed.ok) throw new Refused(installed.error);
  let status: Status | null = null;
  for (let tries = 0; tries < 40 && !status; tries++) {
    await new Promise((next) => setTimeout(next, 250));
    status = await askControl<Status>(socket, { command: "status", folders: words.map((word) => resolve(word)) }).catch(() => null);
  }
  if (!status) throw new Refused(host.platform === "linux" ? "The service did not start. See: journalctl --user -u codara-studio" : `The service did not start. See ${join(dir, "server.log")}`);
  say("The service is installed and runs.");
  sayStatus(status);
  if (installed.note) say(`\n${installed.note}`);
  if (!status.guests.length && status.host.state === "on") sayLink(await ask<ComputerInvite>({ command: "link", access }));
}

async function main(args: string[]): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h") || args[0] === "help") return say(HELP);
  if (args[0] === "--version" || args[0] === "-v") return say(__VERSION__);
  if (process.platform === "win32") throw new Refused("The server needs Linux or macOS. On Windows, install Codara Studio and turn on “Let other computers connect” in Settings, Machines.");
  if (Number(process.versions.node.split(".")[0]) < 22) throw new Refused(`The server needs Node.js 22 or newer. This is ${process.versions.node}.`);
  if (process.getuid?.() === 0) say("Careful: this runs as root, and so do the agents. A normal user is safer.\n");
  const [first, ...rest] = args;
  const options = parse(["link", "status", "remove", "service", "run"].includes(first) ? rest : args);
  switch (first) {
    case "link": return sayLink(await ask<ComputerInvite>({ command: "link", access: options.access }));
    case "status": {
      sayStatus(await ask<Status>({ command: "status" }));
      const state = await serviceState(thisHost());
      return say(`Service: ${state === "none" ? "not installed" : state}`);
    }
    case "remove": {
      if (!options.words.length) throw new Refused(`Write the computer's name or id, as ${SELF} status shows it.`);
      const { removed } = await ask<{ removed: string[] }>({ command: "remove", name: options.words.join(" ") });
      if (!removed.length) throw new Refused("No computer has this name or id.");
      return say(`${removed.join(", ")} cannot connect any more.`);
    }
    case "service": return service(options);
    // What the service starts.
    case "run": return serve(options, true);
    default: return serve(options, false);
  }
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Refused ? error.message : `Codara could not start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
