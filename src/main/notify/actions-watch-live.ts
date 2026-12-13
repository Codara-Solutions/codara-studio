import { isRemotePath } from "@shared/remote";
import type { ActionsCommand, ActionsWatch } from "@shared/actions-watch";
import { resolveBinary } from "../binary-resolver";
import { agentBoardActivity } from "../agent-board";
import { E2E_BACKGROUND } from "../e2e-background";
import { checkoutRemote, checkoutRemoteUrl, type ReadGit } from "../git-checkout-remote";
import { runGit } from "../git-exec";
import { parseGitHubRemoteUrl } from "../github-ci-watch";
import { runGitHubCliCommand, GITHUB_CLI_READ_TIMEOUT_MS, GITHUB_CLI_MAX_OUTPUT_BYTES } from "../github-cli";
import { createConditionalGitHubReader } from "../github-conditional";
import { cachedState, onStateSaved } from "../storage";
import { currentAttention } from "./attention";
import { activeWindow } from "./deliver";
import { publish } from "./index";
import { createActionsWatches, parseActionsRun } from "./actions-watch";

const watches = createActionsWatches({
  reader: createConditionalGitHubReader(async args => {
    const executablePath = await resolveBinary("gh");
    if (!executablePath) throw new Error();
    return runGitHubCliCommand({
      executablePath, args: ["api", "--hostname", "github.com", ...args.slice(1)],
      timeoutMs: GITHUB_CLI_READ_TIMEOUT_MS, maxOutputBytes: GITHUB_CLI_MAX_OUTPUT_BYTES,
    });
  }),
  changed: () => activeWindow()?.webContents.send("notify:actionsChanged"),
  publish,
});
onStateSaved(state => watches.retain(new Set(state.workspaces.map(w => w.id))));

async function localRepo(cwd: string): Promise<string | undefined> {
  if (isRemotePath(cwd)) return;
  const read: ReadGit = (path, args) => runGit(path, args, { internal: true }).then(r => r.stdout.trim(), () => null);
  const remote = await checkoutRemote(cwd, read);
  if (!remote) return;
  const parsed = parseGitHubRemoteUrl(await checkoutRemoteUrl(cwd, remote, read));
  if (parsed?.host === "github.com") return parsed.repository;
}

async function destination({ workspaceId, paneId, tabId }: ReturnType<typeof currentAttention>) {
  if (!workspaceId || !paneId || !tabId) return;
  const selected = agentBoardActivity().find(p => p.paneId === paneId && p.workspaceId === workspaceId && p.tabId === tabId);
  if (!selected) return;
  const { inboxPanes } = await import("../session-inbox-live");
  const { getInbox } = await import("../agent-socket");
  const inbox = await getInbox();
  const [pane] = await inboxPanes([paneId]);
  if (!pane?.conversationId || pane.workspaceId !== workspaceId || pane.sessionSince !== selected.sessionSince ||
      (selected.conversationId && selected.conversationId !== pane.conversationId)) return;
  const address = inbox.key(pane);
  if (!address) return;
  return {
    label: (selected.tabTitle || pane.runtime) + " · " + pane.conversationId.slice(0, 8),
    origin: { type: "terminal" as const, workspaceId, paneId, tabId, conversationId: pane.conversationId },
    queue: (text: string) => inbox.actionsResult(address, text),
  };
}

export async function actionsWatchCommand(cmd: ActionsCommand): Promise<ActionsWatch[]> {
  if (cmd?.type === "cancel") watches.cancel(cmd.id);
  if (cmd?.type === "watch") {
    const view = currentAttention();
    const ws = cachedState()?.workspaces.find(w => w.id === view.workspaceId);
    if (!ws) throw new Error("Open a workspace to watch a run.");
    if (typeof cmd.input !== "string" || cmd.input.length > 2_048) throw new Error("Enter a GitHub Actions URL or run ID.");
    const recipient = ws.remote ? undefined : destination(view).catch(() => undefined);
    const bare = /^\d+$/.test(cmd.input.trim());
    const run = parseActionsRun(cmd.input, bare ? await localRepo(ws.cwd) : undefined);
    if (!run) throw new Error(bare ? "Paste the full GitHub Actions URL for this workspace." : "Enter a github.com Actions run URL or run ID.");
    if (E2E_BACKGROUND || !await resolveBinary("gh")) throw new Error("Watching runs requires the GitHub CLI.");
    const to = await recipient;
    if (!cachedState()?.workspaces.some(w => w.id === ws.id)) throw new Error("The workspace has closed.");
    watches.start(run, { workspaceId: ws.id, label: ws.name, ...to });
  }
  return watches.list();
}
