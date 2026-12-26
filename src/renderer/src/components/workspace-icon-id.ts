import type { Workspace } from "@shared/types";
import { workspaceSshHost } from "@shared/remote";

/** The icon a workspace shows: its own, or the default for its kind. */
export function workspaceIconId(
  workspace: Pick<Workspace, "icon" | "copyBranch" | "cwd" | "remote">,
): string | undefined {
  return workspace.icon ?? (workspace.copyBranch ? "branch" : workspaceSshHost(workspace) ? "server" : undefined);
}
