import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, type Duplex, type Readable } from "node:stream";
import type { AgentMachine, MachineChild } from "../chat-engine/machine";
import { shQuote } from "./sh-quote";

// Chat's agents on an SSH machine. Each one is a command on the host's shared
// connection, with its input and output on the channel. It ends with the
// channel: the end of its input is every agent's own signal to save and leave.
// One that does not take it is ended there, also when this computer is gone.

export interface MachineChannel extends Duplex {
  stderr: Readable;
  close(): void;
}

export interface MachineConnection {
  /** `opened` runs before anything can come from the channel. */
  command(command: string, opened: (channel: MachineChannel) => void): Promise<void>;
}

const GRACE_MS = 5_000;
const TERM_MS = 2_000;
const RUN_MS = 20_000;
const LOOK_DELAY_MS = 500;
const MAX_RUN_BYTES = 512 * 1024 * 1024;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Terminals there read the user's own shell files, which put agents on PATH
// and may hold their sign-in, so the agent starts from that shell too. What
// those files print goes nowhere, and they cannot read the agent's input.
// The shell itself hands that over: an interactive bash keeps 3, 4 and 5 from
// whatever it starts. The bash of a Mac closes 3 to 19 as it logs in.
// The watcher outlives both: what is left of the agent's group goes once the
// agent is gone, or a moment after the connection is. On some servers that
// process is not the user's to signal, and only a new parent tells it went.
const START = `exec 3<&0 4>&1 5>&2 </dev/null >/dev/null 2>&1
printf '%s %s\\n' "$CODARA_MARK" "$$" >&4
(
  trap '' TERM HUP
  parent() { ps -o ppid= -p "$$"; }
  first=$(parent); own=; kill -0 "$PPID" && own=1
  linked() { if [ "$own" ]; then kill -0 "$PPID"; else [ "$(parent)" = "$first" ]; fi; }
  while kill -0 "$$"; do
    if linked; then sleep 2; else sleep 5; linked || break; fi
  done
  kill -TERM "-$$"; sleep 3; kill -KILL "-$$"
) 3<&- 4>&- 5>&- &
case "\${SHELL##*/}" in
  bash) exec "$SHELL" -c 'exec 23<&3 24>&4 25>&5; exec "$SHELL" -ilc "exec sh -c \\"\\$CODARA_RUN\\" <&23 >&24 2>&25 23<&- 24>&- 25>&-"' ;;
  zsh|ksh|fish) exec "$SHELL" -ilc 'exec sh -c "$CODARA_RUN" <&3 >&4 2>&5' ;;
  *) exec sh -lc 'exec sh -c "$CODARA_RUN" <&3 >&4 2>&5' ;;
esac`;

const KNOWN_FOLDERS = "$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/snap/bin";

export function startCommand(mark: string, command: { file: string; args: string[] }, options: { cwd?: string; env: NodeJS.ProcessEnv }): string {
  const env = Object.entries(options.env).flatMap(([key, value]) =>
    (value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? [`export ${key}=${shQuote(value)}`] : []));
  const run = [
    "unset CODARA_RUN CODARA_MARK",
    `export PATH="$PATH:${KNOWN_FOLDERS}"`,
    ...env,
    ...(options.cwd ? [`cd ${shQuote(options.cwd)} || exit 1`] : []),
    `exec ${[command.file, ...command.args].map(shQuote).join(" ")} 3<&- 4>&- 5>&-`,
  ].join("\n");
  return `CODARA_MARK=${shQuote(mark)} CODARA_RUN=${shQuote(run)} exec sh -c ${shQuote(START)}`;
}

interface Entry { pid: number; ppid: number; started: string }

const LIST = "LC_ALL=C ps -axo pid=,ppid=,lstart=";

function processes(output: string): Entry[] {
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), started: match[3] }] : [];
  });
}

function below(root: number, all: Entry[]): Entry[] {
  const inside = new Set([root]);
  for (let before = 0; before !== inside.size;) {
    before = inside.size;
    for (const { pid, ppid } of all) if (inside.has(ppid)) inside.add(pid);
  }
  return all.filter(({ pid }) => pid !== root && inside.has(pid));
}

class SshChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** A pid here would be signalled on this computer. */
  readonly pid = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private there: number | null = null;
  private channel: MachineChannel | null = null;
  private gone = false;
  private readonly exited: Promise<void>;
  private ending: Promise<void> | null = null;
  /** What it had started at the last look. */
  private owned: Entry[] = [];
  private look: NodeJS.Timeout | null = null;
  private reaped: Promise<void> = Promise.resolve();

  constructor(private readonly machine: SshMachine, command: (opened: (channel: MachineChannel) => void) => Promise<void>, private readonly mark: string) {
    super();
    this.exited = new Promise((resolve) => this.once("gone", resolve));
    command((channel) => this.attach(channel)).catch((error: unknown) => {
      this.stdout.end();
      this.stderr.end();
      this.finish();
      this.emit("error", error instanceof Error ? error : new Error(String(error)));
    });
  }

  private finish(): void {
    this.gone = true;
    if (this.look) clearTimeout(this.look);
    if (!this.ending) this.reaped = this.reap(this.owned);
    this.emit("gone");
  }

  private attach(channel: MachineChannel): void {
    this.channel = channel;
    let reported = false;
    channel.on("exit", (code: number | null, signal?: string) => {
      reported = true;
      this.exitCode = code;
      if (signal) this.signalCode = `SIG${signal.replace(/^SIG/, "")}` as NodeJS.Signals;
    });
    channel.on("error", () => undefined);
    this.stdin.on("error", () => undefined);
    this.stdin.pipe(channel);
    channel.stderr.pipe(this.stderr);
    this.skipToMark(channel);
    channel.once("close", () => {
      // An end without a status is the connection's, not the agent's.
      if (!reported && !this.killed && !this.ending) this.machine.lost = true;
      this.stdin.unpipe(channel);
      this.stdout.end();
      this.stderr.end();
      this.finish();
      this.emit("exit", this.exitCode, this.signalCode);
      this.emit("close", this.exitCode, this.signalCode);
    });
    if (this.killed) channel.close();
  }

  /** A server may print a greeting first. The agent's own output starts after the mark. */
  private skipToMark(channel: MachineChannel): void {
    let seen = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      const at = seen.indexOf(`${this.mark} `);
      const end = at < 0 ? -1 : seen.indexOf(10, at);
      if (end < 0) return;
      this.there = Number(seen.subarray(at + this.mark.length + 1, end).toString("utf8")) || null;
      channel.off("data", read);
      const rest = seen.subarray(end + 1);
      if (rest.length) this.stdout.write(rest);
      channel.pipe(this.stdout);
    };
    channel.on("data", read);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.gone) return false;
    this.killed = true;
    // It leads the session sshd made for it, so its number names the whole group.
    // No "--" before it: dash does not take one.
    if (this.there) void this.machine.run('kill -"$1" "-$2"', [signal.replace(/^SIG/, ""), String(this.there)]).catch(() => undefined);
    else this.channel?.close();
    return true;
  }

  watchChildren(): void {
    if (this.look) clearTimeout(this.look);
    if (this.gone || this.ending) return;
    this.look = setTimeout(() => void this.machine.list().then((all) => {
      if (this.there && !this.gone) this.owned = below(this.there, all);
    }), LOOK_DELAY_MS);
    this.look.unref();
  }

  endWith(letGo: () => void): Promise<void> {
    return this.ending ??= this.end(letGo);
  }

  private async within(ms: number): Promise<boolean> {
    await Promise.race([this.exited, wait(ms)]);
    return this.gone;
  }

  private async end(letGo: () => void): Promise<void> {
    // Named first: once the agent is gone nothing ties its children to it.
    const owned = this.there && !this.gone ? below(this.there, await this.machine.list()) : [];
    letGo();
    if (!this.channel && !this.gone) this.killed = true;
    if (!(await this.within(GRACE_MS))) {
      this.kill("SIGTERM");
      if (!(await this.within(TERM_MS))) {
        this.kill("SIGKILL");
        if (!(await this.within(TERM_MS))) this.channel?.close();
      }
    }
    await this.exited;
    await this.reaped;
    await this.reap(owned);
  }

  private async reap(owned: Entry[]): Promise<void> {
    for (let attempt = 0; attempt < 6 && owned.length; attempt++) {
      // The start time tells a survivor from a stranger with its number.
      const alive = new Set((await this.machine.list()).map(({ pid, started }) => `${pid} ${started}`));
      const left = owned.filter(({ pid, started }) => alive.has(`${pid} ${started}`));
      if (!left.length) return;
      await this.machine.run('signal=$1; shift; kill -"$signal" "$@"', [attempt < 3 ? "TERM" : "KILL", ...left.map(({ pid }) => String(pid))]).catch(() => undefined);
      await wait(300);
    }
  }
}

export class SshMachine implements AgentMachine {
  lost = false;

  constructor(readonly name: string, private readonly connection: MachineConnection) {}

  spawn(command: { file: string; args: string[] }, options: { cwd?: string; env: NodeJS.ProcessEnv }): MachineChild {
    const mark = `codara-${randomUUID()}`;
    return new SshChild(this, (opened) => this.connection.command(startCommand(mark, command, options), opened), mark) as unknown as MachineChild;
  }

  async run(script: string, args: string[] = [], stdin: string | Buffer = ""): Promise<Buffer> {
    // A server may print a greeting here too. The answer starts after the mark.
    const mark = `codara-${randomUUID()}\n`;
    const command = ["exec sh -c", shQuote(`printf '%s\\n' ${mark.trim()}\n${script}`), "sh", ...args.map(shQuote)].join(" ");
    return new Promise((resolve, reject) => void this.connection.command(command, (channel) => {
      const out: Buffer[] = [];
      let size = 0;
      let code: number | null = null;
      const fail = (why: string) => {
        clearTimeout(timer);
        channel.close();
        reject(new Error(why));
      };
      // Starts again with every piece: a long conversation takes its time on a slow line.
      const timer = setTimeout(() => fail(`${this.name} did not answer in time.`), RUN_MS);
      channel.on("data", (chunk: Buffer) => {
        timer.refresh();
        out.push(chunk);
        if ((size += chunk.length) > MAX_RUN_BYTES) fail(`The answer of ${this.name} is too large.`);
      });
      channel.stderr.resume();
      channel.on("error", () => undefined);
      channel.on("exit", (status: number | null) => { code = status; });
      channel.once("close", () => {
        clearTimeout(timer);
        const answer = Buffer.concat(out);
        const at = answer.indexOf(mark);
        if (code === 0 && at >= 0) resolve(answer.subarray(at + mark.length));
        else reject(new Error(code === null ? `The connection to ${this.name} was lost.` : `A command on ${this.name} failed.`));
      });
      channel.end(stdin);
    }).catch(reject));
  }

  list(): Promise<Entry[]> {
    return this.run(LIST).then((output) => processes(output.toString("utf8")), () => []);
  }
}
