// Starts the repository's worktree setup for a worktree the user just made
// in the create dialog or the jump palette, and opens the terminals the
// setup file lists: right away, or once setup succeeded when the file asks
// to wait for it. Terminals whose commands nobody approved yet (the palette
// shows none of them) open only once the user approved the setup, and then
// as plain shells: their commands never run on their own.

import type { Workspace } from "@shared/types";
import {
  isWorktreeSetupFinished,
  isWorktreeSetupStartError,
  type WorktreeSetupStatus,
  type WorktreeSetupTerminal,
} from "@shared/worktree-setup";
import { emitLocalToast } from "../../notifications/local-toast";

export async function startNewWorktreeSetup(input: {
  sourceCwd: string;
  workspace: Workspace;
  runCommands: boolean;
  // The repository command the create dialog showed, approved by creating.
  approveFingerprint?: string | null;
  openTerminal: (terminal: WorktreeSetupTerminal) => void;
}): Promise<WorktreeSetupStatus | null> {
  const { workspace } = input;
  let reply: Awaited<ReturnType<typeof window.spark.worktreeSetup.start>>;
  try {
    reply = await window.spark.worktreeSetup.start({
      sourceCwd: input.sourceCwd,
      worktreePath: workspace.cwd,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      ...(workspace.copyBranch?.branch ? { branch: workspace.copyBranch.branch } : {}),
      ...(input.approveFingerprint ? { approveFingerprint: input.approveFingerprint } : {}),
      runCommands: input.runCommands,
    });
  } catch (cause) {
    reply = { error: cause instanceof Error ? cause.message : String(cause) };
  }
  if (!reply) return null;
  if (isWorktreeSetupStartError(reply)) {
    emitLocalToast("Worktree setup could not start", reply.error, "danger", {
      type: "workspace",
      workspaceId: workspace.id,
    });
    return null;
  }
  const started = reply;
  // Terminals are commands too: turning setup commands off leaves them out.
  if (!input.runCommands || started.terminals.length === 0) return started;
  // Commands waiting for the user's approval hold the terminals: they come
  // from the same file, and open as plain shells once the user ran setup.
  const unapproved = Boolean(started.approval);
  if (!started.waitForSetup && !unapproved) {
    for (const terminal of started.terminals) input.openTerminal(terminal);
    return started;
  }
  void whenSetup(started.id, ({ state }) => isWorktreeSetupFinished(state)).then((status) => {
    if (status.state !== "succeeded") return;
    for (const terminal of status.terminals) input.openTerminal(unapproved ? { name: terminal.name } : terminal);
  });
  return started;
}

/** A setup's first status that `reached` accepts. */
export function whenSetup(id: string, reached: (status: WorktreeSetupStatus) => boolean): Promise<WorktreeSetupStatus> {
  return new Promise((resolve) => {
    const settle = (status: WorktreeSetupStatus | null): void => {
      if (status?.id !== id || !reached(status)) return;
      off();
      resolve(status);
    };
    const off = window.spark.worktreeSetup.onChanged(settle);
    // It may have got there before the listener was in place.
    void window.spark.worktreeSetup.get(id).then(settle, () => undefined);
  });
}
