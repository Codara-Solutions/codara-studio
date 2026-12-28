// The local folder a browser tab's sources live in, for codara_preview_inspect.

import { isRemotePath } from "../../../shared/remote";

/** The local folder of a workspace, or null for an SSH workspace or an unknown id. */
export async function workspaceRootFor(workspaceId: string | null | undefined): Promise<string | null> {
  if (!workspaceId) return null;
  const { loadState } = await import("../../storage");
  const workspace = (await loadState()).workspaces.find((entry) => entry.id === workspaceId);
  if (!workspace?.cwd || isRemotePath(workspace.cwd)) return null;
  return workspace.cwd;
}
