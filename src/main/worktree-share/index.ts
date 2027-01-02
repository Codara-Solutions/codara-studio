// Wires worktree sharing (service.ts) into the app: when it runs by itself,
// and what it may not disturb.

import { app, powerMonitor } from "electron";
import { scanProcessesUnderCwds } from "../agent-worktrees";
import { codaraHome } from "../codara-home";
import { logMain } from "../file-log";
import { loadPreferences } from "../preferences-store";
import * as pty from "../pty-manager";
import { loadState } from "../storage";
import { onTerminalAgentTurnEnded, terminalAgentLastTurnAt } from "../terminal-agent-notify";
import { agentTurnIn } from "../worktree-cleanup/agent-turns";
import { isAtOrUnder, runsInWorktree } from "../worktree-cleanup/inspect";
import { setShareHooks } from "./hooks";
import { createWorktreeShare, type WorktreeShareService } from "./service";
import { runShareJob } from "./worker-client";

let service: WorktreeShareService | null = null;
let shared: (path: string) => void = () => undefined;

export function worktreeShare(): WorktreeShareService {
  service ??= createWorktreeShare({
    home: codaraHome(),
    enabled: async () => (await loadPreferences()).worktreeSharePackages !== false,
    run: runShareJob,
    loadState,
    onBattery: () => powerMonitor.isOnBatteryPower(),
    agentBusy: async (workspaceIds, path) => {
      const now = Date.now();
      if (terminalAgentLastTurnAt(agentTurnIn(workspaceIds, [path]), now) === now) return true;
      const runs = await import("../orchestration/run-store").then((store) => store.listRuns()).catch(() => null);
      return !runs || (await runsInWorktree(runs, new Set(workspaceIds), path)) > 0;
    },
    programsIn: async (path) => {
      // Studio itself runs from there (npm run dev).
      if (isAtOrUnder(app.getAppPath(), path)) return null;
      const scan = await scanProcessesUnderCwds([path], { appPid: process.pid, sessionPids: pty.sessionPids(), timeoutMs: 5_000 });
      return scan ? (scan.get(path) ?? []).map((entry) => entry.command) : null;
    },
    onShared: (path) => shared(path),
    log: (line) => logMain("worktree-share", line),
  });
  return service;
}

/** An agent's finished turn is when it may have installed in a worktree that has no setup file. */
export function startWorktreeSharing(onShared: (path: string) => void): void {
  shared = onShared;
  setShareHooks(worktreeShare());
  onTerminalAgentTurnEnded(() => worktreeShare().turnEnded());
}
