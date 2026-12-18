import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { normalizeCommandForMatch, parseWindowsCensusList } from "./agent-hibernation-census";

const exec = promisify(execFile);
let activeProbes = 0;

export async function readWindowsCaller(pid: number, clientPort: number, serverPort: number): Promise<string> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !isPort(clientPort) || !isPort(serverPort)) throw new Error("Invalid caller.");
  const shell = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    `$peer = @(Get-NetTCPConnection -LocalPort ${clientPort} | Where-Object { $_.RemotePort -eq ${serverPort} -and $_.OwningProcess -eq ${pid} -and $_.LocalAddress -eq '127.0.0.1' -and $_.RemoteAddress -eq '127.0.0.1' -and $_.State -eq 'Established' })`,
    "if ($peer.Count -ne 1) { throw 'No matching local connection' }",
    "$rows = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine)",
    `$owner = @($rows | Where-Object { $_.ProcessId -eq ${pid} })`,
    // Compare the two providers' timestamps as UTC. A newer process
    // reusing the TCP owner's pid cannot vouch for the original connection.
    "if ($owner.Count -ne 1 -or !$owner[0].CreationDate -or !$peer[0].CreationTime) { throw 'Missing owner timestamps' }",
    "if ($owner[0].CreationDate.ToUniversalTime() -gt $peer[0].CreationTime.ToUniversalTime()) { throw 'Stale connection' }",
    "$rows | ConvertTo-Json -Compress",
  ].join("\n");
  const { stdout } = await exec(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", timeout: 10_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  return stdout.trim();
}

function isPort(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value > 0 && value <= 65535;
}

// Windows keeps the creating parent's pid after it exits. Check creation
// times on every link up to Studio's live PTY to exclude recycled parents.
export async function windowsWorkspaceCaller(
  pid: unknown, clientPort: number | undefined, serverPort: number | undefined,
  paneForPid: (pid: number) => string | null, read = readWindowsCaller,
) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 ||
      !isPort(clientPort) || !isPort(serverPort) || activeProbes >= 2) return null;
  activeProbes++;
  try {
    const listed = parseWindowsCensusList(await read(pid, clientPort, serverPort));
    if (!listed) return null;
    const byPid = new Map(listed.map((entry) => [entry.pid, entry]));
    if (listed.length !== byPid.size) return null;
    let childStart = Infinity;
    let current = byPid.get(pid);
    const seen = new Set<number>();
    while (current && seen.size < 128 && !seen.has(current.pid)) {
      if (current.startMs === null || current.startMs > childStart) return null;
      const paneId = paneForPid(current.pid);
      if (paneId) {
        const processes = listed.map((entry) => ({
          pid: entry.pid, parentPid: entry.parentPid,
          command: normalizeCommandForMatch(entry.command),
          startedAt: entry.startMs === null ? "" : new Date(entry.startMs).toISOString(),
        }));
        return { paneId, processes };
      }
      seen.add(current.pid);
      childStart = current.startMs;
      current = byPid.get(current.parentPid);
    }
    return null;
  } catch {
    return null;
  } finally {
    activeProbes--;
  }
}
