import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";

// Where a chat's agent runs when that is not this computer. Drivers start and
// read through it; without one they use this computer's own processes and files.

export interface MachineChild extends ChildProcessWithoutNullStreams {
  /**
   * `letGo` asks the agent to end by itself. Resolves once it and what it
   * started are gone there, or can no longer be reached.
   */
  endWith(letGo: () => void): Promise<void>;
  /** Looks soon at what it started, which could not be found once it crashed. */
  watchChildren(): void;
}

export interface AgentMachine {
  /** What the user calls it. */
  readonly name: string;
  /** The connection dropped, and its agents with it. */
  readonly lost: boolean;
  /** In the folder and with the environment a terminal there has, plus `env`. */
  spawn(command: { file: string; args: string[] }, options: { cwd?: string; env: NodeJS.ProcessEnv }): MachineChild;
  /** A POSIX `sh` script; `args` are its $1, $2... Rejects when it fails. */
  run(script: string, args?: string[], stdin?: string | Buffer): Promise<Buffer>;
}

/** Set for an agent on another machine, which has no process here to signal. */
export const endsThere = (child: ChildProcess): MachineChild["endWith"] | undefined =>
  (child as Partial<MachineChild>).endWith?.bind(child);

export async function machineOutput(machine: AgentMachine, command: { file: string; args: string[] }, env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<string | null> {
  const child = machine.spawn(command, { env });
  const said: string[] = [];
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => { said.push(chunk); });
  child.stdin.end();
  let timer: NodeJS.Timeout | undefined;
  const code = await new Promise<number | null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    child.once("error", () => resolve(null));
    child.once("close", (exit: number | null) => resolve(exit));
  });
  clearTimeout(timer);
  if (child.exitCode === null) void child.endWith(() => undefined);
  return code === 0 ? said.join("") : null;
}

/** Rejects when the machine cannot be asked. */
export const machineHas = async (machine: AgentMachine, path: string): Promise<boolean> =>
  (await machine.run('[ ! -e "$1" ] || printf yes', [path])).toString("utf8") === "yes";

/** Undefined when it is missing, null when it is larger than `max` or cannot be read. */
export async function machineText(machine: AgentMachine, path: string, max: number): Promise<string | null | undefined> {
  const script = '[ -e "$1" ] || { printf missing; exit 0; }; [ -f "$1" ] && [ "$(wc -c < "$1")" -le "$2" ] || exit 1; printf "here:"; cat -- "$1"';
  const answer = await machine.run(script, [path, String(max)]).then((bytes) => bytes.toString("utf8"), () => null);
  return answer === null ? null : answer === "missing" ? undefined : answer.slice("here:".length);
}

/** A file only the user there can read, in a folder of its own. */
export async function machineTempFile(machine: AgentMachine, name: string, content: string): Promise<{ file: string; remove(): Promise<void> }> {
  const made = await machine.run('umask 077; dir=$(mktemp -d "${TMPDIR:-/tmp}/codara-chat-XXXXXX") && cat > "$dir/$1" && printf %s "$dir"', [name], content);
  const dir = made.toString("utf8");
  if (!/^\/.*\/codara-chat-[A-Za-z0-9]+$/.test(dir)) throw new Error(`Studio could not write to the temporary folder on ${machine.name}.`);
  return {
    file: `${dir}/${name}`,
    remove: () => machine.run('rm -f -- "$1/$2" && rmdir -- "$1"', [dir, name]).then(() => undefined, () => undefined),
  };
}
