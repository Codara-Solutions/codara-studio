import { MACHINE_CLIS, type MachineAgentSession, type MachineCli, type MachineStats } from "@shared/machines";
import { parseMacVmStat } from "../system-metrics";
import { parseMeminfo, parseProcStatCpu, type CpuTimes } from "../system-metrics-linux";
import { REMOTE_TMUX_SOCKET } from "./remote-agents";

// One exec reads a machine's size and load: CPU, memory, disk, load, which
// agent CLIs are on the login PATH, and the agent sessions of Studio's tmux
// server. Sections are marked so a login profile that prints text cannot be
// mistaken for a reading.
//
// Inside a container /proc describes the host, not the container: a box
// limited to 1 CPU and 1 GiB reads 24 CPUs and 31 GiB there. cgroup v2's
// cpu.max and memory.max hold the real limits, so they win when set. The root
// cgroup has neither file, so a plain host reads /proc as before.

const MARK = "@@codara-probe:";

// A pane is an interactive login shell, and an agent starts from the PATH its
// startup files leave (nvm, Bun and npm prefixes are often set in ~/.bashrc or
// ~/.zshrc, which `sh -l` never reads). So that shell is asked for its PATH.
// It runs the user's startup files: stdin is closed and it is killed after
// 4 seconds, and the caller passes the answer back to later probes. Without an
// answer the login sh's own PATH stands.
const PATH_MARK = "@@codara-path";
const ASK_SHELL_PATH = [
  // Time out the reader too. A job-control child can keep the shell's
  // stdout open in a separate process group after the shell dies.
  `limit() { if command -v timeout >/dev/null 2>&1; then timeout -s KILL 4 "$@"; else perl -e 'setpgrp(0,0) or exit 1; $SIG{ALRM}=sub { kill 9, -$$ }; alarm 4; system @ARGV' -- "$@"; fi; }`,
  `p=; if [ -n "$SHELL" ]; then p=$(limit sh -c '"$1" -ilc "echo ${PATH_MARK}; printenv PATH" | sed -n "/${PATH_MARK}$/{n;p;q;}"' sh "$SHELL" </dev/null 2>/dev/null); fi`,
  `echo "${MARK}path $p"`,
].join("; ");

const script = (shellPath: string | null) => [
  `echo "${MARK}os $(uname -s 2>/dev/null) $(uname -m 2>/dev/null)"`,
  `echo "${MARK}nproc $(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null)"`,
  `if [ -r /proc/stat ]; then echo "${MARK}stat"; head -n 1 /proc/stat; fi`,
  `if [ -r /proc/meminfo ]; then echo "${MARK}meminfo"; cat /proc/meminfo; fi`,
  `if [ -r /proc/loadavg ]; then echo "${MARK}loadavg $(cat /proc/loadavg)"; else echo "${MARK}loadavg $(sysctl -n vm.loadavg 2>/dev/null | tr -d "{}")"; fi`,
  `for f in cpu.max memory.max memory.current memory.stat cpu.stat; do if [ -r "/sys/fs/cgroup/$f" ]; then echo "${MARK}cgroup $f"; cat "/sys/fs/cgroup/$f"; fi; done`,
  `if [ "$(uname -s)" = Darwin ]; then echo "${MARK}memsize $(sysctl -n hw.memsize 2>/dev/null)"; echo "${MARK}vmstat"; vm_stat 2>/dev/null; echo "${MARK}pscpu $(ps -A -o %cpu= 2>/dev/null | awk '{s+=$1} END {print s+0}')"; fi`,
  `echo "${MARK}df"; df -Pk "$HOME" 2>/dev/null | tail -n 1`,
  shellPath === null ? ASK_SHELL_PATH : `p="${shellPath}"`,
  `echo "${MARK}clis$(PATH="\${p:-$PATH}"; for c in ${MACHINE_CLIS.join(" ")}; do command -v "$c" >/dev/null 2>&1 && printf " %s" "$c"; done)"`,
  // Only test presence. Never invoke a provider, read its login file or print its keys.
  `printf '${MARK}login'; [ -s "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json" ] || [ -n "\${ANTHROPIC_API_KEY:+set}\${CLAUDE_CODE_OAUTH_TOKEN:+set}" ] && printf ' claude'`,
  `[ -s "\${CODEX_HOME:-$HOME/.codex}/auth.json" ] || [ -n "\${OPENAI_API_KEY:+set}" ] && printf ' codex'`,
  `[ -s "\${GROK_HOME:-$HOME/.grok}/auth.json" ] || [ -n "\${XAI_API_KEY:+set}" ] && printf ' grok'`,
  `[ -s "\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/auth.json" ] && printf ' pi'; echo`,
  `echo "${MARK}tmux"; tmux -L ${REMOTE_TMUX_SOCKET} list-sessions -F "#{session_name} #{session_created} #{session_attached} #{pane_current_command}\t#{pane_current_path}" 2>/dev/null`,
  `echo "${MARK}end"`,
].join("; ");

/** A PATH that can go back into a double-quoted string as it is. */
export function reusableShellPath(path: string | null): path is string {
  return path !== null && !/["'`$\\\x00-\x1f\x7f]/.test(path);
}

/**
 * The command a connection runs. `shellPath` is the PATH an earlier probe of
 * this machine read; null asks the user's shell for it.
 */
export function buildMachineProbe(shellPath: string | null = null): string {
  const known = reusableShellPath(shellPath) ? shellPath : null;
  return `sh -lc '${script(known).replace(/'/g, "'\\''")}'`;
}

/** What one probe read, before the CPU share (which needs two readings). */
export interface MachineProbeReading {
  os: string;
  arch: string | null;
  hostCpus: number | null;
  /** CPUs from cpu.max, when a quota is set. */
  quotaCpus: number | null;
  /** /proc/stat totals, or cgroup usage when a quota is set. */
  cpuSample: CpuSample | null;
  /** ps' summed %cpu on macOS, already a share of one CPU per CPU. */
  psCpuPercent: number | null;
  memTotalBytes: number | null;
  memUsedBytes: number | null;
  memLimited: boolean;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  load1: number | null;
  clis: MachineCli[];
  /** PATH of the user's shell; empty when it gave none, null when not asked. */
  shellPath: string | null;
  loginHints: MachineCli[];
  sessions: Omit<MachineAgentSession, "attached" | "paneId">[];
  /** False when the probe's last line never arrived (cut short). */
  complete: boolean;
}

export type CpuSample = { kind: "proc"; times: CpuTimes } | { kind: "cgroup"; usageUsec: number };

export function parseMachineProbe(output: string): MachineProbeReading {
  const sections = new Map<string, { arg: string; body: string[] }>();
  let current: { arg: string; body: string[] } | null = null;
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const at = line.indexOf(MARK);
    if (at >= 0) {
      const rest = line.slice(at + MARK.length);
      const space = rest.indexOf(" ");
      const name = space < 0 ? rest : rest.slice(0, space);
      const arg = space < 0 ? "" : rest.slice(space + 1).trim();
      // cgroup files share one marker name; key them by file.
      const key = name === "cgroup" ? `cgroup ${arg}` : name;
      current = { arg, body: [] };
      sections.set(key, current);
      continue;
    }
    current?.body.push(line);
  }
  const arg = (name: string) => sections.get(name)?.arg ?? "";
  const body = (name: string) => sections.get(name)?.body.join("\n") ?? null;
  const num = (value: string | undefined | null): number | null => {
    if (value === undefined || value === null || value.trim() === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  const [osName = "", arch] = arg("os").split(/\s+/);
  const os = osName.toLowerCase() || "unknown";
  const hostCpus = num(arg("nproc"));

  const quotaCpus = parseCpuMax(body("cgroup cpu.max"));
  const memMax = parseCgroupNumber(body("cgroup memory.max"));
  const memCurrent = parseCgroupNumber(body("cgroup memory.current"));
  const cgroupUsage = parseCgroupCpuUsage(body("cgroup cpu.stat"));

  let cpuSample: CpuSample | null = null;
  if (quotaCpus !== null && cgroupUsage !== null) cpuSample = { kind: "cgroup", usageUsec: cgroupUsage };
  else {
    const stat = body("stat");
    const parsed = stat ? parseProcStatCpu(stat) : null;
    if (parsed) cpuSample = { kind: "proc", times: parsed.total };
  }

  let memTotalBytes: number | null = null;
  let memUsedBytes: number | null = null;
  const meminfoText = body("meminfo");
  const meminfo = meminfoText ? parseMeminfo(meminfoText) : null;
  if (meminfo) {
    memTotalBytes = meminfo.totalBytes;
    memUsedBytes = meminfo.totalBytes - meminfo.availableBytes;
  } else if (os === "darwin") {
    memTotalBytes = num(arg("memsize"));
    memUsedBytes = parseMacVmStat(body("vmstat") ?? "")?.usedBytes ?? null;
  }
  // A limit above the host's memory is no limit.
  const memLimited = memMax !== null && (memTotalBytes === null || memMax < memTotalBytes);
  if (memLimited && memMax !== null) {
    memTotalBytes = memMax;
    // Page cache the kernel can drop counts in memory.current; leave it out
    // the way MemAvailable does.
    const inactiveFile = parseMemoryStatField(body("cgroup memory.stat"), "inactive_file") ?? 0;
    memUsedBytes = memCurrent === null ? null : Math.max(0, memCurrent - inactiveFile);
  }

  const df = (body("df") ?? "").trim().split(/\s+/);
  // Filesystem 1024-blocks Used Available Capacity Mounted-on
  const diskTotalBytes = df.length >= 6 ? kib(num(df[1])) : null;
  const diskFreeBytes = df.length >= 6 ? kib(num(df[3])) : null;

  const load1 = num(arg("loadavg").split(/\s+/)[0]);

  const cliList = (section: string) => arg(section)
    .split(/\s+/)
    .filter((name): name is MachineCli => (MACHINE_CLIS as readonly string[]).includes(name));

  const sessions: Omit<MachineAgentSession, "attached" | "paneId">[] = [];
  for (const line of sections.get("tmux")?.body ?? []) {
    const [info, cwd, trailing] = line.split("\t");
    const [name, created, clients, ...command] = info.trim().split(/\s+/);
    if (!name?.startsWith("codara-")) continue;
    const createdSec = num(created);
    sessions.push({
      name,
      createdAt: createdSec === null ? null : createdSec * 1000,
      command: command.join(" ") || null,
      ...(cwd?.startsWith("/") && trailing === undefined && !/[\x00-\x1f\x7f]/.test(cwd) ? { cwd } : {}),
      openElsewhere: (num(clients) ?? 0) > 0,
    });
  }

  return {
    os,
    arch: arch || null,
    hostCpus,
    quotaCpus,
    cpuSample,
    psCpuPercent: os === "darwin" ? num(arg("pscpu")) : null,
    memTotalBytes,
    memUsedBytes,
    memLimited,
    diskTotalBytes,
    diskFreeBytes,
    load1,
    clis: cliList("clis"),
    shellPath: sections.get("path")?.arg ?? null,
    loginHints: cliList("login"),
    sessions,
    complete: sections.has("end"),
  };
}

/**
 * The stats a row shows. CPU share comes from the change since the previous
 * reading of the same machine; ps' figure on macOS stands alone.
 */
export function machineStatsFrom(
  reading: MachineProbeReading,
  previous: { sample: CpuSample | null; at: number } | null,
  now: number,
): MachineStats {
  const effectiveCpus =
    reading.quotaCpus !== null
      ? Math.min(reading.quotaCpus, reading.hostCpus ?? reading.quotaCpus)
      : reading.hostCpus;
  let cpuPercent: number | null = null;
  const sample = reading.cpuSample;
  const prior = previous?.sample;
  if (sample && prior && sample.kind === prior.kind) {
    if (sample.kind === "proc" && prior.kind === "proc") {
      const total = sample.times.total - prior.times.total;
      const idle = sample.times.idle - prior.times.idle;
      if (total > 0 && idle >= 0) cpuPercent = ((total - idle) / total) * 100;
    } else if (sample.kind === "cgroup" && prior.kind === "cgroup" && previous && effectiveCpus) {
      const wallUsec = (now - previous.at) * 1000;
      const used = sample.usageUsec - prior.usageUsec;
      if (wallUsec > 0 && used >= 0) cpuPercent = (used / (wallUsec * effectiveCpus)) * 100;
    }
  } else if (reading.psCpuPercent !== null && effectiveCpus) {
    cpuPercent = reading.psCpuPercent / effectiveCpus;
  }
  return {
    os: reading.os,
    arch: reading.arch,
    cpus: effectiveCpus,
    cpuLimited: reading.quotaCpus !== null && (reading.hostCpus === null || reading.quotaCpus < reading.hostCpus),
    cpuPercent: cpuPercent === null ? null : Math.max(0, Math.min(100, Math.round(cpuPercent))),
    memTotalBytes: reading.memTotalBytes,
    memUsedBytes: reading.memUsedBytes,
    memLimited: reading.memLimited,
    diskTotalBytes: reading.diskTotalBytes,
    diskFreeBytes: reading.diskFreeBytes,
    load1: reading.load1,
    clis: reading.clis,
    loginHints: reading.loginHints,
    readAt: now,
  };
}

function kib(value: number | null): number | null {
  return value === null ? null : value * 1024;
}

/** `max 100000` or `200000 100000`: quota and period in microseconds. */
function parseCpuMax(text: string | null): number | null {
  const [quota, period] = (text ?? "").trim().split(/\s+/);
  const q = Number(quota);
  const p = Number(period);
  if (!quota || quota === "max" || !Number.isFinite(q) || !Number.isFinite(p) || p <= 0) return null;
  return Math.round((q / p) * 100) / 100;
}

function parseCgroupNumber(text: string | null): number | null {
  const value = (text ?? "").trim();
  if (!value || value === "max") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseCgroupCpuUsage(text: string | null): number | null {
  return parseMemoryStatField(text, "usage_usec");
}

function parseMemoryStatField(text: string | null, field: string): number | null {
  const match = new RegExp(`^${field}\\s+(\\d+)$`, "m").exec(text ?? "");
  return match ? Number(match[1]) : null;
}
