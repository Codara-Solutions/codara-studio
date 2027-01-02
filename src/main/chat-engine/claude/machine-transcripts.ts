import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { machineOutput, type AgentMachine } from "../machine";

// Claude keeps its conversations where it runs. One on another machine is
// copied here to be read, by the same code as any other, and removed with the chat.

const CONFIG = { file: "sh", args: ["-c", 'printf "\\n<%s>\\n" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"'] };
const FIND = 'for file in "$2"/projects/*/"$1.jsonl"; do [ -f "$file" ] && printf %s "$file" && exit 0; done; exit 0';

// Every file as "<bytes> <name>\n" and then the bytes: a file that grows
// meanwhile is cut at the size it was announced with.
const READ = `cd "$1" || exit 1
for file in "$2.jsonl" "$2"/subagents/*.jsonl "$2"/subagents/*.meta.json; do
  [ -f "$file" ] || continue
  size=$(($(wc -c < "$file")))
  printf '%s %s\\n' "$size" "$file"
  head -c "$size" < "$file"
done`;

export class MachineTranscripts {
  private home: Promise<string> | null = null;
  /** Its folder there, for each conversation copied so far. */
  private readonly folders = new Map<string, string>();

  private config: Promise<string | null> | null = null;

  constructor(private readonly machine: AgentMachine) {}

  /** The copy, or null before its first message. */
  async fetch(sessionId: string): Promise<string | null> {
    if (!/^[\w-]+$/.test(sessionId)) return null;
    // The user's shell files there can move it, so it is asked the way Claude is started.
    // A shell can print a warning around it.
    const config = await (this.config ??= machineOutput(this.machine, CONFIG, {}).then((said) => /^<(.+)>$/m.exec(said ?? "")?.[1] ?? null));
    if (!config) {
      this.config = null;
      throw new Error(`The conversation could not be read from ${this.machine.name}.`);
    }
    const path = (await this.machine.run(FIND, [sessionId, config])).toString("utf8");
    if (!path) return null;
    const folder = path.slice(0, path.lastIndexOf("/"));
    const bytes = await this.machine.run(READ, [folder, sessionId]);
    const home = await (this.home ??= mkdtemp(join(tmpdir(), "codara-claude-chat-")));
    for (let at = 0; at < bytes.length;) {
      const end = bytes.indexOf(10, at);
      const [, size, name] = /^(\d+) (.+)$/.exec(bytes.toString("utf8", at, end < 0 ? undefined : end)) ?? [];
      if (end < 0 || !name) throw new Error(`The conversation could not be read from ${this.machine.name}.`);
      at = end + 1 + Number(size);
      // The names come from there, and become paths here.
      const inside = name.startsWith(`${sessionId}/subagents/`) ? name.slice(sessionId.length + "/subagents/".length) : null;
      if (name !== `${sessionId}.jsonl` && !(inside && /^[\w-][\w.-]*$/.test(inside))) continue;
      const target = inside ? join(home, sessionId, "subagents", inside) : join(home, name);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes.subarray(end + 1, at), { mode: 0o600 });
    }
    this.folders.set(sessionId, folder);
    return join(home, `${sessionId}.jsonl`);
  }

  /** Takes a conversation that was written beside the copy back to the machine. */
  async store(beside: string, id: string): Promise<void> {
    const folder = this.folders.get(basename(beside, ".jsonl"));
    if (!folder) throw new Error("The conversation has no folder there.");
    const copy = await readFile(join(dirname(beside), `${id}.jsonl`));
    await this.machine.run('umask 077; cd "$1" && cat > ".$2.tmp" && mv -- ".$2.tmp" "$2.jsonl"', [folder, id], copy);
  }

  async remove(): Promise<void> {
    const home = this.home;
    this.home = null;
    this.folders.clear();
    if (home) await rm(await home, { recursive: true, force: true }).catch(() => undefined);
  }
}
