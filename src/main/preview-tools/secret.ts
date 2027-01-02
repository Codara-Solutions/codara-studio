// codara_request_secret (socket secret.request): an agent asks the user for a
// secret, which goes from the card straight to an env file. The rules are in
// ../secret-request/. Nothing here ever holds the value.

import { CardError } from "@shared/chat-cards";
import { isRemotePath } from "@shared/remote";
import { PreviewToolParamsError, type PreviewToolHost, type PreviewToolTable } from "./types";
import { callerWorkspace } from "./workspace-status";

async function runRequest(params: Record<string, unknown>, _method: string, host: PreviewToolHost): Promise<unknown> {
  // A run names its own workspace, and nothing would check the pane beside it.
  const located = params.runId ? { refusal: {} } : await callerWorkspace(params, host, "codara_request_secret");
  const paneId = typeof params.callerPaneId === "string" ? params.callerPaneId : null;
  const { getTrustedMainWindow } = await import("../main-window-trust");
  const win = getTrustedMainWindow();
  if ("refusal" in located || !paneId || !win || win.webContents.isDestroyed()) {
    return { saved: false, reason: "not_in_codara", note: "No Studio pane to ask in. Ask the user to add it to the file themselves." };
  }
  const [{ loadState }, { requestSecret }, { SecretFileError }, { saveVisual }, { terminalPanePlacement }, { paneSourceKey, publish }, { logMain }] =
    await Promise.all([
      import("../storage"), import("../secret-request/requests"), import("../secret-request/env-file"), import("../chat-visuals/store"),
      import("../terminal-agent-notify"), import("../notify"), import("../file-log"),
    ]);
  const workspace = (await loadState()).workspaces.find((entry) => entry.id === located.workspaceId);
  if (!workspace || workspace.remote || isRemotePath(workspace.cwd)) {
    return { saved: false, reason: "remote_workspace", note: "This only works in a workspace on this computer. Ask the user to add it to the file themselves." };
  }
  let asked = false;
  try {
    return await requestSecret(params, {
      workspace: workspace.cwd,
      signal: host.signal,
      log: (line) => logMain("secret-request", line),
      show: async (visual) => {
        await saveVisual({ chatId: null, paneId, visual });
        const placement = asked ? null : terminalPanePlacement(paneId);
        asked = true;
        if (!placement) return;
        publish({
          kind: "terminal.agent.needs-input",
          sourceKey: paneSourceKey(paneId),
          tone: "warning",
          title: `${located.by.label} needs you`,
          body: `${visual.title}. Type it in the box for it, not in a message.`,
          soundKind: "needs-you",
          target: { type: "terminal", workspaceId: placement.workspaceId, tabId: placement.tabId, paneId },
        });
      },
    });
  } catch (error) {
    if (error instanceof SecretFileError || error instanceof CardError) throw new PreviewToolParamsError(error.message);
    throw error;
  }
}

export const secretTools: PreviewToolTable = {
  "secret.request": { run: runRequest, scope: "none", trustedRunsOnly: true },
};
