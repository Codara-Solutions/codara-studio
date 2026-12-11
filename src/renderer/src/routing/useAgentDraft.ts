import { useCallback, useEffect, useRef, useState } from "react";
import { isRemotePath } from "@shared/remote";
import type { Workspace } from "@shared/types";

export type OpenAgentDraft = (workspace: Workspace, text: string | (() => Promise<string>)) => Promise<boolean>;

// A caller keeps its original input until a choice succeeds. Resolving false
// on cancel also lets overlays retain their notes and selected destination.
export function useAgentDraft(
  workspace: Workspace | null,
  tabsWorkspaceId: string | null,
  start: (command: string, draft: string) => void,
) {
  const live = useRef({ workspace, tabsWorkspaceId, start });
  live.current = { workspace, tabsWorkspaceId, start };
  const [choice, setChoice] = useState<{ finish: (command: string | null) => void } | null>(null);
  const busy = useRef(false);

  const openDraft: OpenAgentDraft = useCallback(async (source, text) => {
    const checkWorkspace = () => {
      const { workspace, tabsWorkspaceId } = live.current;
      if (workspace?.id !== source.id || workspace.cwd !== source.cwd || tabsWorkspaceId !== source.id) {
        throw new Error("The workspace changed. Try again in the original workspace.");
      }
      if (workspace.remote || isRemotePath(workspace.cwd)) throw new Error("Chat drafts need a local workspace.");
      if (workspace.copyBranch?.origin?.kind === "github-pull-request") {
        throw new Error("Imported pull requests are untrusted. Open the parent workspace to draft in Chat.");
      }
    };
    checkWorkspace();
    if (busy.current) throw new Error("Finish choosing an agent first.");
    busy.current = true;
    try {
      const command = await new Promise<string | null>((finish) => setChoice({ finish }));
      setChoice(null);
      if (!command) return false;
      const draft = typeof text === "string" ? text : await text();
      if (!draft.trim() || draft.length > 32_000) throw new Error("Use a draft between 1 and 32,000 characters.");
      checkWorkspace();
      live.current.start(command, draft);
      return true;
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    return () => choice?.finish(null);
  }, [choice, workspace?.id, workspace?.cwd, tabsWorkspaceId]);
  return { choice, openDraft };
}
