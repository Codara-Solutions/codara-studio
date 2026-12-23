import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { parseRemotePath, type RemoteHostConfig } from "@shared/remote";
import type { MachineAttachment } from "@shared/machines";
import type { Workspace } from "@shared/types";
import { RESTORED_SSH_OUTPUT_MARKER_TEXT } from "../../shared/terminal-scrollback";
import { renderScrollbackForDisplay } from "../terminal-scrollback-render";
import { execScript, REMOTE_TMUX_SOCKET, remoteAgentSessionName, TMUX_CHECK } from "./remote-agents";
import { shQuote, type ExecOptions, type ExecResult } from "./connections";

interface HistoryConnection {
  host: RemoteHostConfig;
  readonly verifiedHostKey?: string;
  exec(command: string, opts: ExecOptions): Promise<ExecResult>;
}

interface HistoryInput {
  conn: HistoryConnection;
  workspace: () => Workspace | undefined;
  paneId: string;
  cwd: string;
  attachment?: MachineAttachment;
  agentPane: boolean;
  cols: number;
  rows: number;
}

const LIMIT = 256 * 1024;
const MAX_LINES = 3000;
const pending = new Map<string, Promise<void>>();

function binding(input: HistoryInput): string | null {
  const { conn, paneId, attachment } = input;
  const { host, verifiedHostKey } = conn;
  const ws = input.workspace();
  if (!ws?.id || !ws.remote || !verifiedHostKey || !paneId || paneId.length > 256) return null;
  const root = parseRemotePath(ws.cwd);
  const cwd = parseRemotePath(input.cwd);
  if (!root || !cwd || [root.hostId, cwd.hostId, ws.remote.hostId].some((id) => id !== host.id)) return null;
  const relative = posix.relative(root.path, cwd.path);
  if (relative === ".." || relative.startsWith("../")) return null;
  if (attachment && (attachment.hostId !== host.id || !/^codara-[A-Za-z0-9_-]{1,64}$/.test(attachment.name) ||
      !Number.isSafeInteger(attachment.createdAt) || attachment.createdAt <= 0 || attachment.createdAt % 1000)) return null;
  return createHash("sha256").update(JSON.stringify([
    host.id, host.host, host.port, host.username, verifiedHostKey, ws.id, ws.cwd, paneId,
    attachment?.name, attachment?.createdAt,
  ])).digest("hex");
}

// Only hashes and constrained tmux identifiers enter commands. The SSH shell
// and its command history never see saved output. A truncated stdin (e.g.
// losing the network during quit) must leave the previous file intact.
function command(key: string, input: HistoryInput, pinned: string, token?: string, bytes?: number): string {
  const name = input.attachment?.name ?? remoteAgentSessionName(input.paneId);
  const target = shQuote("=" + name);
  const tmux = `tmux -L ${REMOTE_TMUX_SOCKET} -f /dev/null`;
  const stamp = `${tmux} list-panes -s -t ${target} -F '#{session_name} #{session_created} #{pid} #{pane_id} #{pane_pid}' 2>/dev/null`;
  const script = [
    'set -eu; umask 077; test -n "$HOME"; dir="$HOME/.codara-terminal-history"',
    'test ! -L "$dir"',
    `file="$dir/${key}"`,
    'stamp=plain; lines=0',
  ];
  if (input.agentPane) {
    script.push(TMUX_CHECK, `if test -n "$t"; then stamp=$(${stamp}) || exit 1`, 'set -f; set -- $stamp; test "$#" = 5',
      `test "$1" = ${shQuote(name)}`,
      `lines=$(${tmux} display-message -p -t "$4" '#{history_size}')`);
    if (input.attachment) script.push(`test "$2" = ${input.attachment.createdAt / 1000}`);
    if (token) script.push(`test "$(${tmux} show-options -qv -t ${target}: @codara-history-channel)" = ${shQuote(token)}`);
    script.push(input.attachment ? "else exit 1; fi" : "fi");
  }
  if (pinned) script.push(`test "$stamp" = ${shQuote(pinned)}`);
  script.push(`printf '%s\\n%s\\n' "$stamp" "$lines"`);
  if (bytes !== undefined) {
    script.push(
      'test -d "$dir" || mkdir -m 700 "$dir" || test -d "$dir"',
      'tmp=$(mktemp "$dir/.new.XXXXXXXX")',
      `trap 'rm -f "$tmp"' EXIT`,
      `printf '%s\\n' "$stamp" > "$tmp"`,
      'header=$(wc -c < "$tmp")',
      'cat >> "$tmp"',
      `test "$(wc -c < "$tmp")" -eq "$((header + ${bytes}))"`,
      'mv -f "$tmp" "$file"; trap - EXIT',
    );
  } else {
    script.push(
      'test -f "$file" && test ! -L "$file" || exit 1',
      'exec 3< "$file"; IFS= read -r saved <&3; test "$saved" = "$stamp"',
      `head -c ${LIMIT * 2} <&3`,
    );
    if (input.agentPane) {
      // Only the lines above the screen. Attach redraws the screen itself.
      script.push(
        `if test "$lines" -gt 0; then ${tmux} capture-pane -p -t "$4" -S -${MAX_LINES} -E -1 | tail -c ${LIMIT}; fi`,
        `test "$stamp" = plain || test "$(${stamp})" = "$stamp"`,
      );
    }
  }
  return execScript(script.join("; "));
}

export function guestHistory(input: HistoryInput) {
  const identity = binding(input);
  if (!identity) return;
  const key: string = identity;
  const token = randomUUID();
  const current = () => input.workspace()?.remote?.guestHistory === true && binding(input) === key;
  const options = { quiet: true, timeoutMs: 3000, maxBuffer: LIMIT * 3, stillAttached: current };
  let chunks: Buffer[] = [];
  let size = 0;
  let timer: NodeJS.Timeout | undefined;
  let dirty = false;
  let pinned = "";
  let savedLines = 0;

  // tmux keeps its session's output itself, lines printed while saving was
  // off included, and draws them again on every attach. Those bytes cannot be
  // told apart from new output, so a tmux session's record holds none.
  const inTmux = () => pinned !== "" && pinned !== "plain";

  function checkSession(result: ExecResult) {
    if (result.code !== 0 || !current()) return false;
    const [stamp, count] = result.stdout.split("\n", 2);
    if (pinned && stamp !== pinned) return false;
    if (stamp === "plain" ? input.attachment : !input.agentPane || !/^codara-[\w-]+ \d+ \d+ %\d+ \d+$/.test(stamp)) return false;
    if (!/^\d{1,9}$/.test(count)) return false;
    pinned = stamp;
    savedLines = Number(count);
    if (inTmux()) {
      chunks = [];
      size = 0;
    }
    return true;
  }

  function append(chunk: Buffer) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > 2 * LIMIT || chunks.length > 4096) {
      chunks = [Buffer.from(Buffer.concat(chunks).subarray(-LIMIT))];
      size = chunks[0].length;
    }
  }

  async function restore(reconnect = false): Promise<string> {
    if (!current()) return "";
    try {
      await pending.get(key);
      const previous = savedLines;
      const result = await input.conn.exec(command(key, input, pinned, reconnect ? token : undefined), options);
      if (!checkSession(result)) return "";
      const [, , json, ...history] = result.stdout.split("\n");
      const record = JSON.parse(json);
      if (record.key !== key || typeof record.raw !== "string" || record.raw.length > LIMIT * 2 ||
          !Number.isSafeInteger(record.cols) || !Number.isSafeInteger(record.rows)) return "";
      if (reconnect && savedLines <= previous && previous < 50_000) return "";
      const captured = input.agentPane
        ? (reconnect && previous < savedLines ? history.slice(previous - savedLines - 1) : history).join("\n") : "";
      const raw = Buffer.from(record.raw, "base64");
      if (raw.length > LIMIT || raw.toString("base64") !== record.raw) return "";
      const text = inTmux()
        ? captured.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "").replace(/\n/g, "\r\n")
        : await renderScrollbackForDisplay([raw], record.cols, record.rows, { maxLines: MAX_LINES, maxChars: LIMIT });
      if (!current() || !text.trim()) return "";
      // The next save replaces the file, so it must carry what the file held.
      if (!inTmux()) append(Buffer.from(text + "\r\n".repeat(Math.min(input.rows, 500))));
      return text + `\x1b[0m\r\n\x1b[2m${RESTORED_SSH_OUTPUT_MARKER_TEXT}\x1b[0m\r\n`;
    } catch {
      return "";
    }
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!dirty || !current()) return pending.get(key);
    dirty = false;
    const save = async () => {
      // Until the host has said whether tmux holds this agent, send no output.
      const output = input.agentPane && pinned !== "plain" ? [] : chunks;
      const raw = Buffer.concat(output).subarray(-LIMIT).toString("base64");
      const stdin = JSON.stringify({ key, raw, cols: input.cols, rows: input.rows }) + "\n";
      const result = await input.conn.exec(command(key, input, pinned, token, Buffer.byteLength(stdin)), { ...options, stdin });
      return checkSession(result);
    };
    const write = (pending.get(key) ?? Promise.resolve()).then(async () => {
      if (!current()) return;
      const unknown = input.agentPane && !pinned;
      if (!(await save()) || (unknown && !inTmux() && !(await save()))) dirty = true;
    }).catch(() => { dirty = true; }).finally(() => {
      if (pending.get(key) === write) pending.delete(key);
    });
    pending.set(key, write);
    return write;
  }

  return {
    token, restore, flush,
    record(data: string | Buffer) {
      if (input.workspace()?.remote?.guestHistory !== true) return;
      if (!inTmux()) append(Buffer.isBuffer(data) ? data : Buffer.from(data));
      dirty = true;
      timer ??= setTimeout(flush, input.agentPane && !pinned ? 1000 : 10_000);
    },
  };
}
