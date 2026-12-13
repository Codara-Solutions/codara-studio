import path from "node:path";
import { assertAllowedReadPathResolved, isAllowedPaneFolder } from "./fs-sandbox";
import { hibernationSessionInfo } from "./pty-manager";
import { inside, localFolder, sessionResultFile } from "./session-result-file";
import { repoRootOf } from "./source-repos";
import { loadState } from "./storage";
import { paneWorkCwd, terminalPanePlacement } from "./terminal-agent-notify";

export async function readSessionResult(
  workspaceId: unknown, cwd: unknown, name: unknown, preview: unknown, paneId?: unknown,
) {
  const workspace = (await loadState()).workspaces.find(row => row.id === workspaceId);
  if (!workspace || workspace.remote || !localFolder(workspace.cwd)) return null;
  const root = workspace.cwd;
  const original = () => sessionResultFile(root, cwd, name, preview === true, assertAllowedReadPathResolved);
  if (paneId === undefined) return original();
  if (typeof paneId !== "string" || !paneId || paneId.length > 256) return null;
  const session = hibernationSessionInfo(paneId);
  if (!session) return original();
  if (session.remote || terminalPanePlacement(paneId)?.workspaceId !== workspace.id) return null;
  const work = paneWorkCwd(paneId);
  if (!work) return original();
  if (!localFolder(work)) return null;
  const current = () => hibernationSessionInfo(paneId)?.generationId === session.generationId &&
    terminalPanePlacement(paneId)?.workspaceId === workspace.id && paneWorkCwd(paneId) === work;

  // Use the same repository as Explorer's Show it. A folder change alone
  // cannot grant access, even to an otherwise readable config or temp path.
  let scope = root;
  if (!inside(root, work)) {
    if (!isAllowedPaneFolder(work)) return typeof name === "string" && path.isAbsolute(name) ? original() : null;
    const repo = await repoRootOf(work);
    scope = repo && isAllowedPaneFolder(repo) ? repo : work;
  }
  if (!current()) return null;
  const file = await sessionResultFile(root, cwd, name, preview === true, assertAllowedReadPathResolved, { root: scope, cwd: work });
  return current() ? file : null;
}
