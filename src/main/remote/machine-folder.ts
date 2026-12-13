import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { MachineFolder } from "@shared/machines";
import { isRemotePath, parseRemotePath } from "@shared/remote";
import { readGitText } from "../git-exec";
import { shQuote } from "./connections";

const STATUS = ["-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"];
const MISSING = "Folder unavailable. Locate the folder before starting.";

function describe(status: string, origin: string): MachineFolder {
  const head = /^# branch\.head (.+)$/m.exec(status)?.[1];
  const oid = /^# branch\.oid ([a-f0-9]+)/m.exec(status)?.[1];
  // SSH and HTTPS spellings of the same repository should match. Never
  // return an origin (which can include credentials) to the renderer.
  const repo = origin.trim().replace(/^\w+:\/\//, "").replace(/^[^/]*@/, "")
    .replace(/^([^/:]+):(?=[^\d])/, "$1/").replace(/(?:\.git)?\/?$/, "");
  return {
    branch: head === "(detached)" ? oid?.slice(0, 9) ?? "Detached" : head ?? null,
    changed: head ? /^[12u?] /m.test(status) : null,
    repository: head && repo ? createHash("sha256").update(repo).digest("hex") : null,
  };
}

/** Called only for a chosen folder or a previously chosen destination. */
export async function inspectMachineFolder(
  cwd: string,
  exec: (hostId: string, command: string) => Promise<{ stdout: string; code: number | null }>,
): Promise<MachineFolder> {
  if (!cwd || /[\x00-\x1f\x7f]/.test(cwd)) throw new Error(MISSING);
  if (!isRemotePath(cwd)) {
    if (!isAbsolute(cwd) || !(await stat(cwd).catch(() => null))?.isDirectory()) throw new Error(MISSING);
    const [status, origin] = await Promise.all([
      readGitText(cwd, STATUS),
      readGitText(cwd, ["config", "--get", "remote.origin.url"]),
    ]);
    return describe(status, origin);
  }
  const parts = parseRemotePath(cwd);
  if (!parts) throw new Error(MISSING);
  const command = [
    `cd ${shQuote(parts.path)} 2>/dev/null || exit 44`,
    "export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0",
    // Drop credentials on the host. A single marker line separates this
    // metadata from a banner or any text a login profile prints.
    "printf '\\n@@codara-folder\\n'",
    "git config --get remote.origin.url 2>/dev/null | sed -E 's#^[^/]+://##; s#^[^/]*@##; s|[?#].*$||' | head -n 1",
    "printf '\\n'",
    `git ${STATUS.join(" ")} 2>/dev/null | awk '/^# branch\\./ {print; next} /^[12u?] / {dirty=1} END {if(dirty) print "? changed"}'`,
  ].join("; ");
  const result = await exec(parts.hostId, `sh -c ${shQuote(command)}`);
  const [, data] = result.stdout.split("\n@@codara-folder\n");
  if (result.code !== 0 || data === undefined) throw new Error(MISSING);
  const [origin, ...lines] = data.split("\n");
  return describe(lines.join("\n"), origin);
}
